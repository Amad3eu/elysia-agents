import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { type AgentDeps, resolveApproval, startRun } from '../src/agent/runner'
import { type ScriptedTurn, scriptedProvider } from '../src/agent/scripted'
import { taskTools } from '../src/agent/tools'
import { createUser } from '../src/auth'
import { tasks } from '../src/db/schema'
import { freshDb, seedTask } from './helpers'

async function setup(turns: Array<ScriptedTurn | Error>, options: Partial<AgentDeps> = {}) {
  const db = await freshDb()
  const { user } = await createUser(db, 'ana')
  const { provider, requests } = scriptedProvider(turns)
  const deps: AgentDeps = { db, provider, tools: taskTools, now: () => new Date('2026-11-30T12:00:00Z'), ...options }
  return { db, user, deps, requests }
}

describe('agent loop', () => {
  test('runs the tool the model asks for and returns the final answer', async () => {
    const { db, user, deps, requests } = await setup([
      { toolCalls: [{ id: 'c1', name: 'create_task', arguments: { title: 'Pay the invoice', due_date: '2026-12-05' } }] },
      { content: 'Done, it is due on 2026-12-05.' },
    ])

    const run = await startRun(deps, user.id, 'Remind me to pay the invoice on Dec 5')

    expect(run.status).toBe('completed')
    expect(run.output).toBe('Done, it is due on 2026-12-05.')
    expect(run.steps.map((step) => [step.kind, step.toolName])).toEqual([
      ['model', null],
      ['tool', 'create_task'],
      ['model', null],
    ])
    expect(run.usage).toEqual({ modelCalls: 2, inputTokens: 20, outputTokens: 10 })
    const saved = await db.select().from(tasks).where(eq(tasks.userId, user.id))
    expect(saved.map((task) => [task.title, task.dueDate])).toEqual([['Pay the invoice', '2026-12-05']])
    expect(requests[0]?.[0]?.content).toContain('Today is 2026-11-30')
    expect(requests[1]?.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'c1' })
  })

  test("never touches another user's task, even with its real id", async () => {
    const { db, user, deps } = await setup([])
    const { user: bruno } = await createUser(db, 'bruno')
    const brunosTask = await seedTask(db, bruno.id, 'Private')
    const { provider } = scriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'update_task_status', arguments: { task_id: brunosTask.id, status: 'done' } }] },
      { content: 'I could not find that task.' },
    ])

    const run = await startRun({ ...deps, provider }, user.id, `Mark ${brunosTask.id} as done`)

    expect(run.steps[1]).toMatchObject({ toolName: 'update_task_status', error: 'task not found' })
    const [after] = await db.select().from(tasks).where(eq(tasks.id, brunosTask.id))
    expect(after?.status).toBe('todo')
  })

  test('sends invalid arguments back to the model instead of failing the run', async () => {
    const { db, user, deps, requests } = await setup([
      { toolCalls: [{ id: 'c1', name: 'create_task', arguments: { title: '' } }] },
      { content: 'What should the task be called?' },
    ])

    const run = await startRun(deps, user.id, 'Create a task')

    expect(run.status).toBe('completed')
    expect(run.steps[1]?.error).toContain('invalid arguments')
    expect(requests[1]?.at(-1)?.content).toContain('invalid arguments')
    expect(await db.select().from(tasks)).toHaveLength(0)
  })

  test('reports an unknown tool and malformed JSON, then keeps going', async () => {
    const { user, deps } = await setup([
      {
        toolCalls: [
          { id: 'c1', name: 'drop_database', arguments: {} },
          { id: 'c2', name: 'list_tasks', arguments: '{not json' },
        ],
      },
      { content: 'Sorry, something went wrong with my tools.' },
    ])

    const run = await startRun(deps, user.id, 'List my tasks')

    expect(run.status).toBe('completed')
    expect(run.steps.filter((step) => step.kind === 'tool').map((step) => step.error)).toEqual([
      'unknown tool: drop_database',
      'arguments are not valid JSON',
    ])
  })

  test('stops a model that never gives a final answer', async () => {
    const looping = Array.from({ length: 5 }, (_, index) => ({
      toolCalls: [{ id: `c${index}`, name: 'list_tasks', arguments: {} }],
    }))
    const { user, deps, requests } = await setup(looping, { maxModelCalls: 2 })

    const run = await startRun(deps, user.id, 'List my tasks')

    expect(run.status).toBe('failed')
    expect(run.error).toContain('2 model calls')
    expect(requests).toHaveLength(2)
  })

  test('records a provider failure and fails the run', async () => {
    const { user, deps } = await setup([new Error('rate limited')])

    const run = await startRun(deps, user.id, 'List my tasks')

    expect(run.status).toBe('failed')
    expect(run.error).toBe('model call failed: rate limited')
    expect(run.steps).toEqual([expect.objectContaining({ kind: 'model', error: 'rate limited' })])
  })
})

describe('human approval', () => {
  async function pausedDelete() {
    const context = await setup([])
    const task = await seedTask(context.db, context.user.id, 'Old task')
    const { provider, requests } = scriptedProvider([
      { toolCalls: [{ id: 'c1', name: 'delete_task', arguments: { task_id: task.id } }] },
      { content: 'Answered.' },
    ])
    const deps = { ...context.deps, provider }
    const run = await startRun(deps, context.user.id, 'Delete my old task')
    const taskExists = async () => (await context.db.select().from(tasks).where(eq(tasks.id, task.id))).length === 1
    return { ...context, deps, requests, run, task, taskExists }
  }

  test('pauses before delete_task and runs it once approved', async () => {
    const { deps, user, run, task, taskExists } = await pausedDelete()

    expect(run.status).toBe('awaiting_approval')
    expect(run.pendingApproval).toEqual({ toolCallId: 'c1', tool: 'delete_task', arguments: { task_id: task.id } })
    expect(await taskExists()).toBe(true)

    const result = await resolveApproval(deps, user.id, run.id, true)

    expect(result.kind === 'resolved' && result.run.status).toBe('completed')
    expect(await taskExists()).toBe(false)
  })

  test('a rejection keeps the task and lets the model answer', async () => {
    const { deps, user, run, requests, taskExists } = await pausedDelete()

    const result = await resolveApproval(deps, user.id, run.id, false)

    expect(result.kind === 'resolved' && result.run.status).toBe('completed')
    expect(await taskExists()).toBe(true)
    expect(requests[1]?.at(-1)?.content).toContain('rejected')
  })

  test('two answers at the same time execute the tool once', async () => {
    const { db, deps, user, run } = await pausedDelete()
    const { user: bruno } = await createUser(db, 'bruno')

    const answers = await Promise.all([
      resolveApproval(deps, user.id, run.id, true),
      resolveApproval(deps, user.id, run.id, true),
    ])

    expect(answers.map((answer) => answer.kind).sort()).toEqual(['not_awaiting_approval', 'resolved'])
    expect((await resolveApproval(deps, bruno.id, run.id, true)).kind).toBe('not_found')
  })

  test('an approval does not carry over to a new call that reuses the id', async () => {
    const { db, user, deps } = await setup([])
    const first = await seedTask(db, user.id, 'First')
    const second = await seedTask(db, user.id, 'Second')
    // Alguns provedores numeram as chamadas de cada turno a partir de zero.
    const { provider } = scriptedProvider([
      { toolCalls: [{ id: 'call_0', name: 'delete_task', arguments: { task_id: first.id } }] },
      { toolCalls: [{ id: 'call_0', name: 'delete_task', arguments: { task_id: second.id } }] },
      { content: 'Both deleted.' },
    ])
    const run = await startRun({ ...deps, provider }, user.id, 'Delete both tasks')

    const result = await resolveApproval({ ...deps, provider }, user.id, run.id, true)

    expect(result.kind === 'resolved' && result.run.status).toBe('awaiting_approval')
    const remaining = await db.select().from(tasks)
    expect(remaining.map((task) => task.title)).toEqual(['Second'])
  })
})
