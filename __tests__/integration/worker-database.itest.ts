import { Client } from "pg"
import { TEMPLATE_URL, workerDatabaseUrl } from "./worker-databases"

/*
 * Each jest worker runs on its own copy of the migrated database (worker-databases.ts, SCRUM-1591). Were the copy not
 * applied, every worker would write to one database, and the suites that need one writer at a time would fail now and
 * then rather than here.
 */
it("runs on this worker's own copy, not the template, and the copy is migrated", async () => {
  const template = new URL(process.env[TEMPLATE_URL]!).pathname.slice(1)
  const expected = new URL(workerDatabaseUrl(process.env[TEMPLATE_URL]!, process.env.JEST_WORKER_ID ?? "1")).pathname.slice(1)
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    const { rows: [row] } = await client.query<{ db: string; seeded: number }>(
      "SELECT current_database() AS db, (SELECT count(*)::int FROM markets) AS seeded"
    )
    expect(row.db).toBe(expected)
    expect(row.db).not.toBe(template)
    // Rows only the migrations write (a `db push` database has no markets).
    expect(row.seeded).toBeGreaterThan(0)
  } finally {
    await client.end()
  }
})
