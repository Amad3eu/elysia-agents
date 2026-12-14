import { expect, test } from 'bun:test'
import { openAiCompatible } from '../src/agent/openai-compatible'
import { taskTools } from '../src/agent/tools'

test('translates the conversation to chat completions and the answer back', async () => {
  const sent: { url?: string; init?: RequestInit } = {}
  const provider = openAiCompatible({
    baseUrl: 'https://llm.test/v1/',
    model: 'some-model',
    apiKey: 'secret',
    fetch: async (url, init) => {
      sent.url = url
      sent.init = init
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 'c9', type: 'function', function: { name: 'list_tasks', arguments: '{}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 3 },
      })
    },
  })

  const turn = await provider.complete({
    messages: [
      { role: 'user', content: 'What is pending?' },
      { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'list_tasks', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: '[]' },
    ],
    tools: [{ name: 'list_tasks', description: 'Lists tasks', parameters: { type: 'object' } }],
  })

  expect(sent.url).toBe('https://llm.test/v1/chat/completions')
  expect(new Headers(sent.init?.headers).get('authorization')).toBe('Bearer secret')
  expect(JSON.parse(String(sent.init?.body))).toEqual({
    model: 'some-model',
    messages: [
      { role: 'user', content: 'What is pending?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_tasks', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '[]' },
    ],
    tools: [{ type: 'function', function: { name: 'list_tasks', description: 'Lists tasks', parameters: { type: 'object' } } }],
  })
  expect(turn).toEqual({
    content: null,
    toolCalls: [{ id: 'c9', name: 'list_tasks', arguments: '{}' }],
    usage: { inputTokens: 12, outputTokens: 3 },
  })
})

test('turns an error status into an exception with the detail', async () => {
  const provider = openAiCompatible({
    baseUrl: 'https://llm.test/v1',
    model: 'some-model',
    fetch: async () => new Response('slow down', { status: 429 }),
  })

  await expect(provider.complete({ messages: [], tools: [] })).rejects.toThrow('provider answered 429: slow down')
})

test('tools publish a JSON Schema the model can read', () => {
  const createTask = taskTools.find((tool) => tool.name === 'create_task')

  expect(createTask?.parameters).toMatchObject({
    type: 'object',
    properties: { title: { type: 'string', minLength: 1, maxLength: 200 }, due_date: { type: 'string', format: 'date' } },
    required: ['title'],
  })
  expect(createTask?.parameters).not.toHaveProperty('$schema')
})

test("gives the provider's extra data back on the next turn (Gemini's thought_signature)", async () => {
  const bodies: unknown[] = []
  const extra = { google: { thought_signature: 'sig-123' } }
  const provider = openAiCompatible({
    baseUrl: 'https://llm.test/v1',
    model: 'gemini',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)))
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'list_tasks', arguments: '{}' }, extra_content: extra },
              ],
            },
          },
        ],
      })
    },
  })

  const first = await provider.complete({ messages: [{ role: 'user', content: 'Hi' }], tools: [] })
  expect(first.toolCalls).toEqual([{ id: 'c1', name: 'list_tasks', arguments: '{}', extra }])

  await provider.complete({
    messages: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: null, toolCalls: first.toolCalls },
      { role: 'tool', toolCallId: 'c1', content: '[]' },
    ],
    tools: [],
  })
  const sentBack = (bodies[1] as { messages: Array<{ tool_calls?: unknown[] }> }).messages[1]?.tool_calls
  expect(sentBack).toEqual([
    { id: 'c1', type: 'function', function: { name: 'list_tasks', arguments: '{}' }, extra_content: extra },
  ])
})
