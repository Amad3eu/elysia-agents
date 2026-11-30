import { and, asc, count, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { agentRuns, agentSteps } from '../db/schema'
import type { AgentTool, ToolContext, ToolOutcome } from './tools'
import type { LlmProvider, ModelTurn, ToolCall } from './types'

export type AgentDeps = {
  db: Db
  provider: LlmProvider
  tools: readonly AgentTool[]
  // Teto de chamadas ao modelo por execução: um modelo em loop chamando ferramentas
  // não consome tokens sem fim.
  maxModelCalls?: number
  now?: () => Date
}

type Run = typeof agentRuns.$inferSelect
type RunUpdate = Partial<typeof agentRuns.$inferInsert>
type StepInsert = Omit<typeof agentSteps.$inferInsert, 'runId' | 'position'>

export type ApprovalResult =
  | { kind: 'resolved'; run: RunView }
  | { kind: 'not_found' }
  | { kind: 'not_awaiting_approval' }

const DEFAULT_MAX_MODEL_CALLS = 8

function systemPrompt(today: string): string {
  return [
    "You manage the user's task list through the tools you were given.",
    `Today is ${today}.`,
    'Read the data with the tools before answering and never invent a task id.',
    "Deleting a task needs the user's approval: call delete_task and the system will ask them.",
  ].join(' ')
}

// shortcut: a execução roda dentro da requisição HTTP; com execuções longas ou muitas
// ao mesmo tempo, mover para uma fila e responder 202 com o id.
export async function startRun(deps: AgentDeps, userId: string, input: string): Promise<RunView> {
  const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10)
  const [run] = await deps.db
    .insert(agentRuns)
    .values({
      userId,
      input,
      messages: [
        { role: 'system', content: systemPrompt(today) },
        { role: 'user', content: input },
      ],
    })
    .returning()
  if (!run) {
    throw new Error('run was not created')
  }

  await advance(deps, run, 0)
  return loadRun(deps.db, userId, run.id)
}

export async function resolveApproval(
  deps: AgentDeps,
  userId: string,
  runId: string,
  approved: boolean,
): Promise<ApprovalResult> {
  // A troca de status só acontece se a execução ainda estiver esperando. Duas respostas
  // ao mesmo tempo não executam a ferramenta duas vezes: só uma consegue fazer esta troca.
  const [run] = await deps.db
    .update(agentRuns)
    .set({ status: 'running', updatedAt: new Date() })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.status, 'awaiting_approval')))
    .returning()

  if (!run) {
    const existing = await getRun(deps.db, userId, runId)
    return existing ? { kind: 'not_awaiting_approval' } : { kind: 'not_found' }
  }

  const [stepTotal] = await deps.db.select({ value: count() }).from(agentSteps).where(eq(agentSteps.runId, run.id))
  const [waiting, ...rest] = run.pendingToolCalls
  let position = stepTotal?.value ?? 0

  if (waiting && !approved) {
    // Recusa não encerra a execução: o modelo recebe a recusa como resultado da
    // ferramenta e responde ao usuário levando isso em conta.
    await deps.db.insert(agentSteps).values({
      runId: run.id,
      position: position++,
      kind: 'tool',
      toolName: waiting.name,
      toolArgs: readableArguments(waiting.arguments),
      error: 'rejected by the user',
      latencyMs: 0,
    })
    run.messages.push({
      role: 'tool',
      toolCallId: waiting.id,
      content: JSON.stringify({ error: 'The user rejected this action.' }),
    })
    run.pendingToolCalls = rest
  }

  await advance(deps, run, position, approved ? waiting?.id : undefined)
  return { kind: 'resolved', run: await loadRun(deps.db, userId, run.id) }
}

async function advance(deps: AgentDeps, run: Run, firstPosition: number, approvedCallId?: string): Promise<void> {
  const { db, provider, tools } = deps
  const maxModelCalls = deps.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS
  const toolSpecs = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  const context: ToolContext = { db, userId: run.userId }

  const state = {
    messages: [...run.messages],
    pending: [...run.pendingToolCalls],
    modelCalls: run.modelCalls,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
  }
  let position = firstPosition
  // A aprovação vale para uma chamada só, a primeira da fila. Alguns provedores repetem
  // ids de chamada entre turnos, e um delete_task novo com o mesmo id não pode herdar o "sim".
  let approvalLeft = approvedCallId

  // O estado vai para o banco a cada passo: se o processo cair no meio, o que já
  // aconteceu (inclusive o que a ferramenta mudou) continua registrado.
  const save = (fields: RunUpdate = {}) =>
    db
      .update(agentRuns)
      .set({
        messages: state.messages,
        pendingToolCalls: state.pending,
        modelCalls: state.modelCalls,
        inputTokens: state.inputTokens,
        outputTokens: state.outputTokens,
        updatedAt: new Date(),
        ...fields,
      })
      .where(eq(agentRuns.id, run.id))

  const record = (step: StepInsert) => db.insert(agentSteps).values({ ...step, runId: run.id, position: position++ })

  try {
    while (true) {
      for (let call = state.pending[0]; call; call = state.pending[0]) {
        const tool = tools.find((candidate) => candidate.name === call.name)
        const approvedNow = approvalLeft !== undefined && call.id === approvalLeft
        approvalLeft = undefined
        if (tool?.requiresApproval && !approvedNow) {
          await save({ status: 'awaiting_approval' })
          return
        }

        const startedAt = performance.now()
        const { args, outcome } = await runTool(tool, call, context)
        await record({
          kind: 'tool',
          toolName: call.name,
          toolArgs: args,
          toolResult: outcome.ok ? outcome.result : null,
          error: outcome.ok ? null : outcome.error,
          latencyMs: elapsedMs(startedAt),
        })
        state.messages.push({
          role: 'tool',
          toolCallId: call.id,
          content: JSON.stringify(outcome.ok ? outcome.result : { error: outcome.error }),
        })
        state.pending.shift()
        await save()
      }

      if (state.modelCalls >= maxModelCalls) {
        await save({ status: 'failed', error: `stopped after ${maxModelCalls} model calls without a final answer` })
        return
      }

      const startedAt = performance.now()
      let turn: ModelTurn
      try {
        turn = await provider.complete({ messages: state.messages, tools: toolSpecs })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await record({ kind: 'model', error: message, latencyMs: elapsedMs(startedAt) })
        await save({ status: 'failed', error: `model call failed: ${message}` })
        return
      }

      state.modelCalls += 1
      state.inputTokens += turn.usage.inputTokens
      state.outputTokens += turn.usage.outputTokens
      await record({
        kind: 'model',
        content: turn.content,
        latencyMs: elapsedMs(startedAt),
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
      })
      state.messages.push({
        role: 'assistant',
        content: turn.content,
        ...(turn.toolCalls.length > 0 ? { toolCalls: turn.toolCalls } : {}),
      })

      if (turn.toolCalls.length === 0) {
        await save({ status: 'completed', output: turn.content ?? '' })
        return
      }
      state.pending = [...turn.toolCalls]
      await save()
    }
  } catch (error) {
    // Erro inesperado (banco, bug numa ferramenta) marca a execução como falha antes de
    // subir, para ela não ficar "running" para sempre.
    await save({ status: 'failed', error: 'internal error' }).catch(() => undefined)
    throw error
  }
}

async function runTool(
  tool: AgentTool | undefined,
  call: ToolCall,
  context: ToolContext,
): Promise<{ args: unknown; outcome: ToolOutcome }> {
  if (!tool) {
    return { args: null, outcome: { ok: false, error: `unknown tool: ${call.name}` } }
  }
  const parsed = parseArguments(call.arguments)
  if (!parsed.valid) {
    return { args: call.arguments, outcome: { ok: false, error: 'arguments are not valid JSON' } }
  }
  return { args: parsed.value, outcome: await tool.execute(parsed.value, context) }
}

function parseArguments(raw: string): { valid: true; value: unknown } | { valid: false } {
  try {
    // Alguns modelos mandam "" quando a ferramenta não tem argumentos.
    return { valid: true, value: JSON.parse(raw.trim() === '' ? '{}' : raw) }
  } catch {
    return { valid: false }
  }
}

// Para exibir e auditar: o JSON quando ele é válido, o texto cru quando não é.
function readableArguments(raw: string): unknown {
  const parsed = parseArguments(raw)
  return parsed.valid ? parsed.value : raw
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt)
}

export async function getRun(db: Db, userId: string, runId: string) {
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1)
  if (!run) {
    return null
  }

  const steps = await db
    .select({
      position: agentSteps.position,
      kind: agentSteps.kind,
      toolName: agentSteps.toolName,
      toolArgs: agentSteps.toolArgs,
      toolResult: agentSteps.toolResult,
      content: agentSteps.content,
      error: agentSteps.error,
      latencyMs: agentSteps.latencyMs,
      inputTokens: agentSteps.inputTokens,
      outputTokens: agentSteps.outputTokens,
    })
    .from(agentSteps)
    .where(eq(agentSteps.runId, run.id))
    .orderBy(asc(agentSteps.position))

  const [waiting] = run.status === 'awaiting_approval' ? run.pendingToolCalls : []

  return {
    id: run.id,
    status: run.status,
    input: run.input,
    output: run.output,
    error: run.error,
    pendingApproval: waiting
      ? { toolCallId: waiting.id, tool: waiting.name, arguments: readableArguments(waiting.arguments) }
      : null,
    usage: { modelCalls: run.modelCalls, inputTokens: run.inputTokens, outputTokens: run.outputTokens },
    steps,
  }
}

export type RunView = NonNullable<Awaited<ReturnType<typeof getRun>>>

async function loadRun(db: Db, userId: string, runId: string): Promise<RunView> {
  const run = await getRun(db, userId, runId)
  if (!run) {
    throw new Error(`run ${runId} disappeared`)
  }
  return run
}
