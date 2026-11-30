import { and, asc, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../db/client'
import { tasks, taskStatus } from '../db/schema'

export type ToolContext = { db: Db; userId: string }

export type ToolOutcome = { ok: true; result: unknown } | { ok: false; error: string }

export interface AgentTool {
  name: string
  description: string
  requiresApproval: boolean
  parameters: Record<string, unknown>
  execute(rawArgs: unknown, context: ToolContext): Promise<ToolOutcome>
}

// Erro de regra de negócio: volta para o modelo como resultado da ferramenta, para ele
// corrigir o pedido. Qualquer outro erro (banco fora do ar, bug) derruba a execução, porque
// esconder isso do operador seria pior do que parar.
export class ToolError extends Error {}

export function defineTool<Schema extends z.ZodType>(definition: {
  name: string
  description: string
  schema: Schema
  requiresApproval?: boolean
  run(args: z.infer<Schema>, context: ToolContext): Promise<unknown>
}): AgentTool {
  // O JSON Schema que o modelo lê sai do mesmo schema que valida a resposta dele:
  // a descrição e a validação não têm como divergir.
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(definition.schema)

  return {
    name: definition.name,
    description: definition.description,
    requiresApproval: definition.requiresApproval ?? false,
    parameters,
    async execute(rawArgs, context) {
      const parsed = definition.schema.safeParse(rawArgs)
      if (!parsed.success) {
        return { ok: false, error: `invalid arguments: ${z.prettifyError(parsed.error)}` }
      }
      try {
        return { ok: true, result: await definition.run(parsed.data, context) }
      } catch (error) {
        if (error instanceof ToolError) {
          return { ok: false, error: error.message }
        }
        throw error
      }
    },
  }
}

const taskColumns = { id: tasks.id, title: tasks.title, status: tasks.status, dueDate: tasks.dueDate }
const statusSchema = z.enum(taskStatus.enumValues)

// Toda consulta filtra por context.userId. O modelo escolhe os argumentos, mas nunca o dono:
// um id de tarefa de outra pessoa cai no mesmo "not found" de um id que não existe.
export const taskTools: readonly AgentTool[] = [
  defineTool({
    name: 'list_tasks',
    description: "Lists the user's tasks, optionally filtered by status. Use it to find task ids.",
    schema: z.object({ status: statusSchema.optional() }),
    async run({ status }, { db, userId }) {
      return db
        .select(taskColumns)
        .from(tasks)
        .where(and(eq(tasks.userId, userId), status ? eq(tasks.status, status) : undefined))
        .orderBy(asc(tasks.createdAt))
        .limit(50)
    },
  }),
  defineTool({
    name: 'create_task',
    description: 'Creates a task for the user. due_date uses the YYYY-MM-DD format.',
    schema: z.object({
      title: z.string().trim().min(1).max(200),
      due_date: z.iso.date().optional(),
    }),
    async run({ title, due_date }, { db, userId }) {
      const [task] = await db
        .insert(tasks)
        .values({ userId, title, dueDate: due_date ?? null })
        .returning(taskColumns)
      return task
    },
  }),
  defineTool({
    name: 'update_task_status',
    description: 'Moves a task to another status. Call list_tasks first if you do not know the id.',
    schema: z.object({ task_id: z.uuid(), status: statusSchema }),
    async run({ task_id, status }, { db, userId }) {
      const [task] = await db
        .update(tasks)
        .set({ status })
        .where(and(eq(tasks.id, task_id), eq(tasks.userId, userId)))
        .returning(taskColumns)
      if (!task) {
        throw new ToolError('task not found')
      }
      return task
    },
  }),
  defineTool({
    name: 'delete_task',
    description: 'Deletes a task. The user must approve it, so the run pauses until they answer.',
    schema: z.object({ task_id: z.uuid() }),
    requiresApproval: true,
    async run({ task_id }, { db, userId }) {
      const [task] = await db
        .delete(tasks)
        .where(and(eq(tasks.id, task_id), eq(tasks.userId, userId)))
        .returning(taskColumns)
      if (!task) {
        throw new ToolError('task not found')
      }
      return { deleted: task }
    },
  }),
]
