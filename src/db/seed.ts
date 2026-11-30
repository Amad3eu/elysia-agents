import { createUser } from '../auth'
import { connect } from './client'

const databaseUrl = Bun.env.DATABASE_URL
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set (see .env.example)')
}

const db = connect(databaseUrl)
const { user, apiKey } = await createUser(db, Bun.argv[2] ?? 'demo')
await db.$client.close()

// A chave aparece uma vez só: o banco guarda apenas o hash dela.
console.log(`user ${user.name} (${user.id})`)
console.log(`api key: ${apiKey}`)
