import type { FullConfig } from "@playwright/test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Pool, type PoolClient } from "pg"

import playwrightConfig from "../playwright.config"

/**
 * The e2e specs share one lazily built database client (e2e/fixtures/db.ts, SCRUM-1594).
 * Playwright loads every spec in the runner, which runs no test: a client built at module
 * scope costs about 21 MB of heap there whether or not anything queries, and 35 of them were
 * 917 MB of the runner's heap.
 */
const built = jest.fn()
jest.mock("@prisma/client", () => ({
  PrismaClient: class {
    constructor() {
      built()
    }
    user = { count: async () => 7 }
    async $queryRaw() {
      return [this]
    }
  },
}))
const adapterOptions = jest.fn()
jest.mock("@prisma/adapter-pg", () => ({
  PrismaPg: class {
    constructor(options: unknown) {
      adapterOptions(options)
    }
  },
}))

jest.mock("next-auth/jwt", () => ({ encode: jest.fn() }))

const E2E = join(__dirname, "..", "e2e")

it("no file under e2e/ builds a PrismaClient at module scope", () => {
  const files = readdirSync(E2E, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))
  // A `new PrismaClient` on an unindented line, or on the line after an unindented declaration.
  const moduleScope = /^(?!\s).*\bnew\s+PrismaClient\b|^(?:export\s+)?(?:const|let|var)\s[^\n]*=\s*\n\s*new\s+PrismaClient\b/m
  const atTop = files.filter((f) => moduleScope.test(readFileSync(join(E2E, f), "utf8")))
  expect(atTop).toEqual([])
})

it("refuses to build without DATABASE_URL rather than reach another database", async () => {
  const saved = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  try {
    await jest.isolateModulesAsync(async () => {
      const { db } = await import("../e2e/fixtures/db")
      expect(() => db.user).toThrow(/DATABASE_URL/)
    })
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = saved
  }
  built.mockClear()
})

it("builds no client on import, on await or inspection, one on first use, and $disconnect builds none", async () => {
  const { db } = await import("../e2e/fixtures/db")
  expect(built).not.toHaveBeenCalled()
  expect(await Promise.resolve(db)).toBe(db)
  expect(built).not.toHaveBeenCalled()
  expect(String(Object.prototype.toString.call(db))).toBe("[object Object]")
  expect(built).not.toHaveBeenCalled()
  await db.$disconnect()
  expect(built).not.toHaveBeenCalled()
  process.env.DATABASE_URL = "postgresql://e2e/test"
  expect(await db.user.count()).toBe(7)
  // One connection, and a wait for it that ends.
  const [[pool]] = adapterOptions.mock.calls as [[Pool]]
  expect(pool).toBeInstanceOf(Pool)
  expect(pool.options).toMatchObject({ connectionString: "postgresql://e2e/test", max: 1, connectionTimeoutMillis: 20_000 })
  const [self] = (await db.$queryRaw``) as unknown[]
  expect(self).toBeDefined()
  expect(built).toHaveBeenCalledTimes(1)
})

describe("when the one connection is never free, the error names the fixture and the wait", () => {
  const PG_TIMEOUT = "timeout exceeded when trying to connect"
  const NAMED = /^e2e\/fixtures\/db: no connection within 20 s from the specs' one-connection pool; an earlier test in this worker still holds it/

  async function specPool(): Promise<Pool> {
    adapterOptions.mockClear()
    process.env.DATABASE_URL = "postgresql://e2e/test"
    await jest.isolateModulesAsync(async () => {
      const { db } = await import("../e2e/fixtures/db")
      void db.user
    })
    return (adapterOptions.mock.calls as [[Pool]])[0][0]
  }
  // isolateModules loads its own copy of pg, so stub the Pool the fixture's class extends.
  const pgConnect = (pool: Pool) => jest.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(pool)) as Pool, "connect")
  afterEach(() => jest.restoreAllMocks())

  it("pg-pool still says the message the fixture renames (an upgrade that rewords it would stop the rename)", () => {
    expect(readFileSync(require.resolve("pg-pool"), "utf8")).toContain(`new Error('${PG_TIMEOUT}')`)
  })

  it("on a promise acquire, keeping pg's error as the cause", async () => {
    const pool = await specPool()
    const timeout = new Error(PG_TIMEOUT)
    pgConnect(pool).mockImplementation((() => Promise.reject(timeout)) as Pool["connect"])
    const err = await pool.connect().catch((e: Error) => e)
    expect((err as Error).message).toMatch(NAMED)
    expect((err as Error).cause).toBe(timeout)
  })

  it("on a callback acquire, the form pg's own query() uses", async () => {
    const pool = await specPool()
    pgConnect(pool).mockImplementation(((cb: (e: Error) => void) => cb(new Error(PG_TIMEOUT))) as Pool["connect"])
    const err = await new Promise<Error | undefined>((resolve) => pool.connect((e) => resolve(e)))
    expect(err?.message).toMatch(NAMED)
  })

  it("and passes every other error, and a connection, through unchanged", async () => {
    const pool = await specPool()
    const refused = new Error("connect ECONNREFUSED 127.0.0.1:5432")
    pgConnect(pool).mockImplementation((() => Promise.reject(refused)) as Pool["connect"])
    await expect(pool.connect()).rejects.toBe(refused)
    const client = {} as PoolClient
    const done = jest.fn()
    pgConnect(pool).mockImplementation(((cb: (e: undefined, c: PoolClient, d: () => void) => void) => cb(undefined, client, done)) as Pool["connect"])
    const got = await new Promise<[PoolClient | undefined, unknown]>((resolve) => pool.connect((_e, c, d) => resolve([c, d])))
    // The release must reach pg: with one connection, a lost one holds the pool for every later query.
    expect(got).toEqual([client, done])
  })

  it("fails the run in global teardown, though the retry's new worker gets a connection and passes", async () => {
    const saved = { ...process.env }
    const outputDir = join(mkdtempSync(join(tmpdir(), "e2e-pool-")), "test-results")
    try {
      // Global setup stops at the missing secret, after the marker's two lines.
      delete process.env.NEXTAUTH_SECRET
      const { default: setup } = await import("../e2e/global-setup")
      const runSetup = () => expect(setup({ projects: [{ outputDir }] } as unknown as FullConfig)).rejects.toThrow(/NEXTAUTH_SECRET/)
      const { default: teardown } = (await import(join(E2E, "..", String(playwrightConfig.globalTeardown)))) as { default: () => void }
      await runSetup()
      expect(teardown).not.toThrow()

      const pool = await specPool()
      pgConnect(pool).mockImplementation((() => Promise.reject(new Error("connect ECONNREFUSED"))) as Pool["connect"])
      await pool.connect().catch(() => {})
      expect(teardown).not.toThrow()
      pgConnect(pool).mockImplementation((() => Promise.reject(new Error(PG_TIMEOUT))) as Pool["connect"])
      await pool.connect().catch(() => {})
      expect(teardown).toThrow(NAMED)

      // The next local run starts clean.
      const [marker] = readdirSync(outputDir)
      expect(marker).toBeDefined()
      await runSetup()
      expect(existsSync(join(outputDir, marker))).toBe(false)
      expect(teardown).not.toThrow()
    } finally {
      process.env = saved
      rmSync(join(outputDir, ".."), { recursive: true, force: true })
    }
  })
})
