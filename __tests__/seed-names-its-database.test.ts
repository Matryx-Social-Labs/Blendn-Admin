import { spawnSync } from "child_process"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { savedStagingUrl } from "../scripts/qa"
import { environmentRefusal, skipReason } from "../scripts/test-accounts"

jest.mock("../scripts/qa", () => ({ savedStagingUrl: jest.fn() }))

/**
 * Under the name `staging`, a seed goes ahead by hand on the address `npm run -s qa bootstrap` saved on this machine, and
 * in a deploy on Railway's private host (SCRUM-1836). No case opens the machine's own file: here the read is mocked, and
 * in a seed a case starts `support/saved-staging-url.mjs` answers it.
 */
const saved = jest.mocked(savedStagingUrl)
const SAVED = "postgresql://saved-user:saved-pass@saved.example.com:41234/saved-db"
const PRIVATE = "postgresql://u:p@postgres.railway.internal:5432/railway"
const staging = (DATABASE_URL: string) => ({ RAILWAY_ENVIRONMENT_NAME: "staging", DATABASE_URL })
/** The whole sentence: the host it was given, and what to do. */
const refusalOf = (host: string) =>
  `${host} is not the staging database saved on this machine. Run \`npm run -s qa bootstrap\` again and take DATABASE_URL from the file it writes.`

beforeEach(() => {
  saved.mockReset()
  saved.mockReturnValue(SAVED)
})

describe("by hand, under the name staging", () => {
  it("goes ahead on the saved address", () => {
    expect(environmentRefusal(staging(SAVED))).toBeNull()
  })

  it.each([
    ["another host", SAVED.replace("saved.example.com", "db.example.com"), "db.example.com"],
    ["another port on the same host", SAVED.replace("41234", "41235"), "saved.example.com"],
    ["another database on the same host", SAVED.replace("/saved-db", "/other-db"), "saved.example.com"],
    ["another password", SAVED.replace("saved-pass", "other-pass"), "saved.example.com"],
    ["a second host", `${SAVED}?host=db.example.com`, "saved.example.com, db.example.com"],
    ["a second port", `${SAVED}?port=41235`, "saved.example.com"],
    ["an address that does not read", SAVED.replace("41234", "no-port"), "(unparseable DATABASE_URL)"],
  ])("refuses %s, and prints the host it was given and nothing more", (_label, url, host) => {
    expect(environmentRefusal(staging(url))).toBe(refusalOf(host))
  })

  it("refuses any address when none is saved, in the same sentence", () => {
    saved.mockReturnValue(null)
    expect(environmentRefusal(staging(SAVED))).toBe(refusalOf("saved.example.com"))
  })
})

describe("in a deploy, under the name staging", () => {
  it("goes ahead on Railway's private host, and does not ask for the saved address", () => {
    expect(environmentRefusal(staging(PRIVATE))).toBeNull()
    expect(skipReason({ ...staging(PRIVATE), SEED_PASSWORD: "any", STAFF_ACCOUNT_EMAILS: "one@example.com" })).toBeNull()
    expect(saved).not.toHaveBeenCalled()
  })

  it.each([
    ["a name that goes on after it", PRIVATE.replace(".internal", ".internal.example.com"), "postgres.railway.internal.example.com"],
    ["a name without the dot", PRIVATE.replace(".railway", "-railway"), "postgres-railway.internal"],
    ["a second host after it", `${PRIVATE}?host=db.example.com`, "postgres.railway.internal, db.example.com"],
    ["a first host before it", "postgresql://u:p@db.example.com:5432/x?host=postgres.railway.internal", "db.example.com, postgres.railway.internal"],
  ])("does not take %s for the private host", (_label, url, host) => {
    expect(environmentRefusal(staging(url))).toBe(refusalOf(host))
  })

  it("takes the private host, and the saved address, under that name only", () => {
    for (const RAILWAY_ENVIRONMENT_NAME of [undefined, "production", "blendn-pr-42"]) {
      expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME, DATABASE_URL: PRIVATE })).toContain("is neither staging nor a local database.")
      expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME, DATABASE_URL: SAVED })).toContain("is neither staging nor a local database.")
    }
  })
})

it("goes ahead on a database on this machine, with the name or without it, and does not ask for the saved address", () => {
  for (const RAILWAY_ENVIRONMENT_NAME of [undefined, "staging"]) {
    expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME, DATABASE_URL: "postgresql://u:p@localhost:5432/x" })).toBeNull()
  }
  expect(saved).not.toHaveBeenCalled()
})

/** What a run that tried its first query says. */
const REACHED = /Can't reach database server/
/** Any part of either address that a refusal leaves out. */
const PARTS = /(given|saved)-(user|pass|db)|saved\.example/
/** Nothing listens there. It stays on this machine and is none of the names the check knows this machine by. */
const GIVEN = "postgresql://given-user:given-pass@0.0.0.0:1/given-db"

function run(command: string, savedUrl: string, env: Record<string, string> = {}) {
  const { status, stdout, stderr } = spawnSync("npx", ["tsx", ...command.split(" ")], {
    cwd: join(__dirname, ".."),
    env: {
      ...process.env,
      ...staging(GIVEN),
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ./__tests__/support/saved-staging-url.mjs`,
      TEST_SAVED_STAGING_URL: savedUrl,
      STAFF_ACCOUNT_EMAILS: "one@example.com",
      SEED_PASSWORD: "correct-horse-battery-2026",
      SEED_ME_EMAIL: "someone@example.com",
      SEED_ROOM: "yes",
      SEED_ROOM_PASSWORD: "not-a-real-password",
      RAZORPAY_REVIEW_PASSWORD: "Rzp-Review-Correct-Horse-26",
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  })
  return { status, output: stdout + stderr }
}

describe("each seed, started under the name staging", () => {
  it.each([
    "scripts/seed-volume.ts",
    "scripts/seed-room.ts",
    "scripts/seed-me-demo.ts --apply",
    "scripts/seed-blr-my-banter.ts --apply",
    "scripts/seed-blr-scenarios.ts --apply",
    "scripts/seed-audit-fixtures.ts --apply",
    "scripts/seed-qa-scale.ts --apply",
    "scripts/seed-qa.ts --apply",
    "scripts/seed-qa.ts --refresh-times",
    "scripts/seed-razorpay-review.ts --apply",
    "prisma/seed.ts",
  ])("%s stops on another address, before the first query, and prints neither address", (command) => {
    const { status, output } = run(command, SAVED)
    expect(status).toBe(1)
    expect(output).toContain(refusalOf("0.0.0.0"))
    expect(output).not.toMatch(REACHED)
    expect(output).not.toMatch(PARTS)
  }, 70_000)

  it("scripts/test-accounts.ts writes nothing on another address, and says so", () => {
    const { status, output } = run("scripts/test-accounts.ts", SAVED)
    expect(status).toBe(0)
    expect(output).toContain(`skipped: ${refusalOf("0.0.0.0")}`)
    expect(output).not.toMatch(PARTS)
  }, 70_000)

  it("stops when no address is saved", () => {
    const { status, output } = run("scripts/seed-volume.ts", "")
    expect(status).toBe(1)
    expect(output).toContain(`REFUSING: ${refusalOf("0.0.0.0")}`)
    expect(output).not.toMatch(REACHED)
  }, 70_000)

  it("goes on to the database on the saved address", () => {
    expect(run("scripts/seed-volume.ts", GIVEN).output).toMatch(REACHED)
  }, 70_000)

  it("reads the same file whatever HOME and BLENDN_QA_DIR say", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "seed-home-"))
    try {
      expect(run("scripts/seed-volume.ts", GIVEN, { HOME: elsewhere, BLENDN_QA_DIR: elsewhere }).output).toMatch(REACHED)
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  }, 70_000)
})
