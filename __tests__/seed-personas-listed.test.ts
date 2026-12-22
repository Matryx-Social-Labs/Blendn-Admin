import { readFileSync } from "fs"
import { join } from "path"

import { qaAccountWhere, SEED_PERSONAS, STAFF_ACCOUNTS, STANDING_QA_ATTENDEES, TEST_ACCOUNTS, WORLD } from "../scripts/test-accounts"

/*
 * Every person seed-qa makes with the shared password is re-asserted on
 * deploy only if it is in SEED_PERSONAS. A new attendee added to seed-qa and
 * not to the list is the 2026-09-24 lockout again: signed in fine the day it
 * was seeded, 401 after the next password rotation.
 */
const seedQa = readFileSync(join(__dirname, "..", "scripts", "seed-qa.ts"), "utf8")
const seeded = [...seedQa.matchAll(/email: "([a-z.]+@blendn\.app)"/g)].map((m) => m[1])

it("finds the people seed-qa makes", () => {
  expect(seeded.length).toBeGreaterThanOrEqual(11)
})

it("lists every one of them for the deploy step", () => {
  expect(seeded.filter((email) => !SEED_PERSONAS.includes(email))).toEqual([])
})

it("gives the shared password to no staff account, and makes no admin beside the role account (SCRUM-1415)", () => {
  // The list the deploy itself runs with: the integration tests bring their own.
  expect(WORLD.staff).toBe(STAFF_ACCOUNTS)
  expect(STAFF_ACCOUNTS).toHaveLength(3)
  // Nobody the deploy step gives the password to is one it takes the password from.
  const given = [...seeded, ...SEED_PERSONAS, ...TEST_ACCOUNTS.map((a) => a.email)]
  expect(STAFF_ACCOUNTS.filter((email) => given.includes(email) || email.startsWith(STANDING_QA_ATTENDEES.startsWith))).toEqual([])
  expect(seedQa).not.toMatch(/role: "app_admin"/)
})

it("still counts what the seeds once wrote as the staff accounts as the seeds' own", () => {
  // Out of this set, every night they were seeded onto would read as a real guest's and no reset would touch it.
  expect(qaAccountWhere.OR[0]).toEqual({ email: { in: expect.arrayContaining([...STAFF_ACCOUNTS]) } })
})
