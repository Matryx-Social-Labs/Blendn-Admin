import { lockPair } from "@/lib/friends"

import { db } from "./helpers"

/** Resolves once a query is queued behind an advisory lock that somebody else holds. */
async function untilQueuedOnTheLock() {
  for (let i = 0; i < 100; i++) {
    const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
    if (Number(n) > 0) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error("nothing ever queued on the pair's lock: the operation does not take it")
}

/** True once a query in this database waits for a row that another transaction holds; false if `finished()` is true first. */
export async function untilQueuedOnARow(finished: () => boolean = () => false): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (finished()) return false
    const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`
    if (Number(n) > 0) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error("nothing ever waited for the row")
}

/** Resolves once `n` queries in this database wait for a lock of any kind, or `finished()` is true. */
export async function untilWaiting(n: number, finished: () => boolean = () => false): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (finished()) return
    const [{ waiting }] = await db.$queryRaw<{ waiting: bigint }[]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (Number(waiting) >= n) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`fewer than ${n} queries ever waited`)
}

/**
 * Hold the pair's lock — the one an unmatch, a block, a request and an accept
 * all take — start `operation`, wait until it is really queued behind it (read
 * from `pg_locks`, not a guess at a delay, so the work after the lock is what
 * runs), do `whileHeld` (what the other person did in that moment), release.
 */
export async function raceTheLock<T>(
  a: { id: string },
  b: { id: string },
  operation: () => Promise<T>,
  whileHeld: () => Promise<unknown> = async () => {}
): Promise<T> {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let locked!: () => void
  const lockTaken = new Promise<void>((r) => (locked = r))
  const holder = db.$transaction(
    async (tx) => {
      await lockPair(tx, a.id, b.id)
      locked()
      await held
    },
    { timeout: 20_000 }
  )
  await lockTaken
  const pending = operation()
  try {
    await untilQueuedOnTheLock()
    await whileHeld()
  } finally {
    release()
    await holder
  }
  return pending
}
