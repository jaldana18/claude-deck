import { readdirSync, watch, type FSWatcher } from 'node:fs'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { projectSessionsDir } from './sessionTracker'

const SONDEO_MS = 1500
const BLOQUE = 1024 * 1024
/** Un jsonl de subagente llega a decenas de MB; el historial solo lee su final. */
const COLA_HISTORIAL = 4 * 1024 * 1024
/** Los mismos que conserva la vista: cargar más sería leer disco para nada. */
const MAX_HISTORIAL = 20
const META = /^agent-(.+)\.meta\.json$/

/**
 * Claude Code escribe la conversación de cada subagente en
 *   <proyecto>/<sessionId>/subagents/agent-<agentId>.jsonl
 * con un `agent-<agentId>.meta.json` al lado que lo enlaza a su tool_use.
 */
export function subagentsDir(cwd: string, sessionId: string): string {
  return join(projectSessionsDir(cwd), sessionId, 'subagents')
}

/** Línea `assistant` del transcript, sin convertir. */
export interface EntradaSubagente {
  uuid: string
  message: unknown
  timestamp?: string
}

interface MetaSubagente {
  toolUseId: string
  terminado: boolean
}

/**
 * `null` si el archivo no existe, está a medio escribir o es de un subagente
 * anidado: la llamada que lo lanzó no está en el hilo principal, así que no hay
 * tarjeta desde la que abrirlo.
 */
async function leerMeta(ruta: string): Promise<MetaSubagente | null> {
  try {
    const m = JSON.parse(await readFile(ruta, 'utf8')) as {
      toolUseId?: unknown
      finished?: unknown
      spawnDepth?: unknown
    }
    if (typeof m.toolUseId !== 'string' || !m.toolUseId) return null
    if (typeof m.spawnDepth === 'number' && m.spawnDepth > 1) return null
    return { toolUseId: m.toolUseId, terminado: m.finished === true }
  } catch {
    return null
  }
}

function parsearLinea(linea: string): EntradaSubagente | null {
  // El jsonl intercala volcados de petición de varios MB: descartarlos sin parsear.
  if (!linea.includes('"assistant"')) return null
  try {
    const j = JSON.parse(linea) as {
      type?: unknown
      uuid?: unknown
      message?: unknown
      timestamp?: unknown
    }
    if (j.type !== 'assistant' || typeof j.uuid !== 'string' || !j.message) return null
    return {
      uuid: j.uuid,
      message: j.message,
      ...(typeof j.timestamp === 'string' ? { timestamp: j.timestamp } : {})
    }
  } catch {
    return null
  }
}

/** Lee un jsonl que crece, entregando en cada llamada solo lo añadido. */
export class LectorJsonl {
  private offset = 0
  /** Trozos de la última línea, aún sin salto: en bytes, para no partir un UTF-8 */
  private resto: Buffer[] = []
  private descartarPrimera = false

  constructor(private ruta: string) {}

  /** Empieza por los últimos `bytes`, saltando la línea que quede cortada. */
  async saltarAlFinal(bytes: number): Promise<void> {
    const { size } = await stat(this.ruta)
    if (size <= bytes) return
    this.offset = size - bytes
    this.descartarPrimera = true
  }

  async leerNuevas(): Promise<EntradaSubagente[]> {
    const out: EntradaSubagente[] = []
    let fh
    try {
      fh = await open(this.ruta, 'r')
    } catch {
      return out
    }
    try {
      const { size } = await fh.stat()
      if (size < this.offset) {
        this.offset = 0
        this.resto = []
      }
      while (this.offset < size) {
        const buf = Buffer.allocUnsafe(Math.min(BLOQUE, size - this.offset))
        const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset)
        if (bytesRead === 0) break
        this.offset += bytesRead
        this.consumir(buf.subarray(0, bytesRead), out)
      }
    } catch {
      /* el CLI lo tiene ocupado: el siguiente repaso sigue desde el offset */
    } finally {
      await fh.close()
    }
    return out
  }

  private consumir(bloque: Buffer, out: EntradaSubagente[]): void {
    let desde = 0
    for (let fin = bloque.indexOf(10); fin >= 0; fin = bloque.indexOf(10, desde)) {
      const linea = Buffer.concat([...this.resto, bloque.subarray(desde, fin)]).toString('utf8')
      this.resto = []
      desde = fin + 1
      if (this.descartarPrimera) {
        this.descartarPrimera = false
        continue
      }
      const entrada = parsearLinea(linea)
      if (entrada) out.push(entrada)
    }
    if (desde < bloque.length) this.resto.push(bloque.subarray(desde))
  }
}

export interface EventosSubagentes {
  mensajes: (toolUseId: string, entradas: EntradaSubagente[]) => void
  terminado: (toolUseId: string) => void
}

interface Seguido {
  toolUseId: string
  lector: LectorJsonl
  terminado: boolean
}

/**
 * Sigue en vivo los subagentes de una sesión. `fs.watch` solo adelanta el
 * repaso: en Windows pierde eventos, así que el sondeo es el que garantiza.
 */
export class SubagentWatcher {
  private seguidos = new Map<string, Seguido>()
  /** Subagentes que ya no se miran: los terminados y los de antes de arrancar */
  private ignorados = new Set<string>()
  private fsw: FSWatcher | null = null
  private sondeo: NodeJS.Timeout | null = null
  private pronto: NodeJS.Timeout | null = null
  private repasando: Promise<void> | null = null
  private cerrado = false

  constructor(
    private dir: string,
    private eventos: EventosSubagentes
  ) {}

  /**
   * `omitirExistentes`: al retomar, los subagentes que ya hay en disco murieron
   * con el proceso anterior y los pinta el historial.
   */
  iniciar(omitirExistentes: boolean): void {
    if (omitirExistentes) {
      try {
        for (const f of readdirSync(this.dir)) {
          const id = f.match(META)?.[1]
          if (id) this.ignorados.add(id)
        }
      } catch {
        /* la sesión aún no ha lanzado subagentes */
      }
    }
    this.sondeo = setInterval(() => void this.repasar(), SONDEO_MS)
    void this.repasar()
  }

  /** Un repaso a la vez: dos a la par leerían los mismos bytes. */
  repasar(): Promise<void> {
    if (this.cerrado) return Promise.resolve()
    this.repasando ??= this.repaso()
      .catch((err) => console.error('subagentes:', err))
      .finally(() => {
        this.repasando = null
      })
    return this.repasando
  }

  private async repaso(): Promise<void> {
    let archivos: string[]
    try {
      archivos = await readdir(this.dir)
    } catch {
      return
    }
    this.observar()
    for (const f of archivos) {
      if (this.cerrado) return
      const id = f.match(META)?.[1]
      if (!id || this.ignorados.has(id)) continue
      const meta = await leerMeta(join(this.dir, f))
      if (!meta) continue
      let s = this.seguidos.get(id)
      if (!s) {
        s = {
          toolUseId: meta.toolUseId,
          lector: new LectorJsonl(join(this.dir, `agent-${id}.jsonl`)),
          terminado: false
        }
        this.seguidos.set(id, s)
      }
      const entradas = await s.lector.leerNuevas()
      if (this.cerrado) return
      if (entradas.length > 0) this.eventos.mensajes(s.toolUseId, entradas)
      if (!meta.terminado) continue
      // Se suelta un repaso después: el meta puede adelantarse a la última línea.
      if (s.terminado) {
        this.seguidos.delete(id)
        this.ignorados.add(id)
      } else {
        s.terminado = true
        this.eventos.terminado(s.toolUseId)
      }
    }
  }

  private observar(): void {
    if (this.fsw || this.cerrado) return
    try {
      const w = watch(this.dir, () => {
        if (this.cerrado) return
        this.pronto ??= setTimeout(() => {
          this.pronto = null
          void this.repasar()
        }, 150)
      })
      w.on('error', () => {
        w.close()
        if (this.fsw === w) this.fsw = null
      })
      this.fsw = w
    } catch {
      /* sin fs.watch queda el sondeo */
    }
  }

  cerrar(): void {
    this.cerrado = true
    if (this.sondeo) clearInterval(this.sondeo)
    if (this.pronto) clearTimeout(this.pronto)
    this.fsw?.close()
    this.sondeo = null
    this.pronto = null
    this.fsw = null
    this.seguidos.clear()
  }
}

export interface SubagenteGuardado extends MetaSubagente {
  entradas: EntradaSubagente[]
}

/** Lo que dejaron en disco los subagentes de una sesión, del más viejo al más nuevo. */
export async function leerSubagentesGuardados(dir: string): Promise<SubagenteGuardado[]> {
  let archivos: string[]
  try {
    archivos = await readdir(dir)
  } catch {
    return []
  }
  const candidatos: (MetaSubagente & { ruta: string; mtimeMs: number })[] = []
  for (const f of archivos) {
    const id = f.match(META)?.[1]
    if (!id) continue
    const meta = await leerMeta(join(dir, f))
    if (!meta) continue
    const ruta = join(dir, `agent-${id}.jsonl`)
    try {
      candidatos.push({ ...meta, ruta, mtimeMs: (await stat(ruta)).mtimeMs })
    } catch {
      /* meta sin transcript: nada que pintar */
    }
  }
  candidatos.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const out: SubagenteGuardado[] = []
  for (const { ruta, toolUseId, terminado } of candidatos.slice(-MAX_HISTORIAL)) {
    const lector = new LectorJsonl(ruta)
    try {
      await lector.saltarAlFinal(COLA_HISTORIAL)
      out.push({ toolUseId, terminado, entradas: await lector.leerNuevas() })
    } catch {
      /* borrado entre el listado y la lectura */
    }
  }
  return out
}
