import { spawnSync } from "child_process"
import { join } from "path"

import { SEED_PERSONAS, staffAccounts } from "../scripts/test-accounts"

/**
 * The staff accounts are named by STAFF_ACCOUNT_EMAILS and by nothing in this repo (SCRUM-1695). A list that is
 * missing or does not read is never "nobody": anywhere but a local database the run stops before its first query,
 * and a local one says so once and goes on with the staff part left out.
 */
const STAFF = "one@example.com,two@example.com"
const LOCAL_DB = "postgresql://u:p@localhost:5432/x"
const REMOTE_DB = "postgresql://u:p@db.example.com:5432/x"

const UNREADABLE: [string, string | undefined, string][] = [
  ["unset", undefined, "it is not set"],
  ["empty", "", "it is not set"],
  ["blank", "  ", "it is not set"],
  ["a comma after the last address", "one@example.com,", "piece 2 is empty"],
  ["a comma before the first address", ",one@example.com", "piece 1 is empty"],
  ["an empty piece between two addresses", "one@example.com, ,two@example.com", "piece 2 is empty"],
  ["a piece that is not an address", "one@example.com,second.example.com", "piece 2 is not an address"],
  ["addresses with no comma between them", "one@example.com two@example.com", "piece 1 is not an address"],
  ["an account that keeps the shared password", `one@example.com,${SEED_PERSONAS[0].toUpperCase()}`, "piece 2 is an account that keeps the shared password"],
]

describe("staffAccounts", () => {
  it("reads the addresses between the commas, without the spaces and in lower case", () => {
    expect(staffAccounts({ STAFF_ACCOUNT_EMAILS: " One@Example.com , two@example.com" })).toEqual(["one@example.com", "two@example.com"])
    expect(staffAccounts({ STAFF_ACCOUNT_EMAILS: "one@example.com" })).toEqual(["one@example.com"])
  })

  it.each(UNREADABLE)("refuses a list that is %s, by position and never by value", (_label, value, problem) => {
    for (const env of [
      { RAILWAY_ENVIRONMENT_NAME: "staging", DATABASE_URL: REMOTE_DB },
      { RAILWAY_ENVIRONMENT_NAME: "staging", DATABASE_URL: LOCAL_DB },
      { RAILWAY_ENVIRONMENT_NAME: "blendn-pr-42", DATABASE_URL: LOCAL_DB },
      { DATABASE_URL: REMOTE_DB },
      {},
    ]) {
      let message = ""
      try {
        staffAccounts({ ...env, STAFF_ACCOUNT_EMAILS: value })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toMatch(/^REFUSING: STAFF_ACCOUNT_EMAILS /)
      expect(message).toContain(`: ${problem}.`)
      for (const piece of (value ?? "").split(/[\s,]+/).filter(Boolean)) expect(message.toLowerCase()).not.toContain(piece.toLowerCase())
    }
  })

  it.each(UNREADABLE)("on a local database a list that is %s is one line, and the staff accounts are not known", async (_label, value, problem) => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {})
    try {
      await jest.isolateModulesAsync(async () => {
        // A fresh copy: the line is once per process.
        const fresh = await import("../scripts/test-accounts")
        const env = { DATABASE_URL: LOCAL_DB, STAFF_ACCOUNT_EMAILS: value }
        // Not an empty list: `null` is what every reader has to handle.
        expect([fresh.staffAccounts(env), fresh.staffAccounts(env)]).toEqual([null, null])
      })
      const printed = log.mock.calls.map((c) => c.join(" "))
      expect(printed).toEqual([expect.stringMatching(/STAFF_ACCOUNT_EMAILS /)])
      expect(printed[0]).toContain(`: ${problem}.`)
      for (const piece of (value ?? "").split(/[\s,]+/).filter(Boolean)) expect(printed[0].toLowerCase()).not.toContain(piece.toLowerCase())
    } finally {
      log.mockRestore()
    }
  })
})

/** Runs an entry point against a port nothing listens on: a run that got as far as a query says REACHED. */
const REACHED = /Can't reach database server/
function run(command: string, env: Record<string, string>) {
  const { status, stdout, stderr } = spawnSync("npx", ["tsx", ...command.split(" ")], {
    cwd: join(__dirname, ".."),
    env: {
      ...process.env,
      RAILWAY_ENVIRONMENT_NAME: "",
      DATABASE_URL: "postgresql://u:p@127.0.0.1:1/none",
      SEED_PASSWORD: "correct-horse-battery-2026",
      STAFF_ACCOUNT_EMAILS: "",
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  })
  return { status, stdout, stderr }
}

describe("every entry point that reaches the list asks for it first", () => {
  it.each([
    "scripts/test-accounts.ts",
    "scripts/seed-qa.ts --apply",
    "scripts/seed-qa.ts --refresh-times",
    "scripts/seed-blr-scenarios.ts --apply",
    "scripts/seed-blr-scenarios.ts --refresh-times",
    "prisma/seed.ts",
  ])("%s stops on staging without it, before the first query", (command) => {
    const { status, stdout, stderr } = run(command, { RAILWAY_ENVIRONMENT_NAME: "staging" })
    expect(status).toBe(1)
    expect(stderr).toContain("REFUSING: STAFF_ACCOUNT_EMAILS ")
    expect(stdout + stderr).not.toMatch(REACHED)
  }, 70_000)
})

describe("the deploy step, in its order", () => {
  const deploy = (env: Record<string, string>) => run("scripts/test-accounts.ts", env)

  it.each(["", "not a list"])("is skipped off staging, and does not read the list (%p)", (STAFF_ACCOUNT_EMAILS) => {
    const { status, stdout, stderr } = deploy({ RAILWAY_ENVIRONMENT_NAME: "production", STAFF_ACCOUNT_EMAILS })
    expect(status).toBe(0)
    expect(stdout).toContain('skipped: Railway environment "production" is neither staging nor a local database.')
    expect(stdout + stderr).not.toContain("STAFF_ACCOUNT_EMAILS")
  }, 70_000)

  it("fails on staging without the list, with no password set either", () => {
    const { status, stdout, stderr } = deploy({ RAILWAY_ENVIRONMENT_NAME: "staging", SEED_PASSWORD: "" })
    expect(status).toBe(1)
    expect(stderr).toContain("FAILED: REFUSING: STAFF_ACCOUNT_EMAILS ")
    expect(stdout).not.toContain("skipped")
  }, 70_000)

  it("is skipped on staging with the list and no password", () => {
    const { status, stdout } = deploy({ RAILWAY_ENVIRONMENT_NAME: "staging", STAFF_ACCOUNT_EMAILS: STAFF, SEED_PASSWORD: "" })
    expect(status).toBe(0)
    expect(stdout).toContain("skipped: SEED_PASSWORD is not set")
  }, 70_000)

  it("goes on to the database on staging with the list and the password, and prints no address of the list", () => {
    const { status, stdout, stderr } = deploy({ RAILWAY_ENVIRONMENT_NAME: "staging", STAFF_ACCOUNT_EMAILS: STAFF })
    expect(status).toBe(1)
    expect(stderr).toMatch(REACHED)
    expect(stdout + stderr).not.toContain("example.com")
  }, 70_000)

  it("goes on to a local database without the list, and says so once", () => {
    const { stdout, stderr } = deploy({})
    expect(stderr).toMatch(REACHED)
    expect(stdout.match(/STAFF_ACCOUNT_EMAILS/g)).toHaveLength(1)
  }, 70_000)
})
