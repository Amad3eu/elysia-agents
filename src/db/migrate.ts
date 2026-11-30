import { migrate } from 'drizzle-orm/bun-sql/migrator'
import { connect } from './client'

const databaseUrl = Bun.env.DATABASE_URL
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set (see .env.example)')
}

const db = connect(databaseUrl)
await migrate(db, { migrationsFolder: 'drizzle' })
await db.$client.close()
console.log('migrations applied')
