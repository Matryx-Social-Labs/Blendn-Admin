import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Pool, type PoolClient } from "pg"

let client: PrismaClient | undefined
const ACQUIRE_TIMEOUT_MS = 20_000
const PG_ACQUIRE_TIMEOUT = "timeout exceeded when trying to connect"

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void

const named = (err: Error): Error => {
  if (err.message !== PG_ACQUIRE_TIMEOUT) return err
  const message =
    `e2e/fixtures/db: no connection within ${ACQUIRE_TIMEOUT_MS / 1000} s from the specs' one-connection pool; ` +
    "an earlier test in this worker still holds it (a transaction or query it never ended)"
  // Read by e2e/global-teardown.ts, which fails the run: the retry passes in a new worker, where nothing holds it.
  // Limit: a test that gives up on its query before the 20 s (a 10 s expect.poll, say) leaves no file.
  const marker = process.env.E2E_POOL_TIMEOUT_FILE
  if (marker) {
    mkdirSync(dirname(marker), { recursive: true })
    appendFileSync(marker, `${message}\n`)
  }
  return new Error(message, { cause: err })
}

/**
 * pg's own acquire timeout names neither this fixture nor the one connection: a held connection
 * failed the next query with "timeout exceeded when trying to connect" alone (control run 50679462038).
 * pg's `query` acquires through `this.connect(callback)`, so both forms pass here.
 */
class SpecPool extends Pool {
  connect(): Promise<PoolClient>
  connect(callback: ConnectCallback): void
  connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (!callback) return super.connect().catch((err: Error) => Promise.reject(named(err)))
    super.connect((err, client, done) => callback(err && named(err), client, done))
  }
}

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
    // A spec left holding the one connection makes the next one fail after the wait, saying so (SpecPool), not hang.
    // Unset, pg would fall back to PG* variables or localhost: another database, not an error.
    if (!client && !process.env.DATABASE_URL) throw new Error("e2e/fixtures/db: DATABASE_URL is not set")
    client ??= new PrismaClient({
      adapter: new PrismaPg(new SpecPool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: ACQUIRE_TIMEOUT_MS })),
    })
    const value = Reflect.get(client, prop, client)
    return typeof value === "function" ? value.bind(client) : value
  },
})
