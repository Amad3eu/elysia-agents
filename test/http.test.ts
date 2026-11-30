import { describe, expect, test } from 'bun:test'
import { treaty } from '@elysiajs/eden'
import { type ScriptedTurn, scriptedProvider } from '../src/agent/scripted'
import { taskTools } from '../src/agent/tools'
import { createApp } from '../src/app'
import { createUser } from '../src/auth'
import { freshDb, seedTask } from './helpers'

// O Eden chama o app em memória e herda os tipos das rotas: se uma rota mudar o formato
// da resposta, este arquivo deixa de compilar.
async function setup(turns: ScriptedTurn[]) {
  const db = await freshDb()
  const { user, apiKey } = await createUser(db, 'ana')
  const { provider } = scriptedProvider(turns)
  const app = createApp({ db, provider, tools: taskTools })
  return { db, user, app, api: treaty(app), headers: { authorization: `Bearer ${apiKey}` } }
}

describe('HTTP API', () => {
  test('asks for a valid api key on everything but /health and the docs', async () => {
    const { app, api } = await setup([])

    expect((await api.health.get()).status).toBe(200)
    expect((await app.handle(new Request('http://localhost/openapi'))).status).toBe(200)
    expect((await api.tasks.get()).status).toBe(401)
    expect((await api.tasks.get({ headers: { authorization: 'Bearer ea_wrong' } })).status).toBe(401)
  })

  test('runs the agent and reads the run back', async () => {
    const { api, headers } = await setup([
      { toolCalls: [{ id: 'c1', name: 'create_task', arguments: { title: 'Call the bank' } }] },
      { content: 'Task created.' },
    ])

    const created = await api.runs.post({ input: 'Remind me to call the bank' }, { headers })
    if (!created.data) {
      throw new Error(`POST /runs answered ${created.status}`)
    }
    const read = await api.runs({ id: created.data.id }).get({ headers })
    const listed = await api.tasks.get({ headers })

    expect(created.data.status).toBe('completed')
    expect(read.data?.output).toBe('Task created.')
    expect(listed.data?.map((task) => task.title)).toEqual(['Call the bank'])
  })

  test('validates the body before calling the model', async () => {
    const { api, headers } = await setup([])

    expect((await api.runs.post({ input: '' }, { headers })).status).toBe(422)
  })

  test("answers 404 for another user's run", async () => {
    const { db, api, headers } = await setup([{ content: 'Hi.' }])
    const { apiKey: otherKey } = await createUser(db, 'bruno')
    const created = await api.runs.post({ input: 'Hello' }, { headers })
    if (!created.data) {
      throw new Error(`POST /runs answered ${created.status}`)
    }

    const response = await api.runs({ id: created.data.id }).get({ headers: { authorization: `Bearer ${otherKey}` } })

    expect(response.status).toBe(404)
  })

  test('approves a paused run once and answers 409 to a second approval', async () => {
    const { db, user, api, headers } = await setup([])
    const task = await seedTask(db, user.id, 'Old task')
    const { provider } = scriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'delete_task', arguments: { task_id: task.id } }] },
      { content: 'Deleted.' },
    ])
    const app = treaty(createApp({ db, provider, tools: taskTools }))

    const paused = await app.runs.post({ input: 'Delete my old task' }, { headers })
    if (!paused.data) {
      throw new Error(`POST /runs answered ${paused.status}`)
    }
    const approved = await app.runs({ id: paused.data.id }).approval.post({ approved: true }, { headers })
    const again = await app.runs({ id: paused.data.id }).approval.post({ approved: true }, { headers })

    expect(paused.data.status).toBe('awaiting_approval')
    expect(approved.data && 'status' in approved.data ? approved.data.status : null).toBe('completed')
    expect(again.status).toBe(409)
  })
})
