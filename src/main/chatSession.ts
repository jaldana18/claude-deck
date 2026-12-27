import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  query,
  type Options,
  type PermissionUpdate,
  type Query,
  type SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import type {
  AparteModo,
  ChatAttachment,
  ChatHealth,
  ChatMessage,
  ChatResultMeta,
  LlmParams,
  RateLimitUsage,
  ModelOption,
  PermissionModeId,
  PermissionRequestEvent,
  QuestionRequestEvent,
  RewindResult,
  SessionSnapshot,
  SlashCommandInfo,
  TabState,
  TodoItem
} from '../shared/types'
import { TaskMirror } from '../shared/tasks'
import { recortarParaVista } from '../shared/recorte'
import {
  DEFAULT_CONTEXT_WINDOW,
  MAX_AUTO_COMPACTS,
  contextWindowFor,
  normalizeUtilization,
  resolveCompactThreshold,
  shouldAutoCompact
} from '../shared/context'
import type { Store } from './store'
import type { StatusWatcher } from './status'
import type { Emitter } from './bus'
import { SubagentWatcher, subagentsDir } from './subagents'

/** La vista da por parado a un agente en segundo plano tras 60 s sin noticias. */
const LATIDO_SUBAGENTES_MS = 30_000

/**
 * Lo que la sesión necesita del `query()` del SDK. Se inyecta para poder
 * sustituirlo en pruebas: el bucle que consume los mensajes es donde viven el
 * streaming, los permisos y el ciclo de turno, y no hay forma de ejercitarlos
 * sin lanzar el CLI real si la dependencia está clavada al módulo.
 */
export type QueryFn = (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query

/**
 * Ruta al CLI de Claude Code. El binario que el SDK trae embebido (~278 MB)
 * se excluye del instalador para no inflarlo, así que en producción se usa el
 * claude ya instalado en el PC (npm global o instalador nativo).
 */
let cachedCliPath: string | null | undefined
function resolveClaudeCli(): string | undefined {
  if (cachedCliPath !== undefined) return cachedCliPath ?? undefined
  const candidates = [
    // dev: binario embebido del SDK en node_modules
    join(process.cwd(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64', 'claude.exe'),
    // npm global (instalación típica en Windows)
    join(
      process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
      'npm',
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
      'claude.exe'
    ),
    // instalador nativo de Claude Code
    join(homedir(), '.local', 'bin', 'claude.exe')
  ]
  cachedCliPath = candidates.find((c) => existsSync(c)) ?? null
  return cachedCliPath ?? undefined
}

interface PendingPermission {
  resolve: (r: {
    behavior: 'allow' | 'deny'
    message?: string
    updatedInput?: Record<string, unknown>
    updatedPermissions?: PermissionUpdate[]
  }) => void
  input: Record<string, unknown>
  suggestions?: PermissionUpdate[]
  /** El evento tal cual se emitió: el snapshot lo reentrega sin recalcularlo */
  event: PermissionRequestEvent
}

interface PendingQuestion {
  resolve: PendingPermission['resolve']
  input: Record<string, unknown>
  event: QuestionRequestEvent
}

/**
 * Una sesión de chat (Agent SDK) por pestaña en modo chat. Siempre en modo
 * streaming input (AsyncGenerator) porque es el único que soporta interrupt()
 * y setPermissionMode() en vivo.
 */
export class ChatSession {
  private queue: SDKUserMessage[] = []
  private waiters: (() => void)[] = []
  private closed = false
  private q: Query | null = null
  private abort = new AbortController()
  private pendingPermissions = new Map<string, PendingPermission>()
  private pendingQuestions = new Map<string, PendingQuestion>()
  /** id del mensaje assistant en streaming actual (solo hilo principal) */
  private streamingId: string | null = null
  /** buffer de deltas: se agrupan y envían cada ~100ms para no ahogar la UI */
  private deltaBuf = ''
  /**
   * Texto completo del mensaje en curso. `deltaBuf` se vacía en cada flush, así
   * que no sirve para que un cliente que llega tarde vea lo ya escrito.
   */
  private streamingText = ''
  /** Turno en vuelo: desde que se encola texto del usuario hasta el result */
  private turnoEnCurso = false
  /**
   * Mensajes enviados (usuario o automatismos del Deck) cuyo result aún no
   * llegó. Un result sin pedido pendiente es un turno que el CLI abrió solo al
   * terminar una tarea en segundo plano: no merece aviso de «terminó».
   */
  private turnosPedidos = 0
  private deltaTimer: NodeJS.Timeout | null = null
  /** buffer de mensajes de subagentes: se agrupan cada ~150ms */
  private subagentBuf = new Map<string, ChatMessage[]>()
  private subagentTimer: NodeJS.Timeout | null = null
  /** uuid ya entregados: un subagente puede llegar por el stream y por disco */
  private subagentVistos = new Set<string>()
  private subagentWatcher: SubagentWatcher | null = null
  /** tool_use de los subagentes en marcha en este proceso */
  private subagentVivos = new Set<string>()
  private subagentAcabados = new Set<string>()
  private subagentLatido: NodeJS.Timeout | null = null
  /** slash commands de la sesión (se cargan tras el init) */
  commands: SlashCommandInfo[] = []
  /** modelos disponibles (se cargan tras el init) */
  models: ModelOption[] = []
  /** salud de la sesión: el contexto ocupado lo reporta el usage de cada
   *  mensaje assistant del hilo principal (input + caché = ventana en uso) */
  /** continuaciones automáticas seguidas (se resetea con cada mensaje real) */
  autoContinues = 0
  /** compactaciones automáticas seguidas (se resetea con cada mensaje real) */
  autoCompacts = 0
  /** plan de tareas espejado (TodoWrite o TaskCreate/TaskUpdate) */
  private tasks = new TaskMirror()
  /** hay un /compact automático en vuelo (su result dispara la reanudación) */
  private compacting = false
  /** ya se avisó de que se agotaron las compactaciones automáticas */
  private compactCapNotified = false
  /** indicador de UI: sigue en true tras el /compact hasta que llega un usage
   *  con el contexto ya reducido, que es cuando los tokens mostrados son los
   *  nuevos. Sirve igual para el /compact manual que para el automático. */
  private compactUi = false
  /** tokens que había justo antes de compactar (referencia para saber si bajó) */
  private compactFromTokens = 0
  /** red de seguridad: si la compactación falla, el indicador no se queda fijo */
  private compactUiTimer: NodeJS.Timeout | null = null
  /** consumo de los límites de la suscripción, una entrada por ventana; el
   *  CLI las reporta de una en una según cambian */
  private limits = new Map<string, RateLimitUsage>()
  private ctxTokens = 0
  private ctxWindow = DEFAULT_CONTEXT_WINDOW
  private outTokens = 0
  private costUsd = 0
  /** total_cost_usd del result anterior de esta query; null = base desconocida */
  private costBase: number | null = 0
  private numTurns = 0
  private sessionModel: string | undefined

  constructor(
    private tab: TabState,
    private store: Store,
    private bus: Emitter,
    /** vigilante de estado: recibe los fallos de API para detectar caídas */
    private watcher?: StatusWatcher,
    private queryFn: QueryFn = query
  ) {
    // sembrar la salud desde lo persistido: sobrevive al reinicio de la app
    const lh = tab.lastHealth
    if (lh) {
      this.ctxTokens = lh.contextTokens
      this.ctxWindow = lh.contextWindow
      this.outTokens = lh.outputTokens
      this.costUsd = lh.costUsd
      this.numTurns = lh.numTurns
      this.sessionModel = lh.model
    }
    if (tab.claudeSessionId) this.costBase = lh ? lh.costUsd : null
  }

  private send(channel: string, payload: unknown): void {
    try {
      this.bus.send(channel, payload)
    } catch {
      /* ventana cerrándose */
    }
  }

  private status(status: string, detail?: string): void {
    this.send('tab:status', { tabId: this.tab.id, status, detail })
  }

  health(): ChatHealth {
    return {
      tabId: this.tab.id,
      contextTokens: this.ctxTokens,
      contextWindow: this.ctxWindow,
      outputTokens: this.outTokens,
      costUsd: this.costUsd,
      numTurns: this.numTurns,
      model: this.sessionModel,
      ...(this.compactUi ? { compacting: true } : {}),
      ...(this.limits.size ? { limits: [...this.limits.values()] } : {})
    }
  }

  private sendHealth(): void {
    this.send('chat:health', this.health())
  }

  /** Publica el plan de tareas al renderer (widgets Tareas y Actividad) */
  private emitTasks(): void {
    this.send('chat:todos', { tabId: this.tab.id, todos: this.tasks.list() })
  }

  private agregarSubagente(
    parentId: string,
    uuid: string,
    message: unknown,
    timestamp?: string
  ): void {
    if (this.closed || this.subagentVistos.has(uuid)) return
    const chat = toChatMessage(uuid, message, timestamp)
    if (!chat) return
    this.subagentVistos.add(uuid)
    const arr = this.subagentBuf.get(parentId) ?? []
    arr.push(chat)
    this.subagentBuf.set(parentId, arr)
    this.programarSubagentes()
  }

  private programarSubagentes(): void {
    if (!this.subagentTimer) {
      this.subagentTimer = setTimeout(() => this.flushSubagents(), 150)
    }
  }

  /** Un lote sin mensajes mantiene «en ejecución» a un agente que tarda en hablar. */
  private latirSubagentes(): void {
    for (const id of this.subagentVivos) {
      if (!this.subagentBuf.has(id)) this.subagentBuf.set(id, [])
    }
    if (this.subagentVivos.size > 0) this.programarSubagentes()
  }

  private subagenteEnMarcha(toolUseId: string): void {
    if (this.closed) return
    this.subagentVivos.add(toolUseId)
    this.subagentLatido ??= setInterval(() => this.latirSubagentes(), LATIDO_SUBAGENTES_MS)
    this.latirSubagentes()
  }

  private subagenteTerminado(toolUseId: string, status?: string): void {
    this.subagentVivos.delete(toolUseId)
    if (this.subagentVivos.size === 0) this.pararLatido()
    if (this.subagentAcabados.has(toolUseId)) return
    this.subagentAcabados.add(toolUseId)
    this.send('chat:agent-done', { tabId: this.tab.id, toolUseId, status })
  }

  private pararLatido(): void {
    if (this.subagentLatido) clearInterval(this.subagentLatido)
    this.subagentLatido = null
  }

  private vigilarSubagentes(omitirExistentes: boolean): void {
    this.subagentWatcher?.cerrar()
    this.subagentWatcher = null
    if (this.closed || !this.tab.claudeSessionId) return
    this.subagentWatcher = new SubagentWatcher(
      subagentsDir(this.tab.cwd, this.tab.claudeSessionId),
      {
        mensajes: (id, entradas) => {
          for (const e of entradas) this.agregarSubagente(id, e.uuid, e.message, e.timestamp)
        },
        terminado: (id) => this.subagenteTerminado(id, 'completed')
      }
    )
    this.subagentWatcher.iniciar(omitirExistentes)
  }

  private soltarSubagentes(): void {
    this.subagentWatcher?.cerrar()
    this.subagentWatcher = null
    this.subagentVivos.clear()
    this.pararLatido()
  }

  private flushSubagents(): void {
    if (this.subagentTimer) {
      clearTimeout(this.subagentTimer)
      this.subagentTimer = null
    }
    if (this.subagentBuf.size === 0) return
    const batches = [...this.subagentBuf.entries()].map(([parentId, messages]) => ({
      parentId,
      messages
    }))
    this.subagentBuf.clear()
    this.send('chat:subagent-batch', { tabId: this.tab.id, batches })
  }

  private flushDelta(): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer)
      this.deltaTimer = null
    }
    if (this.deltaBuf && this.streamingId) {
      this.send('chat:delta', {
        tabId: this.tab.id,
        messageId: this.streamingId,
        text: this.deltaBuf
      })
      this.deltaBuf = ''
    }
  }

  private async *input(): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      while (this.queue.length > 0) yield this.queue.shift()!
      if (this.closed) return
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }

  start(): void {
    const cliPath = resolveClaudeCli()
    // Parámetros del LLM por pestaña. Claude Code no expone temperatura de
    // muestreo: el control disponible es effort/thinking y los límites.
    const lp = this.tab.llmParams ?? {}
    const options: Options = {
      cwd: this.tab.cwd,
      abortController: this.abort,
      includePartialMessages: true,
      ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}),
      permissionMode: this.tab.permissionMode ?? 'default',
      ...(this.tab.model ? { model: this.tab.model } : {}),
      // Respaldo ante sobrecarga del principal. El SDK reintenta el modelo
      // principal al inicio de cada turno, así que una caída pasajera no deja
      // la sesión degradada para siempre.
      // El SDK lanza de forma síncrona si el respaldo coincide con el principal,
      // y esa excepción tumbaba la resurrección del resto de pestañas.
      ...(this.tab.fallbackModel && this.tab.fallbackModel !== this.tab.model
        ? { fallbackModel: this.tab.fallbackModel }
        : {}),
      ...(lp.effort ? { effort: lp.effort } : {}),
      // display 'summarized': sin él los modelos recientes devuelven los bloques
      // thinking vacíos. Sin config de thinking va como flag suelto para no
      // cambiar el presupuesto por defecto del CLI.
      ...(lp.thinkingBudget !== undefined
        ? {
            thinking:
              lp.thinkingBudget === 0
                ? { type: 'disabled' as const }
                : {
                    type: 'enabled' as const,
                    budgetTokens: lp.thinkingBudget,
                    display: 'summarized' as const
                  }
          }
        : { extraArgs: { 'thinking-display': 'summarized' } }),
      enableFileCheckpointing: true,
      ...(lp.maxTurns ? { maxTurns: lp.maxTurns } : {}),
      ...(lp.maxBudgetUsd ? { maxBudgetUsd: lp.maxBudgetUsd } : {}),
      ...(lp.systemPromptAppend
        ? {
            systemPrompt: {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              append: lp.systemPromptAppend
            }
          }
        : {}),
      ...(lp.additionalDirs?.length ? { additionalDirectories: lp.additionalDirs } : {}),
      // Requerido por el SDK para que 'bypassPermissions' (Auto total) surta
      // efecto — sin esto el modo no se aplica y todo sigue preguntando. La
      // confirmación de seguridad al usuario la hace la UI antes de activarlo.
      allowDangerouslySkipPermissions: true,
      settingSources: this.tab.useGlobalConfig === false
        ? ['project', 'local']
        : ['user', 'project', 'local'],
      ...(this.tab.claudeSessionId ? { resume: this.tab.claudeSessionId } : {}),
      canUseTool: async (toolName, input, opts) => {
        const requestId = opts.requestId ?? randomUUID()
        // Preguntas de opción múltiple: UI dedicada; la respuesta del usuario
        // viaja de vuelta en updatedInput.answers (así funciona el tool).
        if (toolName === 'AskUserQuestion') {
          const evPregunta: QuestionRequestEvent = {
            tabId: this.tab.id,
            requestId,
            questions: ((input as { questions?: unknown }).questions ?? []) as QuestionRequestEvent['questions']
          }
          return await new Promise((resolve) => {
            this.pendingQuestions.set(requestId, {
              resolve: resolve as PendingPermission['resolve'],
              input,
              event: evPregunta
            })
            opts.signal.addEventListener('abort', () => {
              if (this.pendingQuestions.delete(requestId)) {
                resolve({ behavior: 'deny', message: 'Pregunta cancelada' })
                this.send('chat:question-cancel', { tabId: this.tab.id, requestId })
              }
            })
            this.status('attention', 'Claude te hizo una pregunta')
            this.send('chat:question', evPregunta)
          })
        }
        const evPermiso: PermissionRequestEvent = {
          tabId: this.tab.id,
          requestId,
          toolName,
          title: opts.title,
          description: opts.description,
          inputPreview: safeJson(input, 1600),
          input: trimStrings(input, 40_000) as Record<string, unknown>,
          canAlwaysAllow: Boolean(opts.suggestions?.length)
        }
        return await new Promise((resolve) => {
          this.pendingPermissions.set(requestId, {
            resolve: resolve as PendingPermission['resolve'],
            input,
            suggestions: opts.suggestions,
            event: evPermiso
          })
          opts.signal.addEventListener('abort', () => {
            if (this.pendingPermissions.delete(requestId)) {
              resolve({ behavior: 'deny', message: 'Operación cancelada' })
              this.send('chat:permission-cancel', { tabId: this.tab.id, requestId })
            }
          })
          this.status('attention', `Claude pide permiso para ${toolName}`)
          this.send('chat:permission-request', evPermiso)
        })
      }
    }

    try {
      this.q = this.queryFn({ prompt: this.input(), options })
    } catch (err) {
      this.q = null
      this.send('chat:error', { tabId: this.tab.id, message: friendlyError(err) })
      this.status('exited')
      return
    }
    void this.run()
    // En streaming input el `init` no llega hasta el primer turno, pero el
    // handshake inicial ya trae modelos y comandos: sin esto, el selector de
    // modelos sale vacío hasta que el usuario envía algo.
    void this.loadCommands()
    void this.loadModels()
    this.vigilarSubagentes(true)
  }

  private async run(): Promise<void> {
    if (!this.q) return
    try {
      for await (const msg of this.q) {
        // Mensajes de subagentes: se capturan aparte para el visor por tool_use
        if ('parent_tool_use_id' in msg && msg.parent_tool_use_id) {
          if (msg.type === 'assistant') {
            this.agregarSubagente(
              msg.parent_tool_use_id,
              msg.uuid,
              msg.message,
              sdkTimestamp(msg)
            )
          }
          continue
        }

        if (msg.type === 'stream_event') {
          const ev = msg.event as { type: string; delta?: { type?: string; text?: string } }
          if (ev.type === 'message_start') {
            this.streamingId = randomUUID()
            this.streamingText = ''
            this.send('chat:stream-start', { tabId: this.tab.id, messageId: this.streamingId })
          } else if (
            ev.type === 'content_block_delta' &&
            ev.delta?.type === 'text_delta' &&
            ev.delta.text &&
            this.streamingId
          ) {
            this.deltaBuf += ev.delta.text
            this.streamingText += ev.delta.text
            if (!this.deltaTimer) {
              this.deltaTimer = setTimeout(() => this.flushDelta(), 100)
            }
          }
        } else if (msg.type === 'assistant') {
          // El usage de cada mensaje assistant refleja la ventana de contexto
          // en uso: input + tokens servidos/creados en caché de ese request.
          const usage = (msg.message as {
            usage?: {
              input_tokens?: number
              cache_read_input_tokens?: number
              cache_creation_input_tokens?: number
              output_tokens?: number
            }
          }).usage
          if (usage) {
            this.ctxTokens =
              (usage.input_tokens ?? 0) +
              (usage.cache_read_input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0)
            this.outTokens += usage.output_tokens ?? 0
            // El turno de compactado todavía reporta el contexto viejo y
            // enorme; solo cuando llega un usage con el contexto ya reducido
            // sabemos que lo que mostramos son los tokens nuevos.
            if (this.compactUi && this.ctxTokens < this.compactFromTokens * 0.9) {
              this.endCompactUi()
            }
            this.sendHealth()
          }
          const chat = toChatMessage(msg.uuid, msg.message, sdkTimestamp(msg))
          if (chat) {
            // Espejo del plan de tareas. Claude Code planifica de dos formas
            // según versión: TodoWrite (lista completa en cada llamada) o el
            // sistema de tareas TaskCreate/TaskUpdate (incremental). Se
            // soportan ambas para que el widget nunca quede vacío.
            const content = (msg.message as { content?: unknown }).content
            if (Array.isArray(content)) {
              for (const block of content) {
                if (block?.type !== 'tool_use') continue
                if (block.name === 'TodoWrite') {
                  const todos = (block.input as { todos?: TodoItem[] })?.todos
                  if (Array.isArray(todos)) {
                    this.tasks.applyTodoWrite(todos)
                    this.emitTasks()
                  }
                } else if (block.name === 'TaskCreate') {
                  // el id real llega en el tool_result («Task #12 created…»)
                  this.tasks.noteCreate(String(block.id), block.input as { subject?: string })
                } else if (block.name === 'TaskUpdate') {
                  if (this.tasks.applyUpdate(block.input as { taskId?: string })) this.emitTasks()
                }
              }
            }
            this.flushDelta()
            this.send('chat:message', { tabId: this.tab.id, message: chat, replacesStreaming: true })
          }
          // El CLI emite un assistant por bloque: el de thinking llega antes que
          // el texto del MISMO mensaje de la API y cortar aquí perdería sus deltas.
          const bloques = (msg.message as { content?: unknown }).content
          const soloThinking =
            Array.isArray(bloques) &&
            bloques.length > 0 &&
            bloques.every((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking')
          if (!soloThinking) {
            this.streamingId = null
            this.deltaBuf = ''
            this.streamingText = ''
          }
        } else if (msg.type === 'user') {
          // tool_results del turno (el SDK re-emite el user message sintético)
          const content = (msg.message as { content?: unknown }).content
          if (Array.isArray(content)) {
            for (const block of content) {
              // Los agentes en background terminan con una <task-notification>:
              // es la señal fiable de que ESE agente acabó.
              if (block?.type === 'text' && typeof block.text === 'string' && block.text.includes('<task-notification>')) {
                const toolUseId = block.text.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1]
                const status = block.text.match(/<status>([^<]+)<\/status>/)?.[1]
                if (toolUseId) {
                  this.subagenteTerminado(toolUseId, status)
                }
              }
              if (block?.type === 'tool_result') {
                const resultText = extractBlockText(block.content)
                // Resultado de un TaskCreate: trae el id real («Task #12 created»)
                if (this.tasks.resolveCreate(String(block.tool_use_id), resultText)) {
                  this.emitTasks()
                }
                this.send('chat:tool-result', {
                  tabId: this.tab.id,
                  toolUseId: block.tool_use_id,
                  result: resultText.slice(0, 4000),
                  isError: Boolean(block.is_error)
                })
              }
            }
          }
        } else if (msg.type === 'rate_limit_event') {
          // Consumo de los límites de la suscripción. Llega una ventana por
          // evento (5h, semanal, …) y solo cuando cambia, así que se acumulan.
          const info = (msg as { rate_limit_info?: {
            status?: 'allowed' | 'allowed_warning' | 'rejected'
            rateLimitType?: string
            utilization?: number
            resetsAt?: number
          } }).rate_limit_info
          if (info?.rateLimitType) {
            this.limits.set(info.rateLimitType, {
              type: info.rateLimitType,
              pct: normalizeUtilization(info.utilization),
              // resetsAt puede venir en segundos: normalizar a ms
              ...(info.resetsAt
                ? { resetsAt: info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt }
                : {}),
              ...(info.status ? { status: info.status } : {})
            })
            this.sendHealth()
          }
        } else if (msg.type === 'system' && msg.subtype === 'api_retry') {
          // El SDK avisa de cada petición que falla y va a reintentarse. Es la
          // señal más temprana y más honesta de que un modelo está caído: llega
          // antes de que Anthropic abra el incidente, y sabe qué modelo era.
          const r = msg as unknown as {
            error_status?: number | null
            attempt?: number
            error?: { message?: string }
          }
          this.watcher?.recordFault(
            this.tab.model ?? this.sessionModel,
            r.error_status ?? null,
            r.error?.message ?? `Reintento ${r.attempt ?? 1} tras error de API`
          )
        } else if (msg.type === 'system' && msg.subtype === 'task_started') {
          // Un Bash también es una tarea: solo interesan los agentes del hilo.
          const t = msg as unknown as { task_type?: string; tool_use_id?: string; spawn_depth?: number }
          if (t.task_type === 'local_agent' && t.tool_use_id && (t.spawn_depth ?? 1) <= 1) {
            this.subagenteEnMarcha(t.tool_use_id)
          }
        } else if (msg.type === 'system' && msg.subtype === 'task_notification') {
          const t = msg as unknown as { tool_use_id?: string; status?: string }
          if (t.tool_use_id && this.subagentVivos.has(t.tool_use_id)) {
            this.subagenteTerminado(t.tool_use_id, t.status)
          }
        } else if (msg.type === 'system' && msg.subtype === 'init') {
          this.updateSession((msg as { session_id?: string }).session_id)
          const initModel = (msg as { model?: string }).model
          if (initModel) {
            this.sessionModel = initModel
            this.ctxWindow = contextWindowFor(initModel)
            this.send('chat:init-model', { tabId: this.tab.id, model: initModel })
          }
          void this.loadCommands()
          void this.loadModels()
        } else if (msg.type === 'result') {
          this.updateSession(msg.session_id)
          // total_cost_usd es el acumulado de la query (y un resume arranca del
          // total guardado): el coste del turno es la diferencia. Un total menor
          // indica /clear; un 0 es un result de error con valores a cero.
          const total = 'total_cost_usd' in msg ? msg.total_cost_usd : 0
          let turnCostUsd: number | undefined
          if (total === 0) {
            turnCostUsd = 0
          } else {
            if (this.costBase !== null) turnCostUsd = total >= this.costBase ? total - this.costBase : total
            this.costBase = total
          }
          const modelUsage = (msg as { modelUsage?: Record<string, unknown> }).modelUsage
          const meta: ChatResultMeta = {
            tabId: this.tab.id,
            sessionId: msg.session_id,
            costUsd: 'total_cost_usd' in msg ? msg.total_cost_usd : 0,
            inputTokens: 'usage' in msg ? (msg.usage?.input_tokens ?? 0) : 0,
            outputTokens: 'usage' in msg ? (msg.usage?.output_tokens ?? 0) : 0,
            numTurns: msg.num_turns,
            isError: msg.is_error,
            errorText: msg.subtype !== 'success' ? msg.subtype : undefined,
            ...(typeof msg.duration_ms === 'number' ? { durationMs: msg.duration_ms } : {}),
            ...(modelUsage && Object.keys(modelUsage).length > 0
              ? { models: Object.keys(modelUsage) }
              : {}),
            ...(turnCostUsd !== undefined ? { turnCostUsd } : {})
          }
          this.turnoEnCurso = false
          const pedido = this.turnosPedidos > 0
          if (pedido) this.turnosPedidos--
          this.send('chat:result', meta)
          // Un turno cerrado en error de modelo/API confirma el fallo; uno que
          // termina bien limpia los fallos previos de ese modelo, para que un
          // pico corto no deje el aviso encendido diez minutos.
          const razon = (msg as unknown as { terminal_reason?: string }).terminal_reason
          const modeloTurno = this.tab.model ?? this.sessionModel
          if (razon === 'model_error' || razon === 'api_error') {
            this.watcher?.recordFault(modeloTurno, null, `El turno terminó en ${razon}`)
          } else if (!msg.is_error) {
            this.watcher?.recordSuccess(modeloTurno)
          }
          this.costUsd = 'total_cost_usd' in msg ? msg.total_cost_usd : this.costUsd
          this.numTurns = msg.num_turns
          this.sendHealth()
          // persistir la salud: el widget la recupera tras reiniciar la app
          this.store.updateTab(this.tab.id, { lastHealth: this.health() })
          // Auto-compact parametrizable: al cerrar el turno, si el contexto
          // superó el umbral, se envía /compact; el result del compact dispara
          // la instrucción de retomar el proceso si lo había.
          const lp = this.tab.llmParams ?? {}
          const decision = {
            window: this.ctxWindow,
            globalTokens: this.store.globalSettings.autoCompactTokens,
            tabTokens: lp.autoCompactTokens,
            tabPct: lp.autoCompactPct,
            ctxTokens: this.ctxTokens,
            autoCompacts: this.autoCompacts,
            compacting: this.compacting,
            closed: this.closed
          }
          const usedPct = this.ctxWindow > 0 ? (this.ctxTokens / this.ctxWindow) * 100 : 0
          // Aviso de tope agotado: va FUERA de la cadena de decisiones para no
          // bloquear la auto-continuación, que es un automatismo independiente.
          const threshold = resolveCompactThreshold(decision)
          if (
            !this.compacting &&
            !this.closed &&
            !this.compactCapNotified &&
            this.autoCompacts >= MAX_AUTO_COMPACTS &&
            threshold > 0 &&
            this.ctxTokens >= threshold
          ) {
            this.compactCapNotified = true
            this.endCompactUi()
            this.send('chat:auto-compact', {
              tabId: this.tab.id,
              phase: 'capped',
              pct: Math.round(usedPct),
              tokens: this.ctxTokens,
              count: this.autoCompacts,
              max: MAX_AUTO_COMPACTS
            })
          }
          if (this.compacting) {
            this.compacting = false
            setTimeout(() => {
              if (this.closed) return
              this.send('chat:auto-compact', { tabId: this.tab.id, phase: 'done', pct: 0 })
              this.sendUserText(
                'El contexto acaba de ser compactado automáticamente. Si había un proceso o tarea en curso, continúa exactamente donde quedó sin repetir trabajo ya hecho; si no había nada pendiente, responde únicamente «Listo».'
              )
            }, 800)
          } else if (shouldAutoCompact(decision)) {
            this.compacting = true
            this.beginCompactUi()
            this.autoCompacts++
            const pct = Math.round(usedPct)
            const n = this.autoCompacts
            setTimeout(() => {
              if (this.closed) return
              this.send('chat:auto-compact', {
                tabId: this.tab.id,
                phase: 'start',
                pct,
                tokens: this.ctxTokens,
                count: n,
                max: MAX_AUTO_COMPACTS
              })
              this.sendUserText('/compact')
            }, 800)
          } else if (
            // Auto-continuación: si se detuvo por límite de TURNOS y el usuario
            // la activó, re-inyectar la instrucción (tope 5 para evitar bucles).
            // Nunca aplica al límite de presupuesto USD: ese tope es de seguridad.
            msg.subtype === 'error_max_turns' &&
            this.tab.llmParams?.autoContinue &&
            this.autoContinues < 5 &&
            !this.closed
          ) {
            this.autoContinues++
            const n = this.autoContinues
            setTimeout(() => {
              if (this.closed) return
              this.send('chat:auto-continue', { tabId: this.tab.id, count: n })
              this.sendUserText(
                'Continúa con el proceso exactamente donde quedaste. No repitas trabajo ya hecho; retoma la siguiente acción pendiente.'
              )
            }, 800)
          }
          if (pedido) this.status('done', 'Claude terminó')
          else this.status('idle')
        }
      }
      // El CLI salió sin error y sin que la pestaña lo pidiera: lo que se
      // escriba después iría a una cola que ya nadie lee.
      if (!this.closed) {
        this.q = null
        this.turnoEnCurso = false
        this.send('chat:error', {
          tabId: this.tab.id,
          message: 'El proceso de Claude terminó. Relanza la pestaña para continuar.'
        })
        this.status('exited')
      }
    } catch (err) {
      if (!this.closed) {
        // que un fallo no deje el indicador de compactación encendido para siempre
        this.compacting = false
        this.endCompactUi()
        this.q = null
        this.turnoEnCurso = false
        this.send('chat:error', { tabId: this.tab.id, message: friendlyError(err) })
        this.status('exited')
      }
    } finally {
      this.soltarSubagentes()
    }
  }

  private updateSession(sessionId?: string): void {
    if (sessionId && sessionId !== this.tab.claudeSessionId) {
      this.tab.claudeSessionId = sessionId
      this.store.updateTab(this.tab.id, { claudeSessionId: sessionId })
      this.send('tab:session', { tabId: this.tab.id, sessionId })
      this.vigilarSubagentes(false)
    }
  }

  private async loadCommands(attempt = 0): Promise<void> {
    try {
      const cmds = await this.q?.supportedCommands()
      if (cmds?.length) {
        this.commands = cmds.map((c: { name: string; description?: string }) => ({
          name: c.name,
          description: c.description ?? ''
        }))
        this.send('chat:commands', { tabId: this.tab.id, commands: this.commands })
        return
      }
    } catch (err) {
      console.error(`supportedCommands (intento ${attempt + 1}):`, err)
    }
    // El control request puede no estar listo justo tras el init: reintentar
    if (attempt < 3 && !this.closed) {
      setTimeout(() => void this.loadCommands(attempt + 1), 4000 * (attempt + 1))
    }
  }

  private async loadModels(attempt = 0): Promise<void> {
    try {
      const models = await this.q?.supportedModels()
      if (models?.length) {
        this.models = models.map((m) => ({
          value: m.value,
          displayName: m.displayName,
          ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
          ...(m.description ? { description: m.description } : {}),
          ...(m.supportedEffortLevels ? { supportedEffortLevels: m.supportedEffortLevels } : {})
        }))
        this.send('chat:models', { tabId: this.tab.id, models: this.models })
        return
      }
    } catch (err) {
      console.error(`supportedModels (intento ${attempt + 1}):`, err)
    }
    if (attempt < 3 && !this.closed) {
      setTimeout(() => void this.loadModels(attempt + 1), 4000 * (attempt + 1))
    }
  }

  async setModel(model: string | undefined): Promise<void> {
    this.tab.model = model
    this.store.updateTab(this.tab.id, { model })
    // Cambiar de modelo en caliente cambia la ventana disponible. Sin esto, el
    // auto-compact seguiría midiendo contra la ventana del modelo anterior
    // hasta el siguiente arranque: al pasar de 1M a 200K, comprimiría tarde.
    this.ctxWindow = contextWindowFor(model ?? this.sessionModel)
    this.sendHealth()
    try {
      await this.q?.setModel(model)
    } catch (err) {
      console.error('setModel:', err)
    }
  }

  /**
   * Estado completo para un cliente que se incorpora a mitad de conversación.
   * El historial no va aquí: se lee del transcript en disco con `chat:history`.
   */
  snapshot(): SessionSnapshot {
    return {
      tabId: this.tab.id,
      busy: this.turnoEnCurso,
      streaming: this.streamingId
        ? { messageId: this.streamingId, text: this.streamingText }
        : null,
      permissions: [...this.pendingPermissions.values()].map((p) => p.event),
      questions: [...this.pendingQuestions.values()].map((q) => q.event),
      todos: this.tasks.list(),
      health: this.health(),
      commands: this.commands,
      models: this.models
    }
  }

  /**
   * `origen` decide si el mensaje se refleja a los clientes. Lo que escribe una
   * persona tiene que verse en los dos dispositivos en el momento del envío, no
   * cuando el turno cierra y se relee el transcript. Lo que envía la app sola
   * (auto-continuación, /compact y su reanudación) no se refleja: nadie lo
   * escribió y ensuciaría la conversación.
   */
  sendUserText(
    text: string,
    attachments?: ChatAttachment[],
    origen: 'usuario' | 'sistema' = 'sistema'
  ): void {
    if (!this.q) {
      this.send('chat:error', {
        tabId: this.tab.id,
        message: 'La sesión de Claude no está activa: el mensaje no se envió. Relanza la pestaña.'
      })
      this.status('exited')
      return
    }
    const content =
      attachments && attachments.length > 0
        ? [
            ...(text.trim() ? [{ type: 'text' as const, text }] : []),
            ...attachments.map((a) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: a.mediaType, data: a.dataBase64 }
            }))
          ]
        : text
    // El uuid propio es el que el CLI guarda en el transcript: sirve de ancla
    // para rewindFiles y hace coincidir el eco con el historial releído.
    const uuid = randomUUID()
    this.queue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid
    })
    this.waiters.splice(0).forEach((w) => w())
    this.turnoEnCurso = true
    this.turnosPedidos++
    // /clear no es un mensaje: es el borrón, y la vista ya lo refleja vaciándose
    if (origen === 'usuario' && text.trim() !== '/clear') {
      const eco: ChatMessage = {
        id: uuid,
        role: 'user',
        text: recortarParaVista(text),
        toolUses: [],
        timestamp: new Date().toISOString(),
        ...(attachments?.length
          ? { images: attachments.map((a) => `data:${a.mediaType};base64,${a.dataBase64}`) }
          : {})
      }
      this.send('chat:message', { tabId: this.tab.id, message: eco, replacesStreaming: false, echo: true })
    }
    this.status('working')
  }

  /** `userMessageId` es el uuid del mensaje del usuario (eco o transcript). */
  async rewindFiles(userMessageId: string, dryRun: boolean): Promise<RewindResult> {
    if (!this.q) return { canRewind: false, error: 'La sesión de chat no está activa' }
    try {
      const r = await this.q.rewindFiles(userMessageId, { dryRun })
      return {
        canRewind: r.canRewind,
        ...(r.error ? { error: r.error } : {}),
        ...(r.filesChanged ? { filesChanged: r.filesChanged } : {}),
        ...(r.insertions !== undefined ? { insertions: r.insertions } : {}),
        ...(r.deletions !== undefined ? { deletions: r.deletions } : {})
      }
    } catch (err) {
      return { canRewind: false, error: String(err instanceof Error ? err.message : err).slice(0, 600) }
    }
  }

  resetAutoCompacts(): void {
    this.autoCompacts = 0
    this.compactCapNotified = false
  }

  /** Enciende el indicador de compactación (barra en el chat + widget Salud) */
  private beginCompactUi(): void {
    this.compactUi = true
    this.compactFromTokens = this.ctxTokens
    if (this.compactUiTimer) clearTimeout(this.compactUiTimer)
    // si algo sale mal y nunca llega un contexto reducido, no dejar la barra viva
    this.compactUiTimer = setTimeout(() => this.endCompactUi(), 180_000)
    this.sendHealth()
  }

  private endCompactUi(): void {
    if (this.compactUiTimer) {
      clearTimeout(this.compactUiTimer)
      this.compactUiTimer = null
    }
    if (!this.compactUi) return
    this.compactUi = false
    this.sendHealth()
  }

  /** El usuario escribió /compact a mano: mismo indicador que en el automático */
  markCompacting(): void {
    this.beginCompactUi()
    this.send('chat:auto-compact', {
      tabId: this.tab.id,
      phase: 'start',
      pct: Math.round(this.ctxWindow > 0 ? (this.ctxTokens / this.ctxWindow) * 100 : 0),
      tokens: this.ctxTokens
    })
  }

  async interrupt(): Promise<void> {
    try {
      await this.q?.interrupt()
      this.status('idle', 'Interrumpido')
    } catch (err) {
      console.error('interrupt:', err)
    }
  }

  /** true si el cambio en vivo funcionó; false = hay que reiniciar la sesión */
  async setPermissionMode(mode: PermissionModeId): Promise<boolean> {
    this.tab.permissionMode = mode
    this.store.updateTab(this.tab.id, { permissionMode: mode })
    try {
      await this.q?.setPermissionMode(mode)
      return true
    } catch (err) {
      console.error('setPermissionMode:', err)
      return false
    }
  }

  resolvePermission(requestId: string, decision: 'allow' | 'always' | 'deny'): void {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) return
    this.pendingPermissions.delete(requestId)
    // El otro dispositivo tiene la misma tarjeta en pantalla y nadie le ha dicho
    // que ya se respondió. El evento significa «esta petición dejó de estar
    // pendiente», lo mismo si se canceló que si la contestó el de al lado.
    this.send('chat:permission-cancel', { tabId: this.tab.id, requestId })
    if (decision === 'deny') {
      pending.resolve({
        behavior: 'deny',
        message: 'El usuario denegó esta acción desde Claude Deck'
      })
    } else {
      pending.resolve({
        behavior: 'allow',
        updatedInput: pending.input,
        ...(decision === 'always' && pending.suggestions?.length
          ? { updatedPermissions: pending.suggestions }
          : {})
      })
    }
    this.status('working')
  }

  /** Respuestas del usuario a AskUserQuestion: {"pregunta": "opción elegida"} */
  resolveQuestion(requestId: string, answers: Record<string, string> | null): void {
    const pending = this.pendingQuestions.get(requestId)
    if (!pending) return
    this.pendingQuestions.delete(requestId)
    this.send('chat:question-cancel', { tabId: this.tab.id, requestId })
    if (!answers) {
      pending.resolve({ behavior: 'deny', message: 'El usuario cerró la pregunta sin responder' })
    } else {
      pending.resolve({
        behavior: 'allow',
        updatedInput: { ...pending.input, answers }
      })
    }
    this.status('working')
  }

  stop(): void {
    this.closed = true
    this.soltarSubagentes()
    // timers de batching: sin esto quedaban callbacks apuntando a una pestaña
    // ya cerrada (hasta 150 ms) y podían intentar enviar a una ventana muerta
    if (this.deltaTimer) clearTimeout(this.deltaTimer)
    if (this.subagentTimer) clearTimeout(this.subagentTimer)
    if (this.compactUiTimer) clearTimeout(this.compactUiTimer)
    this.deltaTimer = null
    this.subagentTimer = null
    for (const [id, p] of this.pendingPermissions) {
      p.resolve({ behavior: 'deny', message: 'Pestaña cerrada' })
      this.pendingPermissions.delete(id)
    }
    for (const [id, p] of this.pendingQuestions) {
      p.resolve({ behavior: 'deny', message: 'Pestaña cerrada' })
      this.pendingQuestions.delete(id)
    }
    this.waiters.splice(0).forEach((w) => w())
    this.abort.abort()
    // abort() corta el stream pero no garantiza la muerte del CLI: close() es la
    // terminación forzada que documenta el SDK. Sin esto quedaban claude.exe
    // huérfanos acumulándose cada vez que se paraba una sesión.
    try {
      void this.q?.close()
    } catch {
      /* la query ya estaba cerrada */
    }
    this.q = null
  }
}

export class ChatSessionManager {
  private sessions = new Map<string, ChatSession>()

  constructor(
    private store: Store,
    private bus: Emitter,
    private watcher?: StatusWatcher
  ) {}

  start(tab: TabState): void {
    this.stop(tab.id)
    const session = new ChatSession(tab, this.store, this.bus, this.watcher)
    this.sessions.set(tab.id, session)
    session.start()
  }

  /**
   * Sesión «al margen»: corre en paralelo a la del chat principal sin tocar su
   * hilo. Se enruta con una clave sintética (`aparte::<widgetId>`) que no existe
   * en `store.tabs`, así que todo lo que la sesión intente persistir —sessionId,
   * lastHealth— cae en un no-op y la pestaña real queda intacta.
   *
   * Los automatismos van desactivados a propósito: una sesión al margen que se
   * auto-compacte o se auto-continúe reinyectaría prompts por su cuenta.
   */
  startAparte(base: TabState, asideId: string, modo: AparteModo): void {
    this.stop(asideId)
    const fantasma: TabState = {
      ...base,
      id: asideId,
      // 'limpia' arranca sin resume; 'fork' hereda el contexto del chat principal
      claudeSessionId: modo === 'fork' ? base.claudeSessionId : undefined,
      llmParams: {
        ...(base.llmParams ?? {}),
        autoContinue: false,
        autoCompactTokens: 0
      },
      lastHealth: undefined
    }
    const session = new ChatSession(fantasma, this.store, this.bus, this.watcher)
    this.sessions.set(asideId, session)
    session.start()
  }

  send(tabId: string, text: string, attachments?: ChatAttachment[]): void {
    const session = this.sessions.get(tabId)
    if (!session) {
      try {
        this.bus.send('chat:error', {
          tabId,
          message: 'La pestaña no tiene sesión de Claude: el mensaje no se envió. Relanza la pestaña.'
        })
      } catch {
        /* ventana cerrándose */
      }
      return
    }
    // mensaje real del usuario: resetea los contadores de automatismos, que
    // solo acotan cadenas SIN intervención humana
    session.autoContinues = 0
    session.resetAutoCompacts()
    // /compact escrito a mano: mismo indicador de progreso que el automático
    if (text.trim().toLowerCase() === '/compact') session.markCompacting()
    session.sendUserText(text, attachments, 'usuario')
  }

  commandsFor(tabId: string): SlashCommandInfo[] {
    return this.sessions.get(tabId)?.commands ?? []
  }

  modelsFor(tabId: string): ModelOption[] {
    return this.sessions.get(tabId)?.models ?? []
  }

  healthFor(tabId: string): ChatHealth | null {
    return this.sessions.get(tabId)?.health() ?? null
  }

  snapshotFor(tabId: string): SessionSnapshot | null {
    return this.sessions.get(tabId)?.snapshot() ?? null
  }

  /** Snapshot de cada sesión viva: alimenta el panel de actividad. */
  snapshotAll(): SessionSnapshot[] {
    return [...this.sessions.values()].map((s) => s.snapshot())
  }

  async setModel(tabId: string, model: string | undefined): Promise<void> {
    const session = this.sessions.get(tabId)
    if (session) {
      await session.setModel(model)
      return
    }
    // Sin sesión viva no hay a quién pedírselo en caliente, pero la elección
    // debe sobrevivir igual: antes se perdía al reiniciar la app porque la
    // persistencia vivía dentro de ChatSession.setModel.
    const tab = this.store.tabs.find((t) => t.id === tabId)
    if (!tab) return
    tab.model = model
    this.store.updateTab(tabId, { model })
  }

  /** Modelo de respaldo de la pestaña. Solo se aplica al arrancar la sesión,
   *  así que reinicia con resume si ya estaba corriendo. */
  setFallbackModel(tabId: string, fallbackModel: string | undefined): void {
    const tab = this.store.tabs.find((t) => t.id === tabId)
    if (!tab) return
    tab.fallbackModel = fallbackModel
    this.store.updateTab(tabId, { fallbackModel })
    if (this.sessions.has(tabId)) this.start(tab)
  }

  /** Persiste los parámetros del LLM y reinicia la sesión con resume para
   *  aplicarlos (la conversación continúa donde iba). */
  setLlmParams(tabId: string, params: LlmParams): void {
    const tab = this.store.tabs.find((t) => t.id === tabId)
    if (!tab) return
    tab.llmParams = params
    this.store.updateTab(tabId, { llmParams: params })
    if (this.sessions.has(tabId)) this.start(tab)
  }

  async interrupt(tabId: string): Promise<void> {
    await this.sessions.get(tabId)?.interrupt()
  }

  async rewindFiles(tabId: string, userMessageId: string, dryRun: boolean): Promise<RewindResult> {
    const session = this.sessions.get(tabId)
    if (!session) return { canRewind: false, error: 'La pestaña no tiene una sesión de chat activa' }
    return session.rewindFiles(userMessageId, dryRun)
  }

  async setPermissionMode(tabId: string, mode: PermissionModeId): Promise<void> {
    const session = this.sessions.get(tabId)
    if (!session) return
    const ok = await session.setPermissionMode(mode)
    if (!ok) {
      // El CLI rechazó el cambio en vivo: reiniciar la sesión con resume para
      // que el nuevo modo aplique desde el arranque (la conversación continúa).
      const tab = this.store.tabs.find((t) => t.id === tabId)
      if (tab) this.start(tab)
    }
  }

  resolvePermission(tabId: string, requestId: string, decision: 'allow' | 'always' | 'deny'): void {
    this.sessions.get(tabId)?.resolvePermission(requestId, decision)
  }

  resolveQuestion(tabId: string, requestId: string, answers: Record<string, string> | null): void {
    this.sessions.get(tabId)?.resolveQuestion(requestId, answers)
  }

  isActive(tabId: string): boolean {
    return this.sessions.has(tabId)
  }

  stop(tabId: string): void {
    this.sessions.get(tabId)?.stop()
    this.sessions.delete(tabId)
  }

  stopAll(): void {
    for (const id of [...this.sessions.keys()]) this.stop(id)
  }
}

// ---------- helpers ----------

/** Copia el input recortando strings largos: mantiene la estructura para el
 *  render rico de la tarjeta de permisos sin inflar el payload IPC. */
function trimStrings(v: unknown, max: number): unknown {
  if (typeof v === 'string') {
    return v.length > max ? v.slice(0, max) + `\n… (recortado, ${v.length} caracteres en total)` : v
  }
  if (Array.isArray(v)) return v.map((x) => trimStrings(x, max))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) out[k] = trimStrings(val, max)
    return out
  }
  return v
}

function safeJson(v: unknown, max: number): string {
  try {
    const s = JSON.stringify(v, null, 2) ?? ''
    return s.length > max ? s.slice(0, max) + '\n…' : s
  } catch {
    return String(v)
  }
}

function extractBlockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((b: { type?: string }) => b?.type === 'text')
      .map((b: { text?: string }) => b.text ?? '')
      .join('\n')
  }
  return ''
}

/**
 * Convierte un BetaMessage del SDK a nuestro ChatMessage (texto + tool uses).
 *
 * `timestamp` es la marca del emisor cuando el SDK la trae. Se cae a la hora de
 * recepción porque el propio SDK documenta que los emisores antiguos la omiten,
 * y una burbuja sin hora se ve peor que una hora con unos milisegundos de
 * desfase.
 */
export function toChatMessage(
  uuid: string,
  message: unknown,
  timestamp?: string
): ChatMessage | null {
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return null
  let text = ''
  let thinking = ''
  const toolUses: ChatMessage['toolUses'] = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      text += (text ? '\n' : '') + block.text
    } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
      thinking += (thinking ? '\n\n' : '') + block.thinking
    } else if (block?.type === 'tool_use') {
      const inputObj = trimStrings(block.input, 8000)
      toolUses.push({
        id: String(block.id ?? randomUUID()),
        name: String(block.name ?? 'tool'),
        input: safeJson(block.input, 1200),
        ...(inputObj && typeof inputObj === 'object' && !Array.isArray(inputObj)
          ? { inputObj: inputObj as Record<string, unknown> }
          : {})
      })
    }
  }
  if (!text && !thinking && toolUses.length === 0) return null
  return {
    id: uuid,
    role: 'assistant',
    text,
    toolUses,
    ...(thinking ? { thinking } : {}),
    timestamp: timestamp ?? new Date().toISOString()
  }
}

/**
 * Marca de tiempo del mensaje del SDK. El tipo `SDKMessage` no la declara en
 * todas sus variantes, pero el emisor la incluye; se lee defensivamente para
 * que un cambio de forma degrade a la hora de recepción en vez de romper.
 */
function sdkTimestamp(msg: unknown): string | undefined {
  const t = (msg as { timestamp?: unknown }).timestamp
  return typeof t === 'string' ? t : undefined
}

function friendlyError(err: unknown): string {
  const s = String(err)
  if (s.includes('ENOENT') || s.includes('not found')) {
    return 'No se encontró el CLI de Claude Code. Verifica que `claude` esté instalado y en el PATH.'
  }
  return s.slice(0, 600)
}
