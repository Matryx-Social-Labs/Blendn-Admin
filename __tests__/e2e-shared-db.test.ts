import { readdirSync, readFileSync } from "fs"
import { join } from "path"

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
jest.mock("@prisma/adapter-pg", () => ({ PrismaPg: class {} }))

const E2E = join(__dirname, "..", "e2e")

it("no file under e2e/ builds a PrismaClient at module scope", () => {
  const files = readdirSync(E2E, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))
  // A `new PrismaClient` on an unindented line, or on the line after an unindented declaration.
  const moduleScope = /^(?!\s).*\bnew\s+PrismaClient\b|^(?:export\s+)?(?:const|let|var)\s[^\n]*=\s*\n\s*new\s+PrismaClient\b/m
  const atTop = files.filter((f) => moduleScope.test(readFileSync(join(E2E, f), "utf8")))
  expect(atTop).toEqual([])
})

it("builds no client on import, on await or inspection, one on first use, and $disconnect builds none", async () => {
  const { db } = await import("../e2e/fixtures/db")
  expect(built).not.toHaveBeenCalled()
  expect(await Promise.resolve(db)).toBe(db)
  expect(String(Object.prototype.toString.call(db))).toBe("[object Object]")
  await db.$disconnect()
  expect(built).not.toHaveBeenCalled()
  expect(await db.user.count()).toBe(7)
  const [self] = (await db.$queryRaw``) as unknown[]
  expect(self).toBeDefined()
  expect(built).toHaveBeenCalledTimes(1)
})
