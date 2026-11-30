import { date, index, integer, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import type { ChatMessage, ToolCall } from '../agent/types'

export const taskStatus = pgEnum('task_status', ['todo', 'doing', 'done'])
export const runStatus = pgEnum('run_status', ['running', 'awaiting_approval', 'completed', 'failed'])
export const stepKind = pgEnum('step_kind', ['model', 'tool'])

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  // Só o hash da chave fica no banco: quem ler o banco não ganha acesso à API.
  apiKeyHash: text('api_key_hash').notNull().unique(),
  createdAt: createdAt(),
})

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: taskStatus('status').notNull().default('todo'),
    dueDate: date('due_date'),
    createdAt: createdAt(),
  },
  (table) => [index('tasks_user_id_idx').on(table.userId)],
)

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    input: text('input').notNull(),
    status: runStatus('status').notNull().default('running'),
    output: text('output'),
    error: text('error'),
    // A conversa inteira fica salva: é o que deixa retomar a execução depois de uma aprovação,
    // mesmo que o processo tenha reiniciado no meio.
    messages: jsonb('messages').$type<ChatMessage[]>().notNull(),
    // Chamadas que o modelo pediu e ainda não rodaram. Quando a execução para esperando
    // aprovação, a primeira da fila é a que espera.
    pendingToolCalls: jsonb('pending_tool_calls').$type<ToolCall[]>().notNull().default([]),
    modelCalls: integer('model_calls').notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('agent_runs_user_id_idx').on(table.userId)],
)

// Trilha de auditoria: cada chamada ao modelo e cada ferramenta executada vira uma linha,
// com argumentos, resultado, erro, tempo e tokens.
export const agentSteps = pgTable(
  'agent_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    kind: stepKind('kind').notNull(),
    toolName: text('tool_name'),
    toolArgs: jsonb('tool_args'),
    toolResult: jsonb('tool_result'),
    content: text('content'),
    error: text('error'),
    latencyMs: integer('latency_ms').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('agent_steps_run_position_idx').on(table.runId, table.position)],
)
