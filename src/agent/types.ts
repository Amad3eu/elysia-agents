// Formato neutro de conversa. O runner e o banco falam só este formato; cada provedor
// traduz para o protocolo dele. Trocar de provedor não mexe no runner nem nos dados salvos.

export type ToolCall = {
  id: string
  name: string
  // Texto cru, como o modelo mandou: pode nem ser JSON válido, e quem confere é a ferramenta.
  arguments: string
  // Dado opaco do provedor que precisa voltar no turno seguinte. O Gemini manda aqui a
  // thought_signature e recusa com 400 a conversa que chega sem ela.
  extra?: unknown
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string }

export type ToolSpec = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type ModelTurn = {
  content: string | null
  toolCalls: ToolCall[]
  usage: { inputTokens: number; outputTokens: number }
}

export interface LlmProvider {
  complete(request: { messages: ChatMessage[]; tools: ToolSpec[] }): Promise<ModelTurn>
}
