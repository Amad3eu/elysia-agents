import { openapi } from '@elysiajs/openapi'
import { asc, eq } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import { type AgentDeps, getRun, resolveApproval, startRun } from './agent/runner'
import { findUserByApiKey } from './auth'
import { tasks } from './db/schema'

const runParams = t.Object({ id: t.String({ format: 'uuid' }) })

export function createApp(deps: AgentDeps) {
  return (
    new Elysia()
      .use(openapi({ path: '/openapi' }))
      .get('/health', () => ({ ok: true }))
      // Daqui para baixo, toda rota exige a chave. O usuário resolvido aqui é o único dono
      // que o agente enxerga: ele não recebe o id do usuário do corpo da requisição.
      .resolve(async ({ headers, status }) => {
        const apiKey = headers.authorization?.replace(/^Bearer\s+/i, '')
        if (!apiKey) {
          return status(401, { error: 'missing api key' })
        }
        const user = await findUserByApiKey(deps.db, apiKey)
        if (!user) {
          return status(401, { error: 'invalid api key' })
        }
        return { user }
      })
      .get('/tasks', ({ user }) =>
        deps.db.select().from(tasks).where(eq(tasks.userId, user.id)).orderBy(asc(tasks.createdAt)),
      )
      .post('/runs', ({ user, body }) => startRun(deps, user.id, body.input), {
        body: t.Object({ input: t.String({ minLength: 1, maxLength: 4000 }) }),
      })
      .get(
        '/runs/:id',
        async ({ user, params, status }) =>
          (await getRun(deps.db, user.id, params.id)) ?? status(404, { error: 'run not found' }),
        { params: runParams },
      )
      .post(
        '/runs/:id/approval',
        async ({ user, params, body, status }) => {
          const result = await resolveApproval(deps, user.id, params.id, body.approved)
          switch (result.kind) {
            case 'resolved':
              return result.run
            case 'not_found':
              return status(404, { error: 'run not found' })
            case 'not_awaiting_approval':
              return status(409, { error: 'run is not waiting for approval' })
          }
        },
        { params: runParams, body: t.Object({ approved: t.Boolean() }) },
      )
  )
}

export type App = ReturnType<typeof createApp>
