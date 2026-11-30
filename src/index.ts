import { openAiCompatible } from './agent/openai-compatible'
import { taskTools } from './agent/tools'
import { createApp } from './app'
import { connect } from './db/client'

function required(name: string): string {
  const value = Bun.env[name]
  if (!value) {
    throw new Error(`${name} is not set (see .env.example)`)
  }
  return value
}

const app = createApp({
  db: connect(required('DATABASE_URL')),
  provider: openAiCompatible({
    baseUrl: required('LLM_BASE_URL'),
    model: required('LLM_MODEL'),
    apiKey: Bun.env.LLM_API_KEY,
  }),
  tools: taskTools,
}).listen(Number(Bun.env.PORT ?? 3000))

console.log(`elysia-agents on http://localhost:${app.server?.port} (docs at /openapi)`)
