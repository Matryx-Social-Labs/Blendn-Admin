import { execFileSync } from "child_process"
import { readFileSync } from "fs"
import { join } from "path"

import { environmentRefusal } from "../scripts/test-accounts"

/**
 * The two seeds that fill one account with a life take that account from
 * SEED_ME_EMAIL and from nowhere else: with none given they stop before the
 * first query, and neither names a person (SCRUM-1641). Nor does either run
 * a query on a database that is not staging or local, whatever the mode (SCRUM-1694),
 * nor do the two that fill a database or a room (SCRUM-1741).
 */
const SCRIPTS = ["seed-blr-my-banter.ts", "seed-me-demo.ts"]
/** What a run that tried its first query says. */
const REACHED = /Can't reach database server/
const PASSWORD = "made-up-url-password"
const path = (script: string) => join(__dirname, "..", "scripts", script)

/** Runs it against a port nothing listens on: a run that got as far as a query would say so instead. No saved staging address is there to read. */
function run(script: string, email: string | undefined, environment = "staging", flag = "--apply", address = "127.0.0.1:1/none") {
  try {
    execFileSync("npx", ["tsx", path(script), flag], {
      cwd: join(__dirname, ".."),
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ./__tests__/support/saved-staging-url.mjs`,
        RAILWAY_ENVIRONMENT_NAME: environment,
        DATABASE_URL: `postgresql://u:${PASSWORD}@${address}`,
        SEED_ME_EMAIL: email,
        SEED_ROOM: "yes",
        SEED_ROOM_PASSWORD: "not-a-real-password",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    })
    return { status: 0, stdout: "", stderr: "" }
  } catch (error) {
    const e = error as { status: number; stdout: string; stderr: string }
    return { status: e.status, stdout: e.stdout, stderr: e.stderr }
  }
}

describe.each(SCRIPTS)("%s", (script) => {
  it.each([undefined, " "])("refuses to run without SEED_ME_EMAIL (%p), before it reaches the database", (email) => {
    const { status, stdout, stderr } = run(script, email)
    expect(status).toBe(1)
    expect(stderr).toContain("REFUSING: set SEED_ME_EMAIL to the account to seed")
    expect(stdout).not.toContain("database")
  }, 70_000)

  it("goes on to the database when it is given one", () => {
    const { status, stdout, stderr } = run(script, "someone@example.com")
    expect(status).toBe(1)
    expect(stdout).toContain("database")
    expect(stderr).toContain("Can't reach database server")
  }, 70_000)

  // "--dry-run" is no flag of theirs: any run without --apply is one.
  it.each(["--dry-run", "--apply", "--undo"])("refuses a database that is not staging or local (%s), before the first query", (flag) => {
    const { status, stderr } = run(script, "someone@example.com", "production", flag)
    expect(status).toBe(1)
    expect(stderr).toContain('REFUSING: Railway environment "production" is neither staging nor a local database.')
    expect(stderr).not.toContain("Can't reach database server")
  }, 70_000)

  it("holds no address but the example's", () => {
    const addresses = readFileSync(path(script), "utf8").match(/[\w.%+-]+@[\w-]+(\.[\w-]+)+/g) ?? []
    expect(addresses.filter((a) => !a.endsWith("@example.com"))).toEqual([])
  })
})

describe.each(["seed-volume.ts", "seed-room.ts"])("%s", (script) => {
  // "--seed" is no flag of theirs: any run without --clean writes.
  it.each(["--seed", "--clean"])("refuses a database that is not staging or local (%s), before the first query", (flag) => {
    const { status, stdout, stderr } = run(script, undefined, "production", flag)
    expect(status).toBe(1)
    expect(stderr).toContain('REFUSING: Railway environment "production" is neither staging nor a local database.')
    expect(stderr).toContain("set RAILWAY_ENVIRONMENT_NAME=staging")
    expect(stderr).not.toMatch(REACHED)
    expect(stdout + stderr).not.toContain(PASSWORD)
  }, 70_000)

  it("refuses a URL that names a second host when no environment is named, before the first query", () => {
    const { status, stdout, stderr } = run(script, undefined, "", "--seed", "127.0.0.1:1/none?host=127.0.0.1")
    expect(status).toBe(1)
    expect(stderr).toContain("REFUSING: 127.0.0.1, 127.0.0.1 is neither staging nor a local database.")
    expect(stderr).not.toMatch(REACHED)
    expect(stdout + stderr).not.toContain(PASSWORD)
  }, 70_000)

  it("names its target and goes on to the database on staging", () => {
    const { status, stdout, stderr } = run(script, undefined, "staging", "--seed")
    expect(status).toBe(1)
    expect(stdout).toContain("target: 127.0.0.1")
    expect(stderr).toMatch(REACHED)
    expect(stdout + stderr).not.toContain(PASSWORD)
  }, 70_000)

  it("does not print a DATABASE_URL it cannot read", () => {
    const { status, stdout, stderr } = run(script, undefined, "staging", "--seed", "127.0.0.1:no-port/none")
    expect(status).toBe(1)
    expect(stdout + stderr).not.toContain(PASSWORD)
    expect(stderr).toContain("REFUSING: (unparseable DATABASE_URL) is not the staging database saved on this machine.")
  }, 70_000)
})

describe("the shared environmentRefusal", () => {
  it("lets only a postgres URL through, on staging too", () => {
    for (const RAILWAY_ENVIRONMENT_NAME of [undefined, "staging"]) {
      for (const scheme of ["postgres", "postgresql"]) {
        expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME, DATABASE_URL: `${scheme}://u:p@localhost:5432/x` })).toBeNull()
      }
      for (const DATABASE_URL of [undefined, "", "http://localhost:5432/x", "http://localhost:5432/x?u=postgres://", `mysql://u:${PASSWORD}@localhost:5432/x`]) {
        expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME, DATABASE_URL })).toBe("DATABASE_URL must be a postgres:// or postgresql:// URL.")
      }
    }
  })

  it("reads every host the URL names", () => {
    const local = "postgresql://u:p@localhost:5432/x"
    expect(environmentRefusal({ DATABASE_URL: local })).toBeNull()
    expect(environmentRefusal({ DATABASE_URL: `${local}?host=db.example.com` })).toContain("db.example.com")
    expect(environmentRefusal({ DATABASE_URL: `${local}?host=localhost&host=db.example.com` })).toContain("db.example.com")
  })

  it("says what to set, for staging and for a local database", () => {
    const refusal = environmentRefusal({ DATABASE_URL: "postgresql://u:p@localhost:5432/x?host=localhost" })
    expect(refusal).toContain("set RAILWAY_ENVIRONMENT_NAME=staging and the DATABASE_URL that `npm run -s qa bootstrap` saved")
    expect(refusal).toContain("leave RAILWAY_ENVIRONMENT_NAME unset and set a DATABASE_URL that names this machine and no other host")
  })

  it("does not repeat a URL it cannot read", () => {
    const refusal = environmentRefusal({ DATABASE_URL: `postgresql://u:${PASSWORD}@127.0.0.1:no-port/x` })
    expect(refusal).toContain("(unparseable DATABASE_URL) is neither staging nor a local database.")
    expect(refusal).not.toContain(PASSWORD)
  })
})
