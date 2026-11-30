import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import type { Db } from '../src/db/client'
import * as schema from '../src/db/schema'
import { tasks } from '../src/db/schema'

// Postgres de verdade, em memória (PGlite), com as mesmas migrations da produção: o teste
// pega erro de SQL, de enum e de constraint, que um banco falso deixaria passar.
export async function freshDb(): Promise<Db> {
  const db = drizzle({ client: new PGlite(), schema })
  await migrate(db, { migrationsFolder: 'drizzle' })
  return db
}

export async function seedTask(db: Db, userId: string, title: string) {
  const [task] = await db.insert(tasks).values({ userId, title }).returning()
  if (!task) {
    throw new Error('task was not created')
  }
  return task
}
