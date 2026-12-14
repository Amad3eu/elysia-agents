import type { ChatMessage, LlmProvider, ModelTurn, ToolSpec } from './types'

// Fala o protocolo de chat completions da OpenAI, que OpenRouter, Ollama e vLLM também
// aceitam. Sem SDK: são duas traduções de formato e um fetch.
export function openAiCompatible(config: {
  baseUrl: string
  model: string
  apiKey?: string
  timeoutMs?: number
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}): LlmProvider {
  const doFetch = config.fetch ?? fetch

  return {
    async complete({ messages, tools }): Promise<ModelTurn> {
      const response = await doFetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: config.model,
          messages: messages.map(toWireMessage),
          ...(tools.length > 0 ? { tools: tools.map(toWireTool) } : {}),
        }),
        signal: AbortSignal.timeout(config.timeoutMs ?? 60_000),
      })

      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300)
        throw new Error(`provider answered ${response.status}: ${detail}`)
      }

      const body = (await response.json()) as WireResponse
      const message = body.choices?.[0]?.message
      if (!message) {
        throw new Error('provider answered without a message')
      }

      return {
        content: message.content ?? null,
        toolCalls: (message.tool_calls ?? []).map((call) => ({
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments ?? '',
          ...(call.extra_content === undefined ? {} : { extra: call.extra_content }),
        })),
        usage: {
          inputTokens: body.usage?.prompt_tokens ?? 0,
          outputTokens: body.usage?.completion_tokens ?? 0,
        },
      }
    },
  }
}

type WireToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments?: string }
  extra_content?: unknown
}

type WireResponse = {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: WireToolCall[] } }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

function toWireMessage(message: ChatMessage) {
  switch (message.role) {
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map(
                (call): WireToolCall => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                  ...(call.extra === undefined ? {} : { extra_content: call.extra }),
                }),
              ),
            }
          : {}),
      }
    default:
      return { role: message.role, content: message.content }
  }
}

function toWireTool(tool: ToolSpec) {
  return { type: 'function', function: tool }
}
