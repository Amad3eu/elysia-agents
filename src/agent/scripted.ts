import type { ChatMessage, LlmProvider, ModelTurn, ToolCall } from './types'

export type ScriptedTurn = { content?: string; toolCalls?: Array<Omit<ToolCall, 'arguments'> & { arguments: unknown }> }

// Provedor de roteiro: devolve as respostas na ordem dada e guarda o que recebeu. Serve
// para testar o runner de ponta a ponta sem rede, sem chave e com resultado repetível.
export function scriptedProvider(turns: Array<ScriptedTurn | Error>) {
  const requests: ChatMessage[][] = []
  let next = 0

  const provider: LlmProvider = {
    async complete({ messages }): Promise<ModelTurn> {
      requests.push(structuredClone(messages))
      const turn = turns[next++]
      if (turn === undefined) {
        throw new Error('the script has no more turns')
      }
      if (turn instanceof Error) {
        throw turn
      }
      return {
        content: turn.content ?? null,
        toolCalls: (turn.toolCalls ?? []).map((call) => ({
          ...call,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
        })),
        usage: { inputTokens: 10, outputTokens: 5 },
      }
    },
  }

  return { provider, requests }
}
