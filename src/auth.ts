import { eq } from 'drizzle-orm'
import type { Db } from './db/client'
import { users } from './db/schema'

export function hashApiKey(apiKey: string): string {
  return new Bun.CryptoHasher('sha256').update(apiKey).digest('hex')
}

export function generateApiKey(): string {
  return `ea_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex')}`
}

export async function createUser(db: Db, name: string) {
  const apiKey = generateApiKey()
  const [user] = await db.insert(users).values({ name, apiKeyHash: hashApiKey(apiKey) }).returning()
  if (!user) {
    throw new Error('user was not created')
  }
  // A chave só existe aqui, em texto claro: quem chamou precisa guardar, porque o banco não guarda.
  return { user, apiKey }
}

export async function findUserByApiKey(db: Db, apiKey: string) {
  const [user] = await db.select().from(users).where(eq(users.apiKeyHash, hashApiKey(apiKey))).limit(1)
  return user ?? null
}
