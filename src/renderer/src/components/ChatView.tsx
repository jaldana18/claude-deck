import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AskQuestion,
  ChatAttachment,
  ChatMessage,
  LlmParams,
  ModelOption,
  OwnerState,
  PermissionModeId,
  PermissionRequestEvent,
  QuestionRequestEvent,
  SlashCommandInfo,
  TabState,
  TodoItem,
  WidgetState
} from '../../../shared/types'
import { subscribeChat } from '../chatBus'
import { WidgetDock } from './WidgetDock'
import { isImagePath, relativeToCwd } from '../../../shared/paths'
import { fusionarSubagente } from '../../../shared/subagentes'
import { appendDelta, type StreamChunk } from '../../../shared/streamBuffer'
import { formatFullTime, formatMessageTime, runDuration } from '../../../shared/messageTime'
import {
  MAX_QUEUE,
  canQueue,
  dequeue,
  enqueue,
  queueLabel,
  removeQueued,
  type QueuedMessage
} from '../../../shared/messageQueue'
import { Markdown, MarkdownCwd } from './Markdown'
import { PermissionDetail } from './PermissionDetail'
import {
  IconBot,
  IconCommand,
  IconEye,
  IconList,
  IconPaperclip,
  IconSend,
  IconStop,
  IconTasks,
  IconTune,
  IconX
} from './Icons'
import { MessageActions, type BubbleActions } from './chatview/MessageActions'
import { RewindDialog } from './chatview/RewindDialog'
import { RetryMenu } from './chatview/RetryMenu'
import { PromptIndex, type PromptEntry } from './chatview/PromptIndex'
import { ModeChip, ModelChip } from './chatview/ComposerChips'
import { isNoticeId } from './chatview/deckExtra'
import { extractMentions, mentionAt, removeMention, useFileMentions } from './chatview/mentions'
import {
  ToolActivity,
  TurnSummary,
  TurnSeparator,
  SystemNotice,
  ThinkingBlock,
  LiveStatus,
  CopyButton,
  computeTurnChanges,
  parseSystemNotice,
  type RichToolUse
} from './chat'

interface Props {
  tab: TabState
  visible: boolean
  widgets: WidgetState[]
  onWidgetsChange: (widgets: WidgetState[]) => void
}

interface Attachment extends ChatAttachment {
  dataUrl: string
}

/**
 * Parámetros del LLM de la pestaña. Claude Code no expone la temperatura de
 * muestreo: el control real es el esfuerzo de razonamiento y el thinking.
 * Guardar reinicia la sesión con resume (la conversación continúa).
 */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
/** Paradas del slider de thinking: off · adaptativo · presupuestos fijos */
const THINK_STOPS: { label: string; budget: number | undefined }[] = [
  { label: 'off', budget: 0 },
  { label: 'adaptativo', budget: undefined },
  { label: '4k', budget: 4096 },
  { label: '8k', budget: 8192 },
  { label: '16k', budget: 16_384 },
  { label: '32k', budget: 32_768 }
]

/**
 * Paradas del auto-compact POR PESTAÑA, en tokens absolutos. El primer tramo
 * hereda el ajuste global (Ajustes de la app) y el segundo lo apaga solo aquí.
 * Se usan tokens y no % porque el % dependía de acertar la ventana del modelo,
 * que es justo lo que estaba mal: los modelos actuales son de 1M sin sufijo.
 */
const COMPACT_STOPS: { label: string; tokens: number | undefined }[] = [
  { label: 'global', tokens: undefined },
  { label: 'off', tokens: 0 },
  { label: '100k', tokens: 100_000 },
  { label: '150k', tokens: 150_000 },
  { label: '200k', tokens: 200_000 },
  { label: '300k', tokens: 300_000 }
]

/**
 * Banda de progreso mientras se compacta el contexto. La compactación no
 * reporta avance real (el modelo está leyendo la conversación entera para
 * resumirla), así que la barra es indeterminada y lo que sí se muestra —
 * porque sí es información— es el tiempo transcurrido.
 */
function CompactBar(p: { startedAt: number }): React.JSX.Element {
  const [secs, setSecs] = useState(0)
  useEffect(() => {
    const tick = (): void => setSecs(Math.floor((Date.now() - p.startedAt) / 1000))
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [p.startedAt])
  return (
    <div className="compact-bar" role="status" aria-live="polite">
      <div className="compact-bar-head">
        <span>⟳ Compactando el contexto…</span>
        <span className="compact-bar-secs">{secs}s</span>
      </div>
      <div className="healthw-bar">
        <div className="healthw-fill indeterminate" />
      </div>
    </div>
  )
}

/** Slider estilo mockup 1c: barra con porción acento y perilla blanca */
function ParamSlider(p: {
  label: string
  valueLabel: string
  min: number
  max: number
  value: number
  onChange: (v: number) => void
}): React.JSX.Element {
  const pct = ((p.value - p.min) / (p.max - p.min)) * 100
  return (
    <div className="params-row">
      <div className="params-slider-head">
        <label>{p.label}</label>
        <span className="params-value">{p.valueLabel}</span>
      </div>
      <input
        type="range"
        className="params-slider"
        min={p.min}
        max={p.max}
        step={1}
        value={p.value}
        style={{
          background: `linear-gradient(90deg, var(--accent) ${pct}%, color-mix(in srgb, var(--fg-3) 30%, transparent) ${pct}%)`
        }}
        onChange={(e) => p.onChange(parseInt(e.target.value, 10))}
      />
    </div>
  )
}

function LlmParamsPopover(p: { tab: TabState; onClose: () => void }): React.JSX.Element {
  const lp = p.tab.llmParams ?? {}
  // slider de esfuerzo: posición 2 = high (default del CLI)
  const [effortIdx, setEffortIdx] = useState(
    lp.effort ? EFFORTS.indexOf(lp.effort) : 2
  )
  const [effortTouched, setEffortTouched] = useState(Boolean(lp.effort))
  const [thinkIdx, setThinkIdx] = useState(() => {
    if (lp.thinkingBudget === undefined) return 1
    const i = THINK_STOPS.findIndex((s) => s.budget === lp.thinkingBudget)
    return i >= 0 ? i : 3
  })
  const [maxTurns, setMaxTurns] = useState(lp.maxTurns ? String(lp.maxTurns) : '')
  const [maxUsd, setMaxUsd] = useState(lp.maxBudgetUsd ? String(lp.maxBudgetUsd) : '')
  const [append, setAppend] = useState(lp.systemPromptAppend ?? '')
  const [dirs, setDirs] = useState<string[]>(lp.additionalDirs ?? [])
  const [autoCont, setAutoCont] = useState(Boolean(lp.autoContinue))
  const [compactIdx, setCompactIdx] = useState(() => {
    if (lp.autoCompactTokens === undefined) {
      // sin override: si viene del modo antiguo en %, se traduce al tramo más
      // cercano en tokens; si no, hereda el ajuste global
      if (!lp.autoCompactPct) return 0
      const approx = (200_000 * lp.autoCompactPct) / 100
      let best = 0
      for (let i = 2; i < COMPACT_STOPS.length; i++) {
        const cur = COMPACT_STOPS[i].tokens ?? 0
        const prev = COMPACT_STOPS[best]?.tokens ?? 0
        if (best < 2 || Math.abs(cur - approx) < Math.abs(prev - approx)) best = i
      }
      return best
    }
    const i = COMPACT_STOPS.findIndex((s) => s.tokens === lp.autoCompactTokens)
    return i >= 0 ? i : 1
  })
  const [saving, setSaving] = useState(false)

  const save = async (): Promise<void> => {
    const think = THINK_STOPS[thinkIdx]
    const params: LlmParams = {
      ...(effortTouched ? { effort: EFFORTS[effortIdx] } : {}),
      ...(think.budget !== undefined ? { thinkingBudget: think.budget } : {}),
      ...(parseInt(maxTurns, 10) > 0 ? { maxTurns: parseInt(maxTurns, 10) } : {}),
      ...(parseFloat(maxUsd) > 0 ? { maxBudgetUsd: parseFloat(maxUsd) } : {}),
      ...(append.trim() ? { systemPromptAppend: append.trim() } : {}),
      ...(dirs.length ? { additionalDirs: dirs } : {}),
      ...(autoCont ? { autoContinue: true } : {}),
      // undefined = heredar el ajuste global; 0 = apagado solo en esta pestaña
      ...(COMPACT_STOPS[compactIdx].tokens !== undefined
        ? { autoCompactTokens: COMPACT_STOPS[compactIdx].tokens }
        : {})
    }
    setSaving(true)
    p.tab.llmParams = params
    await window.deck.chatSetLlmParams(p.tab.id, params)
    setSaving(false)
    p.onClose()
  }

  return (
    <div className="params-pop cd-pop" onMouseDown={(e) => e.stopPropagation()}>
      <div className="params-title">
        🎛 Parámetros del LLM
        <button className="widget-btn" onClick={p.onClose} title="Cerrar">
          <IconX size={11} />
        </button>
      </div>
      <ParamSlider
        label="Esfuerzo de razonamiento"
        valueLabel={effortTouched ? EFFORTS[effortIdx] : 'default (high)'}
        min={0}
        max={EFFORTS.length - 1}
        value={effortIdx}
        onChange={(v) => {
          setEffortIdx(v)
          setEffortTouched(true)
        }}
      />
      <ParamSlider
        label="Presupuesto de razonamiento"
        valueLabel={THINK_STOPS[thinkIdx].label}
        min={0}
        max={THINK_STOPS.length - 1}
        value={thinkIdx}
        onChange={setThinkIdx}
      />
      <ParamSlider
        label="Auto-compact a los N tokens"
        valueLabel={COMPACT_STOPS[compactIdx].label}
        min={0}
        max={COMPACT_STOPS.length - 1}
        value={compactIdx}
        onChange={setCompactIdx}
      />
      <div className="params-row two">
        <div>
          <label className="cd-label">Máx. turnos</label>
          <input
            className="cd-input"
            type="number"
            min={1}
            placeholder="∞"
            value={maxTurns}
            onChange={(e) => setMaxTurns(e.target.value)}
            title="La consulta se detiene tras N turnos (vacío = sin límite)"
          />
        </div>
        <div>
          <label className="cd-label">Presupuesto US$</label>
          <input
            className="cd-input"
            type="number"
            min={0}
            step={0.5}
            placeholder="∞"
            value={maxUsd}
            onChange={(e) => setMaxUsd(e.target.value)}
            title="La consulta se detiene al superar este costo (vacío = sin límite)"
          />
        </div>
      </div>
      <div className="params-row">
        <label className="cd-label">Instrucciones extra (system prompt)</label>
        <textarea
          className="cd-textarea"
          rows={3}
          placeholder="Ej.: Responde siempre en español. Prefiere soluciones simples."
          value={append}
          onChange={(e) => setAppend(e.target.value)}
        />
      </div>
      <div className="params-row">
        <label className="cd-label">Carpetas adicionales con acceso</label>
        {dirs.map((d) => (
          <div key={d} className="params-dir">
            <span title={d}>📁 {d}</span>
            <button className="widget-btn" onClick={() => setDirs((ds) => ds.filter((x) => x !== d))}>
              <IconX size={10} />
            </button>
          </div>
        ))}
        <button
          className="cd-btn cd-btn--ghost"
          onClick={() => {
            void window.deck.pickFolder().then((f) => {
              if (f && !dirs.includes(f)) setDirs((ds) => [...ds, f])
            })
          }}
        >
          + Agregar carpeta
        </button>
      </div>
      <div className="params-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            className="cd-toggle"
            role="switch"
            aria-checked={autoCont}
            onClick={() => setAutoCont((v) => !v)}
          />
          <span style={{ fontSize: 11.5, fontWeight: 600 }}>
            Continuar solo al llegar al límite de turnos
          </span>
        </div>
        <span className="cd-help">
          re-envía «continúa» automáticamente (máx. 5 seguidas; no aplica al presupuesto US$)
        </span>
      </div>
      <div className="params-note">
        Los cambios aplican a esta pestaña. Claude Code no expone la temperatura de muestreo;
        guardar reinicia la sesión (la conversación continúa con resume).
      </div>
      <div className="params-actions">
        <button className="cd-btn cd-btn--ghost" onClick={p.onClose}>
          Cancelar
        </button>
        <button className="cd-btn cd-btn--primary" disabled={saving} onClick={() => void save()}>
          {saving ? 'Aplicando…' : 'Guardar y aplicar'}
        </button>
      </div>
    </div>
  )
}

/**
 * Tarjeta de pregunta de opción múltiple (tool AskUserQuestion): pinta cada
 * pregunta con sus opciones y devuelve {"pregunta": "respuesta"} — igual que
 * el selector interactivo de la consola de Claude Code.
 */
function QuestionCard(p: {
  questions: AskQuestion[]
  onAnswer: (answers: Record<string, string>) => void
  onDismiss: () => void
}): React.JSX.Element {
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [otherText, setOtherText] = useState<Record<string, string>>({})

  const toggle = (q: AskQuestion, label: string): void => {
    setSelected((s) => {
      const cur = s[q.question] ?? []
      if (q.multiSelect) {
        return {
          ...s,
          [q.question]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]
        }
      }
      return { ...s, [q.question]: [label] }
    })
  }

  const answered = (q: AskQuestion): boolean =>
    (selected[q.question]?.length ?? 0) > 0 || Boolean(otherText[q.question]?.trim())

  const allAnswered = p.questions.every(answered)

  const submit = (): void => {
    const answers: Record<string, string> = {}
    for (const q of p.questions) {
      const opts = selected[q.question] ?? []
      const other = otherText[q.question]?.trim()
      const parts = [...opts.filter((o) => o !== '__other__'), ...(other ? [other] : [])]
      answers[q.question] = parts.join(', ')
    }
    p.onAnswer(answers)
  }

  return (
    <div className="question-card">
      <div className="perm-title">❓ Claude necesita tu decisión</div>
      {p.questions.map((q) => (
        <div key={q.question} className="question-block">
          <div className="question-head">
            <span className="chip project">{q.header}</span>
            <span className="question-text">{q.question}</span>
            {q.multiSelect && <span className="hint" style={{ margin: 0 }}>(varias opciones)</span>}
          </div>
          <div className="question-options">
            {q.options.map((o) => {
              const sel = (selected[q.question] ?? []).includes(o.label)
              return (
                <button
                  key={o.label}
                  className={`question-option ${sel ? 'sel' : ''}`}
                  onClick={() => toggle(q, o.label)}
                  title={o.description}
                >
                  <b>{o.label}</b>
                  <span>{o.description}</span>
                </button>
              )
            })}
            <input
              type="text"
              className="question-other"
              placeholder="Otra respuesta…"
              value={otherText[q.question] ?? ''}
              onChange={(e) => setOtherText((t) => ({ ...t, [q.question]: e.target.value }))}
            />
          </div>
        </div>
      ))}
      <div className="perm-actions">
        <button className="iconbtn primary" disabled={!allAnswered} onClick={submit}>
          Responder
        </button>
        <button className="iconbtn" onClick={p.onDismiss}>
          Cerrar sin responder
        </button>
      </div>
    </div>
  )
}

/**
 * Título del subagente: tipo + descripción de su tarea, sacados del input del
 * tool Agent/Task. Con regex de respaldo porque el input puede venir truncado
 * y no ser JSON parseable completo.
 */
function subagentTaskLabel(messages: ChatMessage[], toolUseId: string): string {
  for (const m of messages) {
    const tu = m.toolUses.find((t) => t.id === toolUseId)
    if (tu) return describeAgentToolUse(tu)
  }
  return 'tarea'
}

/** Etiqueta de un tool use de agente (sin recorrer el historial) */
function describeAgentToolUse(tu: ChatMessage['toolUses'][number]): string {
  {
    let description = ''
    let type = ''
    try {
      const parsed = JSON.parse(tu.input)
      description = String(parsed.description ?? parsed.prompt ?? '')
      type = String(parsed.subagent_type ?? parsed.name ?? '')
    } catch {
      description =
        tu.input.match(/"description"\s*:\s*"([^"]+)"/)?.[1] ??
        tu.input.match(/"prompt"\s*:\s*"([^"]{1,90})/)?.[1] ??
        ''
      type = tu.input.match(/"subagent_type"\s*:\s*"([^"]+)"/)?.[1] ?? ''
    }
    const label = [type, description].filter(Boolean).join(': ')
    return (label || tu.name).slice(0, 90)
  }
}

const MAX_IMAGES = 10
/** Tope del historial EN MEMORIA de una pestaña. Sin esto, una sesión larga
 *  acumula mensajes con tool inputs/results e imágenes base64 hasta que la
 *  única cura es reiniciar la app. Lo anterior sigue en el transcript. */
const MAX_MESSAGES = 500
function capMessages(ms: ChatMessage[]): ChatMessage[] {
  return ms.length > MAX_MESSAGES ? ms.slice(-MAX_MESSAGES) : ms
}
/** Máximo de subagentes cuyo chat se conserva en memoria */
const MAX_SUBAGENTS = 20
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
/** Mensajes renderizados inicialmente; los anteriores se cargan bajo demanda */
const WINDOW_STEP = 60
/** Distancia al fondo (px) a partir de la cual se ofrece «Ir al final» */
const FAR_FROM_BOTTOM = 600

/**
 * Divide el texto en streaming en párrafos ESTABLES (completos, se parsean a
 * markdown una sola vez gracias al memo) + una cola pendiente que se pinta en
 * plano. Respeta los bloques de código: nunca corta dentro de un fence ```.
 */
function splitStableChunks(text: string): { stable: string[]; tail: string } {
  const stable: string[] = []
  let start = 0
  let searchFrom = 0
  let fencesBefore = 0
  while (true) {
    const idx = text.indexOf('\n\n', searchFrom)
    if (idx < 0) break
    const segment = text.slice(start, idx)
    const fences = (segment.match(/```/g) ?? []).length
    if ((fencesBefore + fences) % 2 === 0) {
      stable.push(segment)
      fencesBefore = 0
      start = idx + 2
    }
    searchFrom = idx + 2
  }
  return { stable, tail: text.slice(start) }
}

/** Streaming incremental: párrafos completos en markdown memoizado + cola plana */
const StreamingBubble = memo(function StreamingBubble(p: { text: string }): React.JSX.Element {
  const { stable, tail } = splitStableChunks(p.text)
  return (
    <div className="bubble assistant">
      {stable.map((chunk, i) => (
        <Markdown key={i} text={chunk} />
      ))}
      {tail && <pre className="stream-plain">{tail}</pre>}
      <span className="cursor">▍</span>
    </div>
  )
})

/**
 * Burbuja memoizada: solo se re-renderiza si SU mensaje cambió (los updates
 * de tool results clonan únicamente el mensaje afectado). Clave para los FPS
 * en conversaciones largas.
 */
const MessageBubble = memo(function MessageBubble(p: {
  message: ChatMessage
  subagentCounts: Record<string, number>
  /**
   * Duración final por agente, SOLO de los ya terminados. Los que siguen
   * corriendo se quedan fuera a propósito: una duración viva cambiaría cada
   * segundo y arrastraría a esta burbuja —memoizada justo para evitar eso— a
   * un repintado por segundo. El cronómetro en vivo vive en el widget.
   */
  agentTimes: Record<string, string>
  onOpenSubagent: (id: string) => void
  onOpenImage: (src: string) => void
  onOpenPath: (path: string) => void
  cwd: string
  actions: BubbleActions
}): React.JSX.Element {
  const m = p.message
  const { subagentCounts, agentTimes, onOpenSubagent } = p
  const renderAgent = useCallback(
    (tu: RichToolUse) => (
      <div className={`tooluse agent ${tu.isError ? 'error' : ''}`}>
        <div className="tooluse-agent-head">
          <IconBot size={13} /> {describeAgentToolUse(tu)}
          {tu.result === undefined && !agentTimes[tu.id] ? ' · ejecutando…' : tu.isError ? ' · error' : ''}
          {agentTimes[tu.id] && (
            <span className="agent-duration" title="Tiempo total de ejecución del agente">
              ⏱ {agentTimes[tu.id]}
            </span>
          )}
          <button className="subagent-link" onClick={() => onOpenSubagent(tu.id)}>
            <IconEye size={12} /> ver subagente
            {subagentCounts[tu.id] ? ` (${subagentCounts[tu.id]})` : ''}
          </button>
        </div>
      </div>
    ),
    [subagentCounts, agentTimes, onOpenSubagent]
  )
  // Los avisos de la app (auto-compact, continuación) llegan como mensajes de
  // usuario; se pintan como línea propia para no confundirlos con lo que escribiste.
  const notice = m.role === 'user' ? parseSystemNotice(m.text) : null
  if (notice) return <SystemNotice text={notice.text} tone={notice.tone} />
  // La etiqueta se calcula en el render de la burbuja, que está memoizada: no
  // se recalcula mientras el mensaje no cambie. El día se resuelve contra la
  // hora actual, así que un mensaje de hoy pasa a mostrar «24 ago, …» cuando
  // la burbuja se vuelva a renderizar tras la medianoche; no se fuerza un
  // repintado por eso.
  const hora = formatMessageTime(m.timestamp)
  return (
    <div className={`bubble ${m.role}`} data-mid={m.id}>
      <MessageActions message={m} actions={p.actions} />
      {hora && (
        <time className="bubble-time" dateTime={m.timestamp} title={formatFullTime(m.timestamp)}>
          {hora}
        </time>
      )}
      {m.images && m.images.length > 0 && (
        <div className="bubble-images">
          {m.images.map((src, i) => (
            <img key={i} src={src} alt="adjunto" onClick={() => p.onOpenImage(src)} />
          ))}
        </div>
      )}
      {m.role === 'assistant' && m.thinking && <ThinkingBlock text={m.thinking} />}
      {m.role === 'user' ? (
        m.text ? <pre className="user-text">{m.text}</pre> : null
      ) : (
        m.text && <Markdown text={m.text} />
      )}
      {m.toolUses.length > 0 && (
        <ToolActivity
          toolUses={m.toolUses}
          cwd={p.cwd}
          onOpenPath={p.onOpenPath}
          renderAgent={renderAgent}
        />
      )}
    </div>
  )
},
// Solo re-renderizar si cambió SU mensaje, el conteo de SUS subagentes o la
// duración de SUS agentes — lo de otras burbujas no la toca.
(prev, next) => {
  if (prev.message !== next.message || prev.actions !== next.actions) return false
  if (prev.cwd !== next.cwd || prev.onOpenPath !== next.onOpenPath) return false
  for (const tu of next.message.toolUses) {
    if (prev.subagentCounts[tu.id] !== next.subagentCounts[tu.id]) return false
    if (prev.agentTimes[tu.id] !== next.agentTimes[tu.id]) return false
  }
  return true
})

const TurnEnd = memo(function TurnEnd(p: {
  turn: ChatMessage[]
  meta?: { durationMs?: number; costUsd?: number; models?: string[] }
  cwd: string
  onOpenPath: (path: string) => void
}): React.JSX.Element | null {
  const { changes, tests } = useMemo(() => computeTurnChanges(p.turn), [p.turn])
  const meta = p.meta ?? {}
  const text = useMemo(
    () => p.turn.map((m) => m.text.trim()).filter(Boolean).join('\n\n'),
    [p.turn]
  )
  const copy = text ? (
    <div className="turn-copy">
      <CopyButton text={text} label="Copiar respuesta" title="Copiar todo el texto de la respuesta" />
    </div>
  ) : null
  if (changes.length > 0 || tests) {
    return (
      <>
        {copy}
        <TurnSummary
          changes={changes}
          tests={tests}
          durationMs={meta.durationMs}
          costUsd={meta.costUsd}
          models={meta.models}
          cwd={p.cwd}
          onOpenPath={p.onOpenPath}
        />
      </>
    )
  }
  if (meta.durationMs === undefined && meta.costUsd === undefined) return copy
  return (
    <>
      {copy}
      <TurnSeparator durationMs={meta.durationMs} costUsd={meta.costUsd} models={meta.models} />
    </>
  )
})

/**
 * Respaldo si el SDK aún no reporta los comandos de la sesión (la lista real
 * de supportedCommands() lo reemplaza en cuanto llega). Solo comandos que
 * funcionan como texto vía SDK — los de diálogo de la TUI (/theme, /ide,
 * /login, /terminal-setup…) se omiten porque aquí no harían nada útil.
 */
const FALLBACK_COMMANDS: SlashCommandInfo[] = [
  { name: '/clear', description: 'Limpiar el historial de la conversación' },
  { name: '/btw', description: 'Pregunta al margen: se responde aparte sin afectar el hilo principal' },
  { name: '/compact', description: 'Resumir mensajes anteriores para liberar contexto' },
  { name: '/context', description: 'Ver el uso de contexto con sugerencias' },
  { name: '/cost', description: 'Estadísticas de uso de tokens' },
  { name: '/usage', description: 'Desglose del uso del plan' },
  { name: '/model', description: 'Ver o cambiar el modelo' },
  { name: '/effort', description: 'Nivel de razonamiento (low/medium/high/xhigh/max)' },
  { name: '/plan', description: 'Entrar en modo plan para cambios grandes' },
  { name: '/goal', description: 'Definir condición de finalización y trabajar hasta cumplirla' },
  { name: '/init', description: 'Inicializar el proyecto con CLAUDE.md' },
  { name: '/memory', description: 'Editar y gestionar archivos de memoria' },
  { name: '/permissions', description: 'Ver o actualizar reglas de permisos' },
  { name: '/mcp', description: 'Gestionar servidores MCP' },
  { name: '/add-dir', description: 'Dar acceso a directorios adicionales' },
  { name: '/cd', description: 'Cambiar el directorio de trabajo de la sesión' },
  { name: '/resume', description: 'Volver a una conversación anterior' },
  { name: '/rewind', description: 'Retroceder a un checkpoint' },
  { name: '/branch', description: 'Crear una rama de la conversación' },
  { name: '/fork', description: 'Copiar la sesión en background y seguir' },
  { name: '/export', description: 'Exportar la conversación como texto' },
  { name: '/copy', description: 'Copiar la última respuesta al portapapeles' },
  { name: '/diff', description: 'Ver los cambios sin commit' },
  { name: '/code-review', description: 'Revisar el diff o un PR en busca de bugs' },
  { name: '/security-review', description: 'Buscar vulnerabilidades en los cambios' },
  { name: '/simplify', description: 'Revisar los cambios por limpieza y eficiencia' },
  { name: '/verify', description: 'Verificar que los cambios funcionan ejecutándolos' },
  { name: '/tasks', description: 'Trabajo en background y estado de subagentes' },
  { name: '/status', description: 'Estado de la cuenta y del sistema' },
  { name: '/doctor', description: 'Diagnosticar la instalación y configuración' },
  { name: '/debug', description: 'Activar logging de debug' },
  { name: '/help', description: 'Ayuda de Claude Code' }
]

/**
 * Vista de chat estilo cliente LLM sobre una sesión del Agent SDK.
 * STOP y Ctrl+C/Esc interrumpen; /clear limpia; '/' autocompleta comandos;
 * las imágenes se adjuntan pegando, arrastrando o con el botón 📎.
 */
export function ChatView(p: Props): React.JSX.Element {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [streamText, setStreamText] = useState<{ id: string; text: string } | null>(null)
  const [permissions, setPermissions] = useState<PermissionRequestEvent[]>([])
  const [busy, setBusy] = useState(false)
  /**
   * Quién manda en esta conversación. Con un solo cliente siempre es este PC;
   * en cuanto hay un móvil emparejado, el mando es de uno a la vez.
   */
  const [owner, setOwner] = useState<OwnerState | null>(null)
  const ajeno = owner !== null && owner.clientId !== 'local' && owner.connected
  // Los callbacks estables lo leen del ref para no recrearse en cada relevo.
  const ajenoRef = useRef(false)
  ajenoRef.current = ajeno
  // Cola de mensajes escritos mientras Claude responde. Vive solo en memoria:
  // no se persiste a propósito, porque reabrir la app y ver salir solos unos
  // mensajes escritos ayer, sin nadie mirando, es peor que perderlos.
  const [queue, setQueue] = useState<QueuedMessage[]>([])
  // Detener el turno también detiene la cola: si «Detener» disparase el
  // siguiente encolado, el botón no serviría para parar nada.
  const [queuePaused, setQueuePaused] = useState(false)
  const [cost, setCost] = useState(0)
  const [error, setError] = useState('')
  const [input, setInput] = useState('')
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [commands, setCommands] = useState<SlashCommandInfo[]>([])
  const [slashSel, setSlashSel] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [todos, setTodos] = useState<TodoItem[]>([])
  /** instante en que empezó la compactación (null = no hay ninguna en curso) */
  const [compacting, setCompacting] = useState<number | null>(null)
  const [turnMeta, setTurnMeta] = useState<
    Record<string, { durationMs?: number; costUsd?: number; models?: string[] }>
  >({})
  const [subagents, setSubagents] = useState<Record<string, ChatMessage[]>>({})
  /** id de agente → instante en que llegó su aviso de finalización (ms) */
  const [doneAgents, setDoneAgents] = useState<Record<string, number>>({})
  const [agentActivity, setAgentActivity] = useState<Record<string, number>>({})
  const [, setTick] = useState(0)
  const [subagentView, setSubagentView] = useState<string | null>(null)
  const [imageView, setImageView] = useState<string | null>(null)
  const [questions, setQuestions] = useState<QuestionRequestEvent[]>([])
  const [models, setModels] = useState<ModelOption[]>([])
  const [modelSel, setModelSel] = useState(p.tab.model ?? '')
  const [fallbackSel, setFallbackSel] = useState(p.tab.fallbackModel ?? '')
  /** menú «Reintentar con…» abierto sobre una respuesta */
  const [retryMenu, setRetryMenu] = useState<{ messageId: string; anchor: DOMRect } | null>(null)
  const [rewindTarget, setRewindTarget] = useState<{ id: string; preview: string } | null>(null)
  /** ajuste global, se relee al abrir la pestaña (no hay push en vivo si cambia desde Ajustes) */
  const [showRetryAction, setShowRetryAction] = useState(true)
  /** aviso breve que no es un error (p. ej. «se reenvía solo el texto») */
  const [toast, setToast] = useState('')
  const [indexOpen, setIndexOpen] = useState(false)
  const [activePrompt, setActivePrompt] = useState<string | null>(null)
  /** mención `@archivo` en curso en el composer */
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [mentionSel, setMentionSel] = useState(0)
  /** posición del «@» cuyo menú se cerró con Esc (un «@» nuevo lo reabre) */
  const [mentionDismissed, setMentionDismissed] = useState<number | null>(null)

  // El modelo puede cambiar por otra vía (resurrección de la pestaña, otro
  // panel): sin resincronizar, el desplegable enseñaría el anterior.
  useEffect(() => {
    setModelSel(p.tab.model ?? '')
    setFallbackSel(p.tab.fallbackModel ?? '')
  }, [p.tab.model, p.tab.fallbackModel])
  useEffect(() => {
    void window.deck.getGlobalSettings().then((s) => setShowRetryAction(s.showRetryAction !== false))
  }, [])
  const [autoModel, setAutoModel] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIdx, setSearchIdx] = useState(0)
  const [windowSize, setWindowSize] = useState(WINDOW_STEP)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // Autocrecimiento real del composer: la altura sigue al contenido (también
  // cuando el texto se envuelve sin saltos), hasta 5 líneas; de ahí en
  // adelante scroll interno y el botón ⤢ abre el editor grande en modal.
  const [bigEditor, setBigEditor] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  useEffect(() => {
    const el = inputRef.current
    // En una pestaña oculta scrollHeight es 0 y el alto quedaba fijado en 0px:
    // al volver a ella el composer aparecía aplastado y el placeholder cortado,
    // porque `input` no cambia y el efecto no se volvía a ejecutar. Por eso se
    // depende también de `visible` y se aplica un mínimo de una línea.
    if (!el || !p.visible) return
    el.style.height = 'auto'
    const line = 19.6 // 13.5px · 1.45
    const max = 5 * line + 8 // 5 líneas + padding
    const min = line + 8
    el.style.height = `${Math.max(min, Math.min(max, el.scrollHeight))}px`
    const over = el.scrollHeight > max
    el.style.overflowY = over ? 'auto' : 'hidden'
    setOverflowing(over)
  }, [input, p.visible])
  const stickToBottom = useRef(true)
  /** última rueda hacia arriba: suspende el re-enganche por cercanía */
  const lastWheelUp = useRef(0)
  /**
   * Espejo en estado de `stickToBottom` solo para pintar la píldora de «nuevos
   * mensajes». El ref sigue siendo la fuente de verdad del autoscroll; esto se
   * actualiza únicamente cuando el valor cambia, no en cada evento de scroll.
   */
  const [unpinned, setUnpinned] = useState(false)
  const unpinnedRef = useRef(false)
  /** último mensaje que había al desanclar: lo posterior cuenta como nuevo */
  const unreadFrom = useRef<string | null>(null)
  const [farFromBottom, setFarFromBottom] = useState(false)
  const farRef = useRef(false)
  const messagesRef = useRef<ChatMessage[]>([])
  messagesRef.current = messages
  /** Único punto que ancla/desancla el autoscroll (ref + espejo para la píldora) */
  const pin = useCallback((v: boolean) => {
    stickToBottom.current = v
    if (unpinnedRef.current === !v) return
    unpinnedRef.current = !v
    if (!v) {
      const ms = messagesRef.current
      unreadFrom.current = ms[ms.length - 1]?.id ?? null
    }
    setUnpinned(!v)
  }, [])
  const tabId = p.tab.id

  /**
   * `p.visible` leído desde callbacks que no se recrean. Los handlers del
   * stream se suscriben una sola vez por pestaña; sin este ref tendrían que
   * depender de `visible` y resuscribirse en cada cambio de pestaña.
   */
  const visibleRef = useRef(p.visible)
  visibleRef.current = p.visible
  /**
   * Deltas llegados con la pestaña oculta. `display:none` ahorra pintado pero
   * no ahorra nada de React: sin este buffer, cada pestaña de fondo que está
   * respondiendo re-renderiza su árbol entero diez veces por segundo, con su
   * markdown y su resaltado de código, sin mostrar un píxel.
   */
  const hiddenDelta = useRef<StreamChunk | null>(null)

  // Enfocar el input al activar la pestaña
  useEffect(() => {
    if (p.visible) inputRef.current?.focus()
  }, [p.visible])

  const loadHistory = useCallback(async (): Promise<void> => {
    setHistoryLoaded(false)
    const h = await window.deck.chatHistory(tabId)
    setMessages(h)
    setHistoryLoaded(true)
    const guardados = await window.deck.chatSubagentHistory(tabId)
    if (guardados.length === 0) return
    setSubagents((s) => {
      // El tope de agentes descarta por el principio: los que solo están en
      // memoria son los más recientes y van detrás.
      const todos: Record<string, ChatMessage[]> = {}
      for (const g of guardados) todos[g.parentId] = fusionarSubagente(s[g.parentId] ?? [], g.messages)
      for (const [id, ms] of Object.entries(s)) todos[id] ??= ms
      return Object.fromEntries(Object.entries(todos).slice(-MAX_SUBAGENTS))
    })
    // La hora es la del último mensaje, no la de ahora: así un agente antiguo no
    // reaparece «en ejecución» y conserva su duración.
    const ultima = (g: (typeof guardados)[number]): number =>
      Date.parse(g.messages.at(-1)?.timestamp ?? '') || 0
    setAgentActivity((a) => {
      const next = { ...a }
      for (const g of guardados) next[g.parentId] = Math.max(next[g.parentId] ?? 0, ultima(g))
      return next
    })
    setDoneAgents((d) => {
      const next = { ...d }
      for (const g of guardados) {
        if (g.terminado && ultima(g)) next[g.parentId] ??= ultima(g)
      }
      return next
    })
  }, [tabId])

  useEffect(() => {
    void loadHistory()
    void window.deck.chatCommands(tabId).then(setCommands)
    void window.deck.chatModels(tabId).then(setModels)
    void window.deck
      .chatOwners()
      .then((os) => setOwner(os.find((o) => o.tabId === tabId) ?? null))
  }, [tabId, loadHistory])

  // Suscripciones al stream de la sesión. Un ÚNICO listener IPC por canal
  // (chatBus) reparte a la pestaña destinataria: con N pestañas abiertas el
  // coste ya no se multiplica por N.
  useEffect(() => {
    return subscribeChat(tabId, {
      streamStart: (({ tabId: id, messageId }) => {
        if (id === tabId) setStreamText({ id: messageId, text: '' })
      }),
      delta: (({ tabId: id, messageId, text }) => {
        if (id !== tabId) return
        if (!visibleRef.current) {
          hiddenDelta.current = appendDelta(hiddenDelta.current, messageId, text)
          return
        }
        setStreamText((s) => appendDelta(s, messageId, text))
      }),
      owner: (({ tabId: id, owner: o }) => {
        if (id === tabId) setOwner(o)
      }),
      message: (({ tabId: id, message, echo }) => {
        if (id !== tabId) return
        // El eco de un mensaje del usuario no cierra nada: si Claude está
        // escribiendo, borrar el buffer aquí perdería lo ya recibido.
        if (!echo) {
          // el mensaje final llega completo: lo pendiente en el buffer ya sobra
          hiddenDelta.current = null
          setStreamText(null)
        }
        setMessages((ms) =>
          ms.some((m) => m.id === message.id) ? ms : capMessages([...ms, message])
        )
      }),
      toolResult: (({ tabId: id, toolUseId, result, isError }) => {
        if (id !== tabId) return
        // clonar SOLO el mensaje afectado: el resto conserva identidad y las
        // burbujas memoizadas no se re-renderizan
        setMessages((ms) => {
          // búsqueda inversa: el tool use pertenece casi siempre al último mensaje
          let idx = -1
          for (let i = ms.length - 1; i >= 0; i--) {
            if (ms[i].toolUses.some((tu) => tu.id === toolUseId)) {
              idx = i
              break
            }
          }
          if (idx < 0) return ms
          const next = [...ms]
          next[idx] = {
            ...ms[idx],
            toolUses: ms[idx].toolUses.map((tu) =>
              tu.id === toolUseId ? { ...tu, result, isError } : tu
            )
          }
          return next
        })
      }),
      result: ((meta) => {
        if (meta.tabId !== tabId) return
        setBusy(false)
        setStreamText(null)
        setCost(meta.costUsd)
        if (meta.isError && meta.errorText) setError(meta.errorText)
        // Duración, coste y modelos solo existen en vivo (el transcript no los
        // guarda): se cuelgan del prompt que abrió el turno.
        const ms = messagesRef.current
        for (let i = ms.length - 1; i >= 0; i--) {
          if (ms[i].role === 'user' && !parseSystemNotice(ms[i].text)) {
            const promptId = ms[i].id
            setTurnMeta((t) => ({
              ...t,
              [promptId]: { durationMs: meta.durationMs, costUsd: meta.turnCostUsd, models: meta.models }
            }))
            break
          }
        }
      }),
      error: (({ tabId: id, message }) => {
        if (id !== tabId) return
        setBusy(false)
        setError(message)
      }),
      permissionRequest: ((req) => {
        if (req.tabId === tabId) setPermissions((ps) => [...ps, req])
      }),
      permissionCancel: (({ tabId: id, requestId }) => {
        if (id === tabId) setPermissions((ps) => ps.filter((x) => x.requestId !== requestId))
      }),
      commands: (({ tabId: id, commands }) => {
        if (id === tabId) setCommands(commands)
      }),
      models: (({ tabId: id, models }) => {
        if (id === tabId) setModels(models)
      }),
      initModel: (({ tabId: id, model }) => {
        if (id === tabId) setAutoModel(model)
      }),
      question: ((req) => {
        if (req.tabId === tabId) setQuestions((qs) => [...qs, req])
      }),
      questionCancel: (({ tabId: id, requestId }) => {
        if (id === tabId) setQuestions((qs) => qs.filter((x) => x.requestId !== requestId))
      }),
      todos: (({ tabId: id, todos }) => {
        if (id === tabId) setTodos(todos)
      }),
      // La salud es la fuente de verdad del indicador: cubre el /compact
      // manual, el automático, el timeout de seguridad y los errores.
      health: ((h) => {
        if (h.tabId !== tabId) return
        setCompacting((prev) => (h.compacting ? (prev ?? Date.now()) : null))
      }),
      autoCompact: (({ tabId: id, phase, pct, tokens, count, max }) => {
        if (id !== tabId) return
        // 'capped' no reanuda nada: es justo el aviso de que la app dejó de
        // encadenar compactaciones automáticas y espera a que escribas.
        if (phase !== 'capped') setBusy(true)
        const kTok = tokens ? `${Math.round(tokens / 1000)}k tokens` : `${pct}%`
        setMessages((ms) => [
          ...ms,
          {
            id: `auto-compact-${phase}-${Date.now()}`,
            role: 'user',
            text:
              phase === 'start'
                ? `⟳ Auto-compact (${count}/${max}): el contexto llegó a ${kTok} — compactando la conversación…`
                : phase === 'done'
                  ? '⟳ Compact terminado: retomando el proceso si había uno en curso.'
                  : `⚠ Auto-compact detenido: ya se hicieron ${max} compactaciones seguidas sin que escribieras y el contexto sigue en ${kTok}. Escribe algo para reanudarlo, o usa /clear para empezar limpio.`,
            toolUses: [],
            timestamp: new Date().toISOString()
          }
        ])
      }),
      autoContinue: (({ tabId: id, count }) => {
        if (id !== tabId) return
        setBusy(true)
        setMessages((ms) => [
          ...ms,
          {
            id: `auto-cont-${Date.now()}`,
            role: 'user',
            text: `⟳ Continuación automática (${count}/5): retomando donde quedó.`,
            toolUses: [],
            timestamp: new Date().toISOString()
          }
        ])
      }),
      subagentBatch: (({ tabId: id, batches }) => {
        if (id !== tabId) return
        // lote de 150ms: UNA actualización por ráfaga, con cap por agente
        setSubagents((s) => {
          const next = { ...s }
          for (const b of batches) {
            next[b.parentId] = fusionarSubagente(next[b.parentId] ?? [], b.messages)
          }
          // conservar solo los últimos N agentes: sus transcripts son pesados
          const keys = Object.keys(next)
          if (keys.length > MAX_SUBAGENTS) {
            for (const k of keys.slice(0, keys.length - MAX_SUBAGENTS)) delete next[k]
          }
          return next
        })
        setAgentActivity((a) => {
          const next = { ...a }
          const now = Date.now()
          for (const b of batches) next[b.parentId] = now
          return next
        })
      }),
      agentDone: (({ tabId: id, toolUseId }) => {
        if (id !== tabId) return
        // el primer aviso manda: si llegara repetido, la duración no debe saltar
        setDoneAgents((d) => (d[toolUseId] ? d : { ...d, [toolUseId]: Date.now() }))
      }),
      switched: (({ tabId: id }) => {
        if (id !== tabId) return
        // Sesión restaurada desde el historial: estado limpio + repintar
        setStreamText(null)
        setPermissions([])
        setQuestions([])
        setBusy(false)
        setCost(0)
        setError('')
        setTodos([])
        setTurnMeta({})
        setSubagents({})
        setDoneAgents({})
        setAgentActivity({})
        // La cola pertenece a la conversación que se abandona: restaurar otra
        // sesión no debe disparar mensajes escritos para la anterior.
        setQueue([])
        setQueuePaused(false)
        setWindowSize(WINDOW_STEP)
        hiddenDelta.current = null
        void loadHistory()
      })
    })
  }, [tabId, loadHistory])

  // Volcado del buffer de la pestaña oculta: un solo render con todo lo que
  // llegó mientras no se veía, en vez de uno por cada 100 ms de stream.
  useEffect(() => {
    if (!p.visible) return
    const buf = hiddenDelta.current
    if (!buf) return
    hiddenDelta.current = null
    setStreamText((s) => appendDelta(s, buf.id, buf.text))
  }, [p.visible])

  /**
   * Único punto que reancla la lista al fondo. Antes escribían `scrollTop` tres
   * fuentes por su cuenta —un efecto, el ResizeObserver y un intervalo de
   * 150 ms— y cada una leía `scrollHeight` justo después de tocar el DOM, lo
   * que fuerza un recálculo de layout síncrono del documento entero (las cinco
   * pestañas siguen montadas). Coalescer en un solo rAF deja como mucho una
   * escritura por frame.
   */
  const scrollPending = useRef(0)
  const scrollToBottom = useCallback(() => {
    if (scrollPending.current || !visibleRef.current) return
    scrollPending.current = requestAnimationFrame(() => {
      scrollPending.current = 0
      const el = listRef.current
      if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
    })
  }, [])
  useEffect(
    () => () => {
      if (scrollPending.current) cancelAnimationFrame(scrollPending.current)
    },
    []
  )

  // Autoscroll anclado al fondo. `p.visible` entra en las dependencias porque
  // al volver a una pestaña que siguió respondiendo hay que reengancharse.
  useEffect(() => {
    scrollToBottom()
  }, [messages, streamText, permissions, questions, p.visible, scrollToBottom])

  // Seguir lo último también cuando el contenido crece SIN re-render de React
  // (streaming markdown, código resaltado, imágenes, tarjetas que se abren):
  // un ResizeObserver sobre la columna re-ancla al fondo mientras estés abajo.
  const columnRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const col = columnRef.current
    if (!col || !p.visible) return
    const obs = new ResizeObserver(() => scrollToBottom())
    obs.observe(col)
    return () => obs.disconnect()
  }, [p.visible, scrollToBottom])

  // Red de seguridad para el contenido que crece SIN render de React y SIN
  // cambiar el tamaño de la columna (imágenes que decodifican, resaltado
  // tardío). Era cada 150 ms y escribía directo; ahora pasa por el coalescer,
  // así que como mucho cuesta un reflow cada 400 ms y solo con la pestaña
  // visible y la sesión trabajando.
  useEffect(() => {
    if (!busy || !p.visible) return
    const t = setInterval(scrollToBottom, 400)
    return () => clearInterval(t)
  }, [busy, p.visible, scrollToBottom])

  const interrupt = useCallback(() => {
    void window.deck.chatInterrupt(tabId)
    setBusy(false)
    setStreamText(null)
    // Detener para de verdad: la cola queda en pausa, no se envía sola. Los
    // mensajes siguen ahí para reanudarlos o borrarlos.
    setQueuePaused(true)
  }, [tabId])

  // Ctrl+C (sin selección) y Esc detienen; Ctrl+F busca en la conversación
  useEffect(() => {
    if (!p.visible) return
    const onKey = (e: KeyboardEvent): void => {
      const noSelection = !window.getSelection()?.toString()
      if (e.ctrlKey && !e.shiftKey && e.code === 'KeyC' && noSelection && busy) {
        e.preventDefault()
        interrupt()
      } else if (e.ctrlKey && !e.shiftKey && e.code === 'KeyF') {
        e.preventDefault()
        setSearchOpen(true)
        setTimeout(() => searchInputRef.current?.focus(), 30)
      } else if (e.code === 'Escape') {
        if (imageView) setImageView(null)
        else if (subagentView) setSubagentView(null)
        else if (searchOpen) setSearchOpen(false)
        else if (busy && permissions.length === 0) interrupt()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [p.visible, busy, permissions.length, interrupt, imageView, subagentView, searchOpen])

  // ---------- búsqueda dentro de la conversación ----------

  const searchMatches = useMemo(
    () =>
      searchQuery.trim().length >= 2
        ? messages.filter((m) => m.text.toLowerCase().includes(searchQuery.trim().toLowerCase()))
        : [],
    [messages, searchQuery]
  )

  /** Salto con destello a un mensaje; amplía la ventana renderizada si hace falta */
  const jumpToMessage = useCallback(
    (id: string) => {
      const ms = messagesRef.current
      const msgIdx = ms.findIndex((m) => m.id === id)
      if (msgIdx < 0) return
      const needed = ms.length - msgIdx
      setWindowSize((w) => (needed > w ? needed + 10 : w))
      setTimeout(() => {
        const target = listRef.current?.querySelector(`[data-mid="${CSS.escape(id)}"]`)
        if (target) {
          pin(false)
          target.scrollIntoView({ block: 'center', behavior: 'smooth' })
          target.classList.remove('search-flash')
          void (target as HTMLElement).offsetWidth // reinicia la animación
          target.classList.add('search-flash')
        }
      }, 50)
    },
    [pin]
  )

  const jumpToMatch = useCallback(
    (idx: number) => {
      if (searchMatches.length === 0) return
      const wrapped = ((idx % searchMatches.length) + searchMatches.length) % searchMatches.length
      setSearchIdx(wrapped)
      jumpToMessage(searchMatches[wrapped].id)
    },
    [searchMatches, jumpToMessage]
  )

  // ---------- imágenes ----------

  /**
   * Archivo del proyecto mandado al chat desde el widget de Archivos.
   *
   * Las imágenes se adjuntan, porque el modelo las ve nativamente. Del resto
   * se inserta solo la RUTA relativa: insertar el contenido lo dejaría en el
   * contexto y se pagaría en cada turno posterior de la sesión, mientras que
   * con la ruta Claude lee el archivo únicamente si le hace falta.
   */
  const addProjectFile = useCallback(
    async (path: string): Promise<void> => {
      if (isImagePath(path)) {
        const att = await window.deck.attachFile(path)
        if (!att) {
          setError(`No se pudo adjuntar "${path}" (¿supera los 5 MB?)`)
          return
        }
        setAttachments((a) =>
          a.length >= MAX_IMAGES
            ? a
            : [...a, { ...att, dataUrl: `data:${att.mediaType};base64,${att.dataBase64}` }]
        )
      } else {
        const rel = relativeToCwd(path, p.tab.cwd)
        setInput((v) => (v && !v.endsWith(' ') ? `${v} ${rel} ` : `${v}${rel} `))
      }
      inputRef.current?.focus()
    },
    [p.tab.cwd]
  )

  const addFiles = useCallback((files: Iterable<File>) => {
    for (const file of files) {
      if (!IMAGE_TYPES.includes(file.type)) continue
      if (file.size > MAX_IMAGE_BYTES) {
        setError(`"${file.name}" supera el límite de 5 MB por imagen`)
        continue
      }
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = String(reader.result)
        const dataBase64 = dataUrl.split(',')[1] ?? ''
        setAttachments((a) =>
          a.length >= MAX_IMAGES
            ? a
            : [
                ...a,
                {
                  name: file.name || 'imagen',
                  mediaType: file.type as Attachment['mediaType'],
                  dataBase64,
                  dataUrl
                }
              ]
        )
      }
      reader.readAsDataURL(file)
    }
  }, [])

  const onPaste = (e: React.ClipboardEvent): void => {
    const files = [...e.clipboardData.items]
      .filter((i) => i.kind === 'file' && IMAGE_TYPES.includes(i.type))
      .map((i) => i.getAsFile())
      .filter((f): f is File => f !== null)
    if (files.length) {
      e.preventDefault()
      addFiles(files)
    }
  }

  // ---------- envío ----------

  const sendText = useCallback(
    (raw: string, atts: Attachment[] = []): void => {
      const text = raw.trim()
      if (!text && atts.length === 0) return
      if (ajenoRef.current) return
      if (text === '/clear') {
        // limpia el contexto en el SDK y también la vista
        setMessages([])
        setStreamText(null)
        setTodos([])
        setSubagents({})
        setCost(0)
        setError('')
        window.deck.chatSend(tabId, text)
        setBusy(true)
        return
      }
      // La burbuja la pinta el eco que emite el main, no esta vista: así el
      // mismo mensaje aparece igual aquí y en el otro dispositivo, y si el
      // envío no llega a hacerse tampoco queda una burbuja fantasma.
      setError('')
      setBusy(true)
      pin(true)
      window.deck.chatSend(
        tabId,
        text,
        atts.length
          ? atts.map(({ name, mediaType, dataBase64 }) => ({ name, mediaType, dataBase64 }))
          : undefined
      )
    },
    [tabId, pin]
  )

  // Contador para el id: dos Enter en el mismo milisegundo darían la misma
  // clave si el id fuera solo la fecha, y React perdería una fila de la lista.
  const queueSeq = useRef(0)
  // Espejo de `queue` para leerla desde callbacks estables sin recrearlos.
  const queueRef = useRef<QueuedMessage[]>([])
  queueRef.current = queue

  /**
   * Encola un mensaje. Devuelve false solo si la cola está llena, para que
   * quien llama pueda conservar el texto en el composer en vez de tirarlo.
   */
  const queueMessage = useCallback((raw: string, atts: Attachment[]): boolean => {
    const text = raw.trim()
    if (!text && atts.length === 0) return true // nada que encolar: no es un fallo
    // Se consulta el ref y no el updater de setQueue: React ejecuta el updater
    // en el render siguiente, así que un `ok` calculado dentro se leería
    // siempre antes de tiempo y el tope no frenaría nada.
    if (!canQueue(queueRef.current)) return false
    queueSeq.current += 1
    const msg: QueuedMessage = {
      id: `q-${Date.now()}-${queueSeq.current}`,
      text,
      attachments: atts,
      queuedAt: Date.now()
    }
    setQueue((q) => enqueue(q, msg))
    return true
  }, [])

  const send = (): void => {
    if (!input.trim() && attachments.length === 0) return
    if (busy) {
      // La cola llena es el único caso en que el texto se queda donde estaba:
      // vaciar el composer sin haber encolado nada perdería lo escrito.
      if (!queueMessage(input, attachments)) {
        setError(`La cola está llena (${MAX_QUEUE}). Espera o elimina alguno antes de añadir más.`)
        return
      }
    } else {
      sendText(input, attachments)
    }
    setInput('')
    setAttachments([])
  }

  /**
   * Drenado: en cuanto el turno termina sale el siguiente de la cola. El
   * efecto puede dispararse de más (cambia `queue` al sacar un elemento),
   * pero `sendText` deja `busy` en true en el mismo commit que acorta la
   * cola, así que la siguiente pasada sale por la guarda de arriba.
   */
  useEffect(() => {
    if (busy || queuePaused || queue.length === 0 || permissions.length > 0) return
    const { next, rest } = dequeue(queue)
    if (!next) return
    setQueue(rest)
    sendText(next.text, next.attachments)
  }, [busy, queuePaused, queue, permissions.length, sendText])

  /**
   * La pausa solo cubre el lote que había al pulsar «Detener»: en cuanto la
   * cola queda vacía se levanta sola. Sin esto, una pausa de hace una hora
   * dejaría clavado un mensaje encolado mucho después, sin causa visible.
   */
  useEffect(() => {
    if (queuePaused && queue.length === 0) setQueuePaused(false)
  }, [queuePaused, queue.length])

  const removeQueuedMessage = useCallback((id: string): void => {
    setQueue((q) => removeQueued(q, id))
  }, [])

  // useCallback y no una lambda inline: WidgetDock está memoizado y una
  // función nueva por render lo repintaría en cada tecla del composer.
  const resumeQueue = useCallback((): void => setQueuePaused(false), [])

  // Inserción desde la paleta de comandos (Ctrl+Shift+P)
  useEffect(() => {
    const onInsert = (e: Event): void => {
      const d = (e as CustomEvent).detail as { tabId: string; text: string; submit: boolean }
      if (d.tabId !== tabId) return
      if (d.submit) {
        // Un snippet lanzado con Claude ocupado se encola igual que un Enter:
        // antes se perdía en silencio porque `sendText` no mira `busy`.
        if (busy) queueMessage(d.text, [])
        else sendText(d.text)
      } else {
        setInput((v) => v + d.text)
        inputRef.current?.focus()
      }
    }
    window.addEventListener('deck:chat-insert', onInsert)
    return () => window.removeEventListener('deck:chat-insert', onInsert)
  }, [tabId, sendText, busy, queueMessage])

  // Archivo mandado desde el widget de Archivos (doble clic o arrastre)
  useEffect(() => {
    const onFile = (e: Event): void => {
      const d = (e as CustomEvent).detail as { tabId: string; path: string }
      if (d.tabId === tabId) void addProjectFile(d.path)
    }
    window.addEventListener('deck:chat-file', onFile)
    return () => window.removeEventListener('deck:chat-file', onFile)
  }, [tabId, addProjectFile])

  const answerPermission = (req: PermissionRequestEvent, decision: 'allow' | 'always' | 'deny'): void => {
    // El main lo rechazaría igual; frenarlo aquí evita que la tarjeta desaparezca
    // de la pantalla como si se hubiera respondido.
    if (ajenoRef.current) return
    window.deck.chatPermissionResponse(tabId, req.requestId, decision)
    setPermissions((ps) => ps.filter((x) => x.requestId !== req.requestId))
  }

  const [modeState, setModeState] = useState<PermissionModeId>(p.tab.permissionMode ?? 'default')
  const setMode = (mode: PermissionModeId): void => {
    if (
      mode === 'bypassPermissions' &&
      !confirm('⚡ Auto total aprueba TODAS las acciones sin preguntar (incluyendo comandos). ¿Continuar?')
    ) {
      return
    }
    void window.deck.chatSetPermissionMode(tabId, mode)
    p.tab.permissionMode = mode
    setModeState(mode)
  }

  // ---------- modelo ----------

  const tabRef = useRef(p.tab)
  tabRef.current = p.tab
  const busyRef = useRef(false)
  busyRef.current = busy

  const applyModel = useCallback(
    (model: string): Promise<void> => {
      setModelSel(model)
      tabRef.current.model = model || undefined
      return window.deck.chatSetModel(tabId, model || undefined)
    },
    [tabId]
  )
  const applyFallback = (model: string): void => {
    setFallbackSel(model)
    p.tab.fallbackModel = model || undefined
    void window.deck.chatSetFallbackModel(tabId, model || undefined)
  }
  // recarga perezosa: si el SDK aún no reportó los modelos, reintentar
  const reloadModels = (): void => {
    if (models.length === 0) {
      void window.deck.chatModels(tabId).then((m) => m.length && setModels(m))
    }
  }

  // ---------- acciones por mensaje ----------

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(''), 4000)
    return () => clearTimeout(t)
  }, [toast])

  const bubbleActions = useMemo<BubbleActions>(
    () => ({
      retry: (messageId, anchor) => setRetryMenu({ messageId, anchor }),
      edit: (messageId) => {
        const m = messagesRef.current.find((x) => x.id === messageId)
        if (!m) return
        setInput(m.text)
        if (m.images?.length) setToast('Las imágenes del mensaje original no se cargan: adjúntalas de nuevo si hacen falta.')
        requestAnimationFrame(() => {
          const el = inputRef.current
          if (!el) return
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
        })
      },
      rewind: (messageId) => {
        if (ajenoRef.current) {
          setToast('El control lo tiene otro dispositivo.')
          return
        }
        const m = messagesRef.current.find((x) => x.id === messageId)
        const first = (m?.text ?? '').split('\n').find((l) => l.trim()) ?? ''
        setRewindTarget({ id: messageId, preview: first.slice(0, 160) || '(mensaje sin texto)' })
      },
      showRetry: showRetryAction
    }),
    [showRetryAction]
  )

  /** Reenvía el prompt que originó una respuesta, tras cambiar el modelo */
  const retryWith = useCallback(
    (assistantId: string, model: string): void => {
      setRetryMenu(null)
      if (ajenoRef.current) return
      const ms = messagesRef.current
      const i = ms.findIndex((m) => m.id === assistantId)
      let prompt: ChatMessage | undefined
      for (let j = i - 1; j >= 0; j--) {
        const m = ms[j]
        if (m.role === 'user' && !isNoticeId(m.id) && (m.text.trim() || m.images?.length)) {
          prompt = m
          break
        }
      }
      if (!prompt || !prompt.text.trim()) {
        setToast('No hay un prompt de texto antes de esta respuesta para reenviar.')
        return
      }
      const text = prompt.text
      if (prompt.images?.length) {
        setToast('Se reenvía solo el texto: las imágenes del prompt original no se adjuntan de nuevo.')
      }
      // El envío espera al cambio de modelo: si saliera antes, el turno
      // podría arrancar todavía con el modelo anterior.
      applyModel(model)
        .then(() => {
          if (busyRef.current) {
            if (!queueMessage(text, [])) setError(`La cola está llena (${MAX_QUEUE}).`)
          } else sendText(text)
        })
        .catch((e: unknown) => setError(`No se pudo cambiar el modelo: ${String(e)}`))
    },
    [applyModel, queueMessage, sendText]
  )

  // ---------- índice de prompts ----------

  const prompts = useMemo<PromptEntry[]>(
    () =>
      messages
        .filter((m) => m.role === 'user' && !isNoticeId(m.id) && (m.text.trim() || m.images?.length))
        .map((m) => ({
          id: m.id,
          text: (m.text.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 90) || '🖼 imagen',
          time: formatMessageTime(m.timestamp)
        })),
    [messages]
  )
  const closeIndex = useCallback(() => setIndexOpen(false), [])

  // ---------- píldora de mensajes nuevos ----------

  const newCount = useMemo(() => {
    if (!unpinned) return 0
    const from = unreadFrom.current
    if (!from) return messages.length
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].id === from) return messages.length - 1 - i
    }
    // el ancla salió por el tope de memoria: todo lo que hay en pantalla es nuevo
    return messages.length
  }, [messages, unpinned])

  // ---------- autocompletado de slash commands ----------

  const slashQuery = input.startsWith('/') && !input.includes(' ') && !input.includes('\n')
    ? input.slice(1).toLowerCase()
    : null
  const commandList = commands.length > 0 ? commands : FALLBACK_COMMANDS
  const slashMatches =
    slashQuery !== null && !slashDismissed
      ? commandList
          .map((c) => ({ c, key: c.name.toLowerCase().replace(/^\//, '') }))
          .filter(({ key, c }) => key.includes(slashQuery) || c.description.toLowerCase().includes(slashQuery))
          .sort((a, b) => {
            const ap = a.key.startsWith(slashQuery) ? 0 : 1
            const bp = b.key.startsWith(slashQuery) ? 0 : 1
            return ap - bp || a.key.localeCompare(b.key)
          })
          .map(({ c }) => c)
          .slice(0, 14)
      : []
  const slashOpen = slashMatches.length > 0

  // Recarga perezosa: si al teclear '/' aún no hay comandos del SDK, pedirlos
  useEffect(() => {
    if (slashQuery !== null && commands.length === 0) {
      void window.deck.chatCommands(tabId).then((c) => c.length && setCommands(c))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slashQuery !== null, tabId])

  // ---------- menciones @archivo ----------

  const syncMention = (el: HTMLTextAreaElement): void => {
    const next = el.selectionStart === el.selectionEnd ? mentionAt(el.value, el.selectionStart) : null
    setMention((prev) =>
      prev?.start === next?.start && prev?.query === next?.query ? prev : next
    )
  }
  const mentionActive = mention !== null && mention.start !== mentionDismissed && !slashOpen
  const mentionResults = useFileMentions(p.tab.cwd, mentionActive ? mention.query : null)
  const mentionOpen = mentionActive && mentionResults.length > 0
  useEffect(() => setMentionSel(0), [mention?.query])
  useEffect(() => {
    if (!mention) setMentionDismissed(null)
  }, [mention])

  const applyMention = (path: string): void => {
    if (!mention) return
    const end = mention.start + 1 + mention.query.length
    const after = input.slice(end)
    const ins = `@${path}${after.startsWith(' ') ? '' : ' '}`
    const caret = mention.start + ins.length + (after.startsWith(' ') ? 1 : 0)
    setInput(input.slice(0, mention.start) + ins + after)
    setMention(null)
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }

  /** @menciones ya escritas (sin contar la que se está tecleando) */
  const mentionChips = useMemo(() => extractMentions(input), [input]).filter(
    (m) => !(mention && m === mention.query)
  )

  const applySlash = (cmd: SlashCommandInfo): void => {
    const name = cmd.name.startsWith('/') ? cmd.name : `/${cmd.name}`
    setInput(`${name} `)
    setSlashSel(0)
    inputRef.current?.focus()
  }

  const onInputKeyDown = (e: React.KeyboardEvent): void => {
    if (mentionOpen && mention) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMentionSel((i) => Math.min(i + 1, mentionResults.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMentionSel((i) => Math.max(i - 1, 0))
        return
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault()
        applyMention(mentionResults[Math.min(mentionSel, mentionResults.length - 1)])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setMentionDismissed(mention.start)
        return
      }
    }
    if (slashOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashSel((i) => Math.min(i + 1, slashMatches.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashSel((i) => Math.max(i - 1, 0))
        return
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault()
        applySlash(slashMatches[Math.min(slashSel, slashMatches.length - 1)])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setSlashDismissed(true)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  const todosPending = todos.filter((t) => t.status !== 'completed').length

  // Re-evaluar la actividad de los agentes cada 15 s (para retirar inactivos)
  useEffect(() => {
    if (!p.visible) return
    const t = setInterval(() => setTick((n) => n + 1), 15_000)
    return () => clearInterval(t)
  }, [p.visible])

  // Subagentes detectados en la conversación (tarjetas Agent/Task del hilo).
  // "En ejecución" = sin resultado aún, O con actividad reciente (los agentes
  // en background devuelven el tool_result al lanzarse, no al terminar), y
  // nunca si ya llegó su task-notification de finalización.
  // Los tool uses de agentes se indexan UNA vez por cambio de `messages`; antes
  // la etiqueta se resolvía recorriendo todo el historial por cada agente
  // (O(agentes × mensajes)) y se recalculaba ~7 veces por segundo.
  const agentToolUses = useMemo(
    () =>
      messages.flatMap((m) => {
        // El agente arrancó cuando se emitió el mensaje que lo invoca. Salir de
        // ahí y no de un `Date.now()` al montar hace que la duración sobreviva
        // a recargar la pestaña en vez de reiniciarse a cero.
        const t = m.timestamp ? Date.parse(m.timestamp) : Number.NaN
        const startedAt = Number.isFinite(t) ? t : undefined
        return m.toolUses
          .filter((tu) => tu.name === 'Agent' || tu.name === 'Task')
          .map((tu) => ({ tu, label: describeAgentToolUse(tu), startedAt }))
      }),
    [messages]
  )

  const agentRuns = useMemo(
    () =>
      agentToolUses.map(({ tu, label, startedAt }) => {
        const recentActivity = Date.now() - (agentActivity[tu.id] ?? 0) < 60_000
        const running = !doneAgents[tu.id] && (tu.result === undefined || recentActivity)
        return {
          id: tu.id,
          label,
          running,
          isError: Boolean(tu.isError),
          msgCount: subagents[tu.id]?.length ?? 0,
          startedAt,
          // Fin: el aviso de finalización si llegó. Los agentes síncronos no lo
          // emiten —devuelven su resultado y ya—, así que ahí se usa la última
          // actividad vista, que es lo más cercano al final que se conoce.
          endedAt: running ? undefined : (doneAgents[tu.id] ?? agentActivity[tu.id] ?? undefined)
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentToolUses, subagents, doneAgents, agentActivity]
  )

  /**
   * Duraciones ya cerradas, indexadas por agente, para las tarjetas del hilo.
   * Solo los terminados: ver el comentario de `agentTimes` en MessageBubble.
   */
  const agentTimes = useMemo(() => {
    const out: Record<string, string> = {}
    for (const a of agentRuns) {
      if (a.running) continue
      const d = runDuration(a.startedAt, a.endedAt)
      if (d) out[a.id] = d
    }
    return out
  }, [agentRuns])

  const subagentCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const [id, msgs] of Object.entries(subagents)) counts[id] = msgs.length
    return counts
  }, [subagents])

  const visibleMessages = useMemo(
    () => (messages.length > windowSize ? messages.slice(-windowSize) : messages),
    [messages, windowSize]
  )
  const hiddenCount = messages.length - visibleMessages.length

  const openSubagent = useCallback((id: string) => setSubagentView(id), [])
  const openImage = useCallback((src: string) => setImageView(src), [])
  const cwd = p.tab.cwd
  const openPath = useCallback((target: string) => void window.deck.openTarget(target, cwd), [cwd])

  // Fin de cada turno cerrado (el último mensaje antes del siguiente prompt real,
  // o el último de todos si Claude ya no trabaja) → resumen de lo que cambió.
  const turnEnds = useMemo(() => {
    const ends = new Map<string, { promptId: string; turn: ChatMessage[] }>()
    let promptId: string | null = null
    let turn: ChatMessage[] = []
    const close = (): void => {
      if (promptId && turn.length) ends.set(turn[turn.length - 1].id, { promptId, turn })
    }
    for (const m of messages) {
      if (m.role === 'user' && !parseSystemNotice(m.text)) {
        close()
        promptId = m.id
        turn = []
      } else if (m.role === 'assistant') {
        turn.push(m)
      }
    }
    if (!busy) close()
    return ends
  }, [messages, busy])
  // En el widget solo viven los agentes EN EJECUCIÓN; los terminados salen
  // (su chat sigue accesible desde la tarjeta del mensaje).
  const activeAgents = useMemo(() => agentRuns.filter((a) => a.running), [agentRuns])
  const runningAgents = activeAgents.length

  // Si arrancan agentes y no existe el widget de actividad, agregarlo solo
  const prevRunning = useRef(0)
  useEffect(() => {
    if (runningAgents > 0 && prevRunning.current === 0 && !p.widgets.some((w) => w.kind === 'agents')) {
      p.onWidgetsChange([
        ...p.widgets,
        { id: `w-agents-${Date.now()}`, kind: 'agents', side: 'right', order: 99, height: 0, config: {} }
      ])
    }
    prevRunning.current = runningAgents
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningAgents])

  // Prompt visible en la lista, para marcarlo en el índice. Solo con el
  // índice abierto: sin él, nadie mira el resultado.
  useEffect(() => {
    const root = listRef.current
    if (!indexOpen || !p.visible || !root) return
    const els = [...root.querySelectorAll<HTMLElement>('.bubble.user[data-mid]')].filter(
      (el) => !isNoticeId(el.dataset.mid ?? '')
    )
    const seen = new Set<string>()
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const id = (e.target as HTMLElement).dataset.mid ?? ''
          if (e.isIntersecting) seen.add(id)
          else seen.delete(id)
        }
        const first = els.find((el) => seen.has(el.dataset.mid ?? ''))
        if (first) setActivePrompt(first.dataset.mid ?? null)
      },
      { root }
    )
    for (const el of els) obs.observe(el)
    return () => obs.disconnect()
  }, [indexOpen, p.visible, visibleMessages])

  const [paramsOpen, setParamsOpen] = useState(false)

  return (
    <MarkdownCwd.Provider value={p.tab.cwd}>
    <div
      className="chat-view"
      style={{ display: p.visible ? 'flex' : 'none' }}
      onDragOver={(e) => {
        e.preventDefault()
        // arrastre interno desde el widget de Archivos: copiar, no mover
        if (e.dataTransfer.types.includes('application/x-deck-file')) {
          e.dataTransfer.dropEffect = 'copy'
        }
      }}
      onDrop={(e) => {
        e.preventDefault()
        const fromWidget = e.dataTransfer.getData('application/x-deck-file')
        if (fromWidget) return void addProjectFile(fromWidget)
        addFiles(e.dataTransfer.files)
      }}
    >
      <div className="chat-header">
        <span className={`cd-dot ${busy ? 'cd-dot--busy' : 'cd-dot--idle'}`} />
        <span className="chat-title" title={p.tab.cwd}>
          {p.tab.title}
        </span>
        <span
          className={`chip ${p.tab.useGlobalConfig === false ? '' : 'project'}`}
          title="¿Esta sesión carga agentes/skills/CLAUDE.md globales de ~/.claude?"
        >
          {p.tab.useGlobalConfig === false ? '🌐 global OFF' : '🌐 global ON'}
        </span>
        {cost > 0 && (
          <span className="chip" title="Costo estimado acumulado de la sesión (lo reporta el SDK)">
            ${cost.toFixed(4)}
          </span>
        )}
        {(todos.length > 0 || runningAgents > 0) && (
          <button
            className={`iconbtn iconlabel ${runningAgents > 0 ? 'agents-live' : ''}`}
            onClick={() => {
              const existing = p.widgets.find((w) => w.kind === 'agents')
              if (existing) p.onWidgetsChange(p.widgets.filter((w) => w.id !== existing.id))
              else
                p.onWidgetsChange([
                  ...p.widgets,
                  { id: `w-agents-${Date.now()}`, kind: 'agents', side: 'right', order: 99, height: 0, config: {} }
                ])
            }}
            title="Mostrar/quitar el widget de actividad (agentes y plan)"
          >
            <IconTasks size={13} />
            {todos.length > 0 && ` ${todos.length - todosPending}/${todos.length}`}
            {runningAgents > 0 && ` · 🤖 ${runningAgents} activo${runningAgents > 1 ? 's' : ''}`}
          </button>
        )}
        <span style={{ flex: 1 }} />
        <button
          className={`iconbtn ${indexOpen ? 'open' : ''}`}
          onClick={() => setIndexOpen((o) => !o)}
          title="Índice de tus prompts en esta conversación"
        >
          <IconList size={13} />
        </button>
        <span className="params-anchor">
          <button
            className={`iconbtn ${p.tab.llmParams && Object.keys(p.tab.llmParams).length > 0 ? 'primary' : ''}`}
            onClick={() => setParamsOpen((o) => !o)}
            title="Parámetros del LLM: esfuerzo, thinking, límites, system prompt, carpetas"
          >
            <IconTune size={13} />
          </button>
          {paramsOpen && (
            <>
              {/* clic fuera = cerrar */}
              <div className="menu-backdrop" onMouseDown={() => setParamsOpen(false)} />
              <LlmParamsPopover tab={p.tab} onClose={() => setParamsOpen(false)} />
            </>
          )}
        </span>
        {busy && (
          <button className="stopbtn iconlabel" onClick={interrupt} title="Detener (Ctrl+C / Esc)">
            <IconStop size={12} /> Detener
          </button>
        )}
      </div>

      {searchOpen && (
        <div className="chat-search">
          <input
            ref={searchInputRef}
            type="text"
            placeholder="Buscar en esta conversación… (Enter siguiente, Esc cierra)"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value)
              setSearchIdx(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') jumpToMatch(e.shiftKey ? searchIdx - 1 : searchIdx + (searchQuery ? 1 : 0))
              if (e.key === 'Escape') setSearchOpen(false)
            }}
          />
          <span className="hint" style={{ margin: 0 }}>
            {searchMatches.length > 0
              ? `${searchIdx + 1} de ${searchMatches.length}`
              : searchQuery.trim().length >= 2
                ? 'sin coincidencias'
                : ''}
          </span>
          <button className="iconbtn" onClick={() => jumpToMatch(searchIdx - 1)} title="Anterior (Shift+Enter)">
            ↑
          </button>
          <button className="iconbtn" onClick={() => jumpToMatch(searchIdx + 1)} title="Siguiente (Enter)">
            ↓
          </button>
          <button className="iconbtn" onClick={() => setSearchOpen(false)} title="Cerrar (Esc)">
            <IconX size={12} />
          </button>
        </div>
      )}
      <div className="chat-main-row">
        <WidgetDock
          side="left"
          widgets={p.widgets}
          tab={p.tab}
          visible={p.visible}
          agents={activeAgents}
          todos={todos}
          queue={queue}
          queuePaused={queuePaused}
          onRemoveQueued={removeQueuedMessage}
          onResumeQueue={resumeQueue}
          onOpenSubagent={openSubagent}
          onChange={p.onWidgetsChange}
        />
        {/* columna central: lista + adjuntos + composer — así los docks
            laterales ocupan el alto completo hasta el borde del terminal */}
        <div className="chat-center">
        <div className="chat-body-row">
        <div className="chat-list-wrap">
        <div
          className="chat-list"
          ref={listRef}
          // Solo un gesto EXPLÍCITO del usuario desancla (rueda hacia arriba).
          // El re-enganche por cercanía al fondo se SUSPENDE ~400ms tras cada
          // rueda hacia arriba: el propio desplazamiento del wheel pasa cerca
          // del fondo y sin esta ventana se re-anclaba al instante (bucle).
          onWheel={(e) => {
            const el = listRef.current
            if (e.deltaY < 0) {
              pin(false)
              lastWheelUp.current = Date.now()
            } else if (e.deltaY > 0 && el) {
              // rueda hacia abajo llegando al fondo = re-anclar explícito
              if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
                pin(true)
              }
            }
          }}
          onScroll={() => {
            const el = listRef.current
            if (!el) return
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight
            if (dist < 60 && Date.now() - lastWheelUp.current > 400) pin(true)
            const far = dist > FAR_FROM_BOTTOM
            if (far !== farRef.current) {
              farRef.current = far
              setFarFromBottom(far)
            }
          }}
        >
          <div className="chat-column" ref={columnRef}>
          {!historyLoaded && <p className="hint">Cargando conversación…</p>}
          {historyLoaded && messages.length === 0 && !streamText && (
            <div className="chat-empty">
              <h2>💬 {p.tab.title}</h2>
              <p>
                Sesión de Claude Code en <code>{p.tab.cwd}</code>. Escribe <code>/</code> para ver
                los comandos disponibles; pega o arrastra imágenes para adjuntarlas.
              </p>
            </div>
          )}
          {hiddenCount > 0 && (
            <button
              className="iconbtn load-earlier"
              onClick={() => setWindowSize((w) => w + WINDOW_STEP * 2)}
            >
              ↑ Cargar mensajes anteriores ({hiddenCount})
            </button>
          )}
          {visibleMessages.map((m) => {
            const end = turnEnds.get(m.id)
            return (
              <Fragment key={m.id}>
                <MessageBubble
                  message={m}
                  subagentCounts={subagentCounts}
                  agentTimes={agentTimes}
                  onOpenSubagent={openSubagent}
                  onOpenImage={openImage}
                  onOpenPath={openPath}
                  cwd={cwd}
                  actions={bubbleActions}
                />
                {end && <TurnEnd turn={end.turn} meta={turnMeta[end.promptId]} cwd={cwd} onOpenPath={openPath} />}
              </Fragment>
            )
          })}
          {streamText && <StreamingBubble text={streamText.text} />}
          {busy && (
            <LiveStatus
              busy={busy}
              messages={messages}
              streamingText={streamText?.text}
              compacting={compacting !== null}
              cwd={cwd}
            />
          )}
          {permissions.map((req) => (
            <div key={req.requestId} className="permission-card">
              <div className="perm-title">🔐 {req.title ?? `Claude quiere usar ${req.toolName}`}</div>
              {req.description && <div className="hint">{req.description}</div>}
              <PermissionDetail
                toolName={req.toolName}
                input={req.input}
                fallback={req.inputPreview}
              />
              <div className="perm-actions">
                <button className="iconbtn primary" onClick={() => answerPermission(req, 'allow')}>
                  ✓ Permitir
                </button>
                {req.canAlwaysAllow && (
                  <button className="iconbtn" onClick={() => answerPermission(req, 'always')}>
                    ✓✓ Permitir siempre
                  </button>
                )}
                <button className="iconbtn danger" onClick={() => answerPermission(req, 'deny')}>
                  ✕ Denegar
                </button>
              </div>
            </div>
          ))}
          {questions.map((req) => (
            <QuestionCard
              key={req.requestId}
              questions={req.questions}
              onAnswer={(answers) => {
                if (ajenoRef.current) return
                window.deck.chatQuestionResponse(tabId, req.requestId, answers)
                setQuestions((qs) => qs.filter((x) => x.requestId !== req.requestId))
              }}
              onDismiss={() => {
                window.deck.chatQuestionResponse(tabId, req.requestId, null)
                setQuestions((qs) => qs.filter((x) => x.requestId !== req.requestId))
              }}
            />
          ))}
          {error && <div className="validation err">{error}</div>}
          </div>
        </div>
        {unpinned && (newCount > 0 || streamText !== null || farFromBottom) && (
          <button
            className="new-msgs-pill"
            onClick={() => {
              pin(true)
              scrollToBottom()
            }}
            title="Bajar al final y seguir la conversación"
          >
            ↓{' '}
            {newCount > 0
              ? `${newCount} mensaje${newCount === 1 ? '' : 's'} nuevo${newCount === 1 ? '' : 's'}`
              : streamText !== null
                ? 'Respuesta en curso'
                : 'Ir al final'}
          </button>
        )}
        {toast && (
          <div className="chat-toast" role="status">
            {toast}
          </div>
        )}
        </div>
        {indexOpen && (
          <PromptIndex
            prompts={prompts}
            activeId={activePrompt}
            onJump={jumpToMessage}
            onClose={closeIndex}
          />
        )}
        </div>

      {(attachments.length > 0 || mentionChips.length > 0) && (
        <div className="attach-row">
          {attachments.map((a, i) => (
            <div key={i} className="attach-thumb">
              <img src={a.dataUrl} alt={a.name} onClick={() => setImageView(a.dataUrl)} />
              <button
                className="attach-remove"
                onClick={() => setAttachments((as) => as.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </div>
          ))}
          {attachments.length > 0 && (
            <span className="hint">
              {attachments.length}/{MAX_IMAGES} imágenes
            </span>
          )}
          {mentionChips.map((m) => (
            <span key={m} className="mention-chip" title={`Claude podrá leer ${m}`}>
              @{m}
              <button
                onClick={() => setInput((v) => removeMention(v, m))}
                title="Quitar la mención del mensaje"
                aria-label={`Quitar @${m}`}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="chat-input">
        {mentionOpen && (
          <div className="slash-menu" role="listbox" aria-label="Archivos del proyecto">
            {mentionResults.map((f, i) => (
              <div
                key={f}
                role="option"
                aria-selected={i === mentionSel}
                className={`slash-item ${i === mentionSel ? 'sel' : ''}`}
                onMouseEnter={() => setMentionSel(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyMention(f)}
              >
                <b>@{f}</b>
              </div>
            ))}
          </div>
        )}
        {slashOpen && (
          <div className="slash-menu">
            {slashMatches.map((c, i) => (
              <div
                key={c.name}
                className={`slash-item ${i === slashSel ? 'sel' : ''}`}
                onMouseEnter={() => setSlashSel(i)}
                onClick={() => applySlash(c)}
              >
                <b>{c.name.startsWith('/') ? c.name : `/${c.name}`}</b>
                <span>{c.description}</span>
              </div>
            ))}
          </div>
        )}
        <input
          ref={fileRef}
          type="file"
          accept={IMAGE_TYPES.join(',')}
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files)
            e.target.value = ''
          }}
        />
        {/* La cola también se ve aquí, no solo en el widget de Actividad: ese
            widget puede no estar en el dock, y un Enter que aparenta no hacer
            nada es peor que no tener cola. */}
        {queue.length > 0 && (
          <div className={`queue-strip ${queuePaused ? 'paused' : ''}`}>
            <div className="queue-strip-head">
              <span className="queue-count">
                ✉ {queue.length} en cola{queuePaused ? ' · en pausa' : ''}
              </span>
              <span style={{ flex: 1 }} />
              {queuePaused && (
                <button
                  className="iconbtn"
                  onClick={() => setQueuePaused(false)}
                  title="Reanudar el envío de la cola"
                >
                  ▶ Reanudar
                </button>
              )}
              <button className="iconbtn" onClick={() => setQueue([])} title="Vaciar la cola">
                Vaciar
              </button>
            </div>
            <div className="queue-list">
              {queue.map((m) => (
                <div key={m.id} className="queue-item">
                  <span className="queue-text" title={m.text || undefined}>
                    {queueLabel(m)}
                  </span>
                  <button
                    className="queue-del"
                    onClick={() => removeQueuedMessage(m.id)}
                    title="Eliminar de la cola"
                  >
                    <IconX size={10} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        {ajeno && owner && (
          <div className="owner-bar">
            <span>
              El control lo tiene <b>{owner.label}</b>. Ves todo en vivo, pero envía y aprueba ese
              dispositivo.
            </span>
            <button className="cd-chip" onClick={() => void window.deck.chatClaim(tabId)}>
              Tomar el control
            </button>
          </div>
        )}
        <div className="composer">
          {compacting && <CompactBar startedAt={compacting} />}
          <textarea
            ref={inputRef}
            disabled={ajeno}
            value={input}
            placeholder="Escribe un mensaje… «/» comandos · «@» archivos · Enter envía · Shift+Enter salto"
            rows={1}
            onChange={(e) => {
              setInput(e.target.value)
              setSlashSel(0)
              if (!e.target.value.startsWith('/')) setSlashDismissed(false)
              syncMention(e.target)
            }}
            onSelect={(e) => syncMention(e.currentTarget)}
            onKeyDown={onInputKeyDown}
            onPaste={onPaste}
          />
          <div className="composer-actions">
            <ModeChip mode={modeState} onChange={setMode} />
            <ModelChip
              model={modelSel}
              autoModel={autoModel}
              fallback={fallbackSel}
              models={models}
              onOpen={reloadModels}
              onChange={(m) => void applyModel(m)}
              onFallbackChange={applyFallback}
            />
            <span style={{ flex: 1 }} />
            <button
              className="iconbtn"
              onClick={() => fileRef.current?.click()}
              title="Adjuntar imágenes (o pega/arrastra). Una captura 1080p ≈ 1.5-2k tokens"
            >
              <IconPaperclip size={13} />
            </button>
            <button
              className="iconbtn iconlabel"
              onClick={() => window.dispatchEvent(new CustomEvent('deck:open-palette'))}
              title="Paleta de comandos y snippets (Ctrl+Shift+P)"
            >
              <IconCommand size={12} /> Snippets
            </button>
            <button
              className={`iconbtn ${overflowing ? 'primary' : ''}`}
              onClick={() => setBigEditor(true)}
              title="Editor grande (para textos largos)"
            >
              ⤢
            </button>
            {busy && (
              <button className="stopbtn iconlabel" onClick={interrupt} title="Detener (Ctrl+C / Esc)">
                <IconStop size={13} /> Detener
              </button>
            )}
            {/* El botón de enviar ya no desaparece mientras Claude responde:
                cambia a «Encolar». Antes, con la respuesta en curso, no había
                forma de mandar nada con el ratón. */}
            <button
              className="iconbtn primary iconlabel"
              onClick={send}
              disabled={!input.trim() && attachments.length === 0}
              title={busy ? 'Añadir a la cola (Enter)' : 'Enviar (Enter)'}
            >
              {busy ? 'Encolar' : 'Enviar'} <IconSend size={13} />
            </button>
          </div>
        </div>
      </div>
        </div>

        <WidgetDock
          side="right"
          widgets={p.widgets}
          tab={p.tab}
          visible={p.visible}
          agents={activeAgents}
          todos={todos}
          queue={queue}
          queuePaused={queuePaused}
          onRemoveQueued={removeQueuedMessage}
          onResumeQueue={resumeQueue}
          onOpenSubagent={openSubagent}
          onChange={p.onWidgetsChange}
        />
      </div>

      {retryMenu && (
        <RetryMenu
          anchor={retryMenu.anchor}
          models={models}
          current={modelSel}
          autoModel={autoModel}
          onPick={(model) => retryWith(retryMenu.messageId, model)}
          onClose={() => setRetryMenu(null)}
        />
      )}

      {rewindTarget && (
        <RewindDialog
          tabId={tabId}
          messageId={rewindTarget.id}
          preview={rewindTarget.preview}
          onClose={() => setRewindTarget(null)}
        />
      )}

      {imageView && (
        <div className="overlay" onMouseDown={() => setImageView(null)}>
          <img className="image-viewer" src={imageView} alt="imagen" />
        </div>
      )}

      {bigEditor && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setBigEditor(false)}>
          <div className="modal editor-modal">
            <div className="modal-head">
              <h3>✎ Editor de mensaje</h3>
              <span className="hint" style={{ margin: '0 auto 0 10px' }}>
                Enter = salto de línea · Ctrl+Enter envía
              </span>
              <button className="iconbtn" onClick={() => setBigEditor(false)} title="Cerrar (conserva el texto)">
                <IconX size={13} />
              </button>
            </div>
            <textarea
              className="editor-modal-input"
              autoFocus
              value={input}
              placeholder="Escribe tu mensaje largo aquí…"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.ctrlKey) {
                  e.preventDefault()
                  setBigEditor(false)
                  send()
                }
                if (e.key === 'Escape') setBigEditor(false)
              }}
            />
            <div className="editor-modal-foot">
              <button className="cd-btn cd-btn--ghost" onClick={() => setBigEditor(false)}>
                Cerrar
              </button>
              <button
                className="cd-btn cd-btn--primary"
                disabled={!input.trim() && attachments.length === 0}
                onClick={() => {
                  setBigEditor(false)
                  send()
                }}
              >
                Enviar ➤
              </button>
            </div>
          </div>
        </div>
      )}

      {subagentView && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setSubagentView(null)}>
          <div className="modal subagent-modal">
            <div className="modal-head">
              <h3>
                🤖 Subagente ·{' '}
                <span className="hint" style={{ display: 'inline' }}>
                  {subagentTaskLabel(messages, subagentView)}
                </span>
              </h3>
              <button className="iconbtn" onClick={() => setSubagentView(null)}>
                <IconX size={13} />
              </button>
            </div>
            <div className="modal-body subagent-body">
              {(subagents[subagentView] ?? []).length === 0 && (
                <p className="hint">
                  <span className="spinner" /> El subagente está arrancando — aquí verás su
                  actividad en vivo (mensajes y herramientas que use).
                </p>
              )}
              {(subagents[subagentView] ?? []).map((m) => (
                <div key={m.id} className="bubble assistant" style={{ marginBottom: 10 }}>
                  {m.text && <Markdown text={m.text} />}
                  {m.toolUses.map((tu) => (
                    <details key={tu.id} className="tooluse">
                      <summary>🔧 {tu.name}</summary>
                      <pre>{tu.input}</pre>
                    </details>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
    </MarkdownCwd.Provider>
  )
}
