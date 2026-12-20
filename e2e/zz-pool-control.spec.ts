// DO NOT MERGE (ci/03 control for seville, SCRUM-1594): what the shared client's 20 s acquire timeout does
// when it fires. Test A leaves an interactive transaction holding the one connection, as a leaking spec
// would; test B, next in the same worker, asks for a connection. Read B's error, its seconds, and what
// Playwright's retry of B does (a new worker, where A does not run again).
import { test } from "@playwright/test"
import { db } from "./fixtures/db"

test("CONTROL A: leaves the one connection held for 30 s", async () => {
  void db
    .$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_sleep(30)`
      },
      { timeout: 60_000 }
    )
    .catch((e: unknown) => console.log(`[pool-control] A's transaction ended: ${String(e).slice(0, 300)}`))
  await new Promise((r) => setTimeout(r, 500))
})

test("CONTROL B: asks for a connection while A holds it", async () => {
  const info = test.info()
  const t0 = Date.now()
  try {
    const n = await db.user.count()
    console.log(`[pool-control] retry ${info.retry}: B got a connection after ${Date.now() - t0} ms (count ${n})`)
  } catch (e) {
    console.log(`[pool-control] retry ${info.retry}: B failed after ${Date.now() - t0} ms: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)
    throw e
  }
})
