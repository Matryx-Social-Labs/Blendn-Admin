import { Client } from "pg"

/*
 * One database per jest worker, each a copy of the migrated DATABASE_URL (SCRUM-1591).
 *
 * The suites ran one file at a time because they share a database: a suite's triggers (`refusingWrites`), counts and
 * fixed fixtures are only safe when nothing else writes. A copy per worker keeps that: every worker runs its files one
 * at a time against its own database, so N workers are N of the old serial runs side by side. The source is cloned
 * with `CREATE DATABASE … TEMPLATE`, so each copy has what `db:migrate` built (CHECKs, triggers, seeded rows), which a
 * `db push` would not. Roles are cluster-wide and shared, which `app-db-role.itest.ts` only reads.
 *
 * `globalSetup` runs once, before the workers start, so the variable it sets reaches each of them; `setupFiles` then
 * points DATABASE_URL at the worker's own copy before any module reads it.
 */
export const TEMPLATE_URL = "ITEST_TEMPLATE_DATABASE_URL"

export const workerDatabaseUrl = (templateUrl: string, workerId: string): string => {
  const url = new URL(templateUrl)
  url.pathname = `${url.pathname}_w${workerId}`
  return url.toString()
}

export default async function createWorkerDatabases(globalConfig: { maxWorkers: number }): Promise<void> {
  const templateUrl = process.env.DATABASE_URL
  if (!templateUrl) throw new Error("DATABASE_URL is not set: the integration suites need a migrated database")
  process.env[TEMPLATE_URL] = templateUrl
  const template = new URL(templateUrl).pathname.slice(1)
  // From the maintenance database: a template is copied only while nobody, this setup included, is connected to it.
  const maintenance = new URL(templateUrl)
  maintenance.pathname = "/postgres"
  const client = new Client({ connectionString: maintenance.toString() })
  await client.connect()
  try {
    // A copy takes the template's objects but not its own row in pg_database, so not the migration's
    // `REVOKE TEMPORARY ON DATABASE … FROM PUBLIC`: replay the template's database privileges onto each copy.
    const { rows: acl } = await client.query<{ grantee: string; privilege: string }>(
      `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS grantee, a.privilege_type AS privilege
         FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE d.datname = $1`,
      [template]
    )
    // NULL is the default privileges, which a new database has too; an empty list is none at all, and is replayed.
    const { rows: [{ defaults }] } = await client.query<{ defaults: boolean }>(
      "SELECT datacl IS NULL AS defaults FROM pg_database WHERE datname = $1",
      [template]
    )
    for (let id = 1; id <= globalConfig.maxWorkers; id++) {
      const name = new URL(workerDatabaseUrl(templateUrl, String(id))).pathname.slice(1)
      await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      await client.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`)
      if (!defaults) await client.query(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC, CURRENT_USER`)
      for (const { grantee, privilege } of acl) await client.query(`GRANT ${privilege} ON DATABASE "${name}" TO ${grantee}`)
    }
  } finally {
    await client.end()
  }
}
