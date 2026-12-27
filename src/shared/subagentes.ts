import type { ChatMessage } from './types'

/** Mensajes que se conservan por subagente: sus transcripts son pesados. */
export const MAX_MENSAJES_SUBAGENTE = 150

/** Actividad guardada de un subagente, para repintarlo al retomar la sesión. */
export interface HistorialSubagente {
  parentId: string
  messages: ChatMessage[]
  terminado: boolean
}

/**
 * Une dos tandas de mensajes de un mismo subagente. Una misma actividad puede
 * llegar por el stream, por la vigilancia del disco y por el historial, en
 * cualquier orden: se deduplica por id y manda la hora del mensaje.
 */
export function fusionarSubagente(previos: ChatMessage[], nuevos: ChatMessage[]): ChatMessage[] {
  const vistos = new Set(previos.map((m) => m.id))
  const frescos = nuevos.filter((m) => !vistos.has(m.id) && vistos.add(m.id))
  if (frescos.length === 0) return previos
  return [...previos, ...frescos]
    .sort((a, b) => hora(a) - hora(b))
    .slice(-MAX_MENSAJES_SUBAGENTE)
}

function hora(m: ChatMessage): number {
  return Date.parse(m.timestamp ?? '') || 0
}
