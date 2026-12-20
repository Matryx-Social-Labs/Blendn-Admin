import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"

let client: PrismaClient | undefined
const ACQUIRE_TIMEOUT_MS = 20_000

/**
 * The specs' one database client, built on first use (SCRUM-1594).
 *
 * Playwright loads every spec file in the runner to collect its tests, and again in the worker.
 * Each spec built its own client at module scope, about 21 MB of heap apiece: 35 of them held
 * about 900 MB in a runner that never queries, and the same again in the worker. Built lazily
 * and shared, the runner builds none and the worker one.
 *
 * `$disconnect` is a no-op: every spec's `afterAll` calls it, and the next spec in the worker
 * uses the same client. The worker's exit closes the connection. One connection: the specs query
 * one after another (measured: peak connections were 21 with a cap of one per spec and 21 without).
 */
export const db = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    // Not a thenable, and inspecting it builds nothing.
    if (typeof prop === "symbol" || prop === "then") return undefined
    if (prop === "$disconnect") return async () => {}
    // A spec left holding the one connection makes the next one fail here, naming the wait, not hang.
    // Unset, pg would fall back to PG* variables or localhost: another database, not an error.
    if (!client && !process.env.DATABASE_URL) throw new Error("e2e/fixtures/db: DATABASE_URL is not set")
    client ??= new PrismaClient({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: ACQUIRE_TIMEOUT_MS }),
    })
    const value = Reflect.get(client, prop, client)
    return typeof value === "function" ? value.bind(client) : value
  },
})
