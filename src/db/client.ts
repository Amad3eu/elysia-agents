import { SQL } from 'bun'
import { drizzle } from 'drizzle-orm/bun-sql'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import * as schema from './schema'

// O código depende deste tipo, não de um driver: a produção usa o cliente SQL nativo do Bun
// e os testes usam o PGlite (Postgres em memória), com o mesmo esquema e as mesmas migrations.
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>

export function connect(databaseUrl: string) {
  return drizzle({ client: new SQL(databaseUrl), schema })
}
