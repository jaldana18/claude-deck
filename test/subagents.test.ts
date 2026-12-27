import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { LectorJsonl, SubagentWatcher, subagentsDir } from '../src/main/subagents'
import { ChatSession } from '../src/main/chatSession'
import { loadSubagentHistory } from '../src/main/transcript'
import { MAX_MENSAJES_SUBAGENTE, fusionarSubagente } from '../src/shared/subagentes'
import type { Emitter } from '../src/main/bus'
import type { Store } from '../src/main/store'
import type { ChatMessage, TabState } from '../src/shared/types'

const CWD = 'C:\\proyecto-inventado'
const SESION = 'sesion-1'
let casa: string
let dir: string

beforeEach(() => {
  casa = mkdtempSync(join(tmpdir(), 'deck-subagentes-'))
  vi.stubEnv('USERPROFILE', casa)
  vi.stubEnv('HOME', casa)
  dir = subagentsDir(CWD, SESION)
  mkdirSync(dir, { recursive: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(casa, { recursive: true, force: true })
})

const linea = (uuid: string, texto: string, seg = 0): string =>
  JSON.stringify({
    type: 'assistant',
    isSidechain: true,
    agentId: 'a1',
    uuid,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seg)).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: texto }] }
  }) + '\n'

const rutaDe = (id: string): string => join(dir, `agent-${id}.jsonl`)
const meta = (id: string, toolUseId: string, extra: object = {}): void =>
  writeFileSync(
    join(dir, `agent-${id}.meta.json`),
    JSON.stringify({ toolUseId, agentType: 'general-purpose', requestShape: 'background', ...extra })
  )

describe('lectura incremental', () => {
  it('entrega solo lo añadido desde la última lectura', async () => {
    const l = new LectorJsonl(rutaDe('a1'))
    expect(await l.leerNuevas()).toEqual([])
    writeFileSync(rutaDe('a1'), linea('u1', 'uno'))
    expect((await l.leerNuevas()).map((e) => e.uuid)).toEqual(['u1'])
    expect(await l.leerNuevas()).toEqual([])
    appendFileSync(rutaDe('a1'), linea('u2', 'dos'))
    expect((await l.leerNuevas()).map((e) => e.uuid)).toEqual(['u2'])
  })

  it('espera a que se complete una línea, aunque se corte dentro de un carácter', async () => {
    const bytes = Buffer.from(linea('u1', 'añadió'))
    const corte = bytes.indexOf(Buffer.from('ñ')) + 1
    const l = new LectorJsonl(rutaDe('a1'))
    writeFileSync(rutaDe('a1'), bytes.subarray(0, corte))
    expect(await l.leerNuevas()).toEqual([])
    appendFileSync(rutaDe('a1'), bytes.subarray(corte))
    const [e] = await l.leerNuevas()
    expect(e.message).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'añadió' }] })
  })

  it('soporta líneas mayores que el bloque e ignora lo que no es assistant', async () => {
    const largo = 'x'.repeat(2_500_000)
    writeFileSync(
      rutaDe('a1'),
      '{"type":"user","uuid":"p","message":{"content":"encargo"}}\n' +
        '{"type":"api-request-blob","message":{"role":"assistant"}}\n' +
        '{roto "assistant"\n' +
        linea('u1', largo) +
        linea('u2', 'fin')
    )
    const es = await new LectorJsonl(rutaDe('a1')).leerNuevas()
    expect(es.map((e) => e.uuid)).toEqual(['u1', 'u2'])
  })

  it('al empezar por el final descarta la línea cortada', async () => {
    writeFileSync(rutaDe('a1'), linea('u1', 'uno') + linea('u2', 'dos') + linea('u3', 'tres'))
    const l = new LectorJsonl(rutaDe('a1'))
    await l.saltarAlFinal(linea('u3', 'tres').length + 20)
    expect((await l.leerNuevas()).map((e) => e.uuid)).toEqual(['u3'])
  })
})

describe('vigilancia de la carpeta', () => {
  function vigilar(): { w: SubagentWatcher; mensajes: string[]; terminados: string[] } {
    const mensajes: string[] = []
    const terminados: string[] = []
    const w = new SubagentWatcher(dir, {
      mensajes: (id, es) => es.forEach((e) => mensajes.push(`${id}:${e.uuid}`)),
      terminado: (id) => terminados.push(id)
    })
    return { w, mensajes, terminados }
  }

  it('asocia cada jsonl al toolUseId de su meta y omite los anidados', async () => {
    const { w, mensajes } = vigilar()
    meta('a1', 'toolu_A')
    meta('b2', 'toolu_B')
    meta('c3', 'toolu_C', { spawnDepth: 2 })
    for (const id of ['a1', 'b2', 'c3']) writeFileSync(rutaDe(id), linea(`de-${id}`, 'hola'))
    await w.repasar()
    expect(mensajes.sort()).toEqual(['toolu_A:de-a1', 'toolu_B:de-b2'])
    w.cerrar()
  })

  it('al terminar recoge la última línea rezagada y deja de mirar', async () => {
    const { w, mensajes, terminados } = vigilar()
    meta('a1', 'toolu_A', { finished: true })
    writeFileSync(rutaDe('a1'), linea('u1', 'uno'))
    await w.repasar()
    appendFileSync(rutaDe('a1'), linea('u2', 'dos'))
    await w.repasar()
    appendFileSync(rutaDe('a1'), linea('u3', 'tres'))
    await w.repasar()
    expect(mensajes).toEqual(['toolu_A:u1', 'toolu_A:u2'])
    expect(terminados).toEqual(['toolu_A'])
    w.cerrar()
  })

  it('al retomar omite los subagentes que ya estaban en disco', async () => {
    meta('a1', 'toolu_A')
    writeFileSync(rutaDe('a1'), linea('u1', 'uno'))
    const { w, mensajes } = vigilar()
    w.iniciar(true)
    await w.repasar()
    meta('b2', 'toolu_B')
    writeFileSync(rutaDe('b2'), linea('u2', 'dos'))
    await vi.waitFor(() => expect(mensajes).toEqual(['toolu_B:u2']), { timeout: 4000 })
    w.cerrar()
  })

  it('cerrada no entrega nada más', async () => {
    const { w, mensajes } = vigilar()
    w.iniciar(false)
    w.cerrar()
    meta('a1', 'toolu_A')
    writeFileSync(rutaDe('a1'), linea('u1', 'uno'))
    await w.repasar()
    await new Promise((r) => setTimeout(r, 1800))
    expect(mensajes).toEqual([])
  })
})

describe('sesión de chat', () => {
  type Lote = { batches: { parentId: string; messages: ChatMessage[] }[] }

  function montar(): {
    sesion: ChatSession
    emitir: (m: unknown) => void
    ids: () => string[]
    lotes: () => Lote[]
    acabados: () => unknown[]
  } {
    const eventos: [string, unknown][] = []
    const bus: Emitter = { send: (c, p) => (eventos.push([c, p]), 1) }
    const cola: unknown[] = []
    let despertar: (() => void) | null = null
    async function* gen(): AsyncGenerator<unknown> {
      while (true) {
        while (cola.length > 0) yield cola.shift()!
        await new Promise<void>((r) => (despertar = r))
      }
    }
    const q = Object.assign(gen(), {
      supportedCommands: async () => [],
      supportedModels: async () => [],
      close: () => undefined
    }) as unknown as Query
    const store = {
      updateTab: () => undefined,
      globalSettings: { autoCompactTokens: 0 }
    } as unknown as Store
    const tab = { id: 't', title: 'c', cwd: CWD, mode: 'chat' } as TabState
    const sesion = new ChatSession(tab, store, bus, undefined, (_: { options: Options }) => q)
    sesion.start()
    const lotes = (): Lote[] =>
      eventos.filter(([c]) => c === 'chat:subagent-batch').map(([, p]) => p as Lote)
    return {
      sesion,
      emitir: (m) => {
        cola.push(m)
        despertar?.()
      },
      lotes,
      ids: () =>
        lotes().flatMap((l) =>
          l.batches.flatMap((b) => b.messages.map((m) => `${b.parentId}:${m.id}`))
        ),
      acabados: () => eventos.filter(([c]) => c === 'chat:agent-done').map(([, p]) => p)
    }
  }

  const init = { type: 'system', subtype: 'init', session_id: SESION }

  it('no duplica lo que llega por el stream y por disco', async () => {
    const m = montar()
    m.emitir(init)
    m.emitir({ ...JSON.parse(linea('u1', 'uno')), parent_tool_use_id: 'toolu_A' })
    meta('a1', 'toolu_A')
    writeFileSync(rutaDe('a1'), linea('u1', 'uno') + linea('u2', 'dos', 1))
    await vi.waitFor(() => expect(m.ids()).toContain('toolu_A:u2'), { timeout: 4000 })
    m.emitir({ ...JSON.parse(linea('u2', 'dos', 1)), parent_tool_use_id: 'toolu_A' })
    m.emitir({ ...JSON.parse(linea('u3', 'tres', 2)), parent_tool_use_id: 'toolu_A' })
    await vi.waitFor(() => expect(m.ids()).toContain('toolu_A:u3'))
    expect(m.ids()).toEqual(['toolu_A:u1', 'toolu_A:u2', 'toolu_A:u3'])
    m.sesion.stop()
  })

  it('anuncia el agente al lanzarse y avisa una sola vez de que terminó', async () => {
    const m = montar()
    m.emitir(init)
    m.emitir({ type: 'system', subtype: 'task_started', task_type: 'local_bash', tool_use_id: 'toolu_B' })
    m.emitir({ type: 'system', subtype: 'task_started', task_type: 'local_agent', tool_use_id: 'toolu_A' })
    await vi.waitFor(() =>
      expect(m.lotes()).toEqual([{ tabId: 't', batches: [{ parentId: 'toolu_A', messages: [] }] }])
    )
    const fin = { type: 'system', subtype: 'task_notification', status: 'completed' }
    m.emitir({ ...fin, tool_use_id: 'toolu_B' })
    m.emitir({ ...fin, tool_use_id: 'toolu_A' })
    m.emitir({ ...fin, tool_use_id: 'toolu_A' })
    await vi.waitFor(() => expect(m.acabados()).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 20))
    expect(m.acabados()).toEqual([{ tabId: 't', toolUseId: 'toolu_A', status: 'completed' }])
    m.sesion.stop()
  })
})

describe('historial al retomar', () => {
  it('devuelve cada subagente bajo su tool_use, también los sin terminar', async () => {
    meta('a1', 'toolu_A', { finished: true })
    writeFileSync(rutaDe('a1'), linea('u1', 'uno') + linea('u2', 'dos', 1))
    meta('b2', 'toolu_B')
    writeFileSync(rutaDe('b2'), linea('u3', 'tres'))
    const h = await loadSubagentHistory(SESION, CWD)
    const por = Object.fromEntries(h.map((s) => [s.parentId, s]))
    expect(por.toolu_A.messages.map((m) => m.text)).toEqual(['uno', 'dos'])
    expect(por.toolu_A.terminado).toBe(true)
    expect(por.toolu_B.messages.map((m) => m.id)).toEqual(['u3'])
    expect(por.toolu_B.terminado).toBe(false)
  })

  it('una sesión sin subagentes no falla', async () => {
    expect(await loadSubagentHistory('otra', CWD)).toEqual([])
  })
})

describe('fusión en la vista', () => {
  const msg = (id: string, seg: number): ChatMessage => ({
    id,
    role: 'assistant',
    text: id,
    toolUses: [],
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seg)).toISOString()
  })

  it('deduplica por id y ordena por hora aunque lleguen desordenados', () => {
    const r = fusionarSubagente([msg('a', 1), msg('c', 3)], [msg('b', 2), msg('c', 3), msg('b', 2)])
    expect(r.map((m) => m.id)).toEqual(['a', 'b', 'c'])
  })

  it('conserva solo los últimos', () => {
    const muchos = Array.from({ length: MAX_MENSAJES_SUBAGENTE + 5 }, (_, i) => msg(`m${i}`, i))
    const r = fusionarSubagente([], muchos)
    expect(r).toHaveLength(MAX_MENSAJES_SUBAGENTE)
    expect(r[0].id).toBe('m5')
  })
})
