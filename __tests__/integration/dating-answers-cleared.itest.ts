/*
 * Migration 20261224090000_dating_answers_cleared (SCRUM-1470): the answers
 * asked for dating go from every profile, event preference and crew, and
 * nothing else moves. Run on real rows, as `migrate deploy` runs it.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-dating-cleared-secret-32-characters"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { readFileSync } from "fs"
import { join } from "path"
import { Client, type QueryResult } from "pg"

import { db } from "./helpers"
import { cleanupCrewWorld, crewOf, liveEvent, person } from "./crew-world"

const SQL = readFileSync(join(__dirname, "../../prisma/migrations/20261224090000_dating_answers_cleared/migration.sql"), "utf8")

afterAll(cleanupCrewWorld)

/** The whole file in one round trip, as Prisma sends it: how many rows each of its three statements changed. */
async function migrate() {
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    // One result per statement: pg types only the single-statement shape.
    const results = (await client.query(SQL)) as unknown as QueryResult[]
    return results.map((r) => r.rowCount)
  } finally {
    await client.end()
  }
}

type Answers = {
  gender?: string
  orientations?: string[]
  interested_in?: string[]
  show_orientation?: boolean
  intent_default?: ("dating" | "networking" | "friendship" | "just_here")[]
  looking_for?: string[]
  interests?: string[]
}

async function profile(label: string, answers: Answers) {
  const { id } = await person(label)
  await db.profiles.update({ where: { id }, data: { bio: `${label} bio`, ...answers } })
  return id
}

/** The whole row as Postgres holds it, NULLs and all, and `xmin`: it moves on any UPDATE, one that changes nothing too. */
const raw = async (id: string) =>
  (await db.$queryRaw<{ v: string; row: Record<string, unknown> }[]>`SELECT xmin::text AS v, to_jsonb(p) AS row FROM profiles p WHERE id = ${id}`)[0]

const ZERO = { gender: null, orientations: [], interested_in: [], show_orientation: false }
const ANSWERS = { gender: true, orientations: true, interested_in: true, show_orientation: true, intent_default: true, looking_for: true } as const

it("clears the dating answers, keeps every other value, and changes nothing the second time", async () => {
  const full = await profile("dac-full", {
    gender: "woman",
    orientations: ["queer", "bisexual"],
    interested_in: ["man", "woman"],
    show_orientation: true,
    intent_default: ["networking", "dating", "friendship"],
    looking_for: ["Music", "Dating", "speed dating", "Art", "updating my playlist"],
    interests: ["Speed dating", "Jazz"],
  })
  // One answer each: every one of them is reason enough to clear the row.
  const single = {
    gender: await profile("dac-gender", { gender: "man" }),
    orientations: await profile("dac-orientations", { orientations: ["gay"] }),
    interested: await profile("dac-interested", { interested_in: ["man"] }),
    show: await profile("dac-show", { show_orientation: true }),
    intent: await profile("dac-intent", { intent_default: ["dating"] }),
    looking: await profile("dac-looking", { looking_for: ["Dating"] }),
  }
  // Nothing to clear. "Speed dating" in `interests` is a kind of night, not an answer.
  const kept = [
    await profile("dac-kept", { intent_default: ["friendship"], looking_for: ["Friends", "updating"], interests: ["Speed dating"] }),
    await profile("dac-empty", {}),
  ]
  const nulls = await profile("dac-nulls", { gender: "man" })
  await db.$executeRaw`UPDATE profiles SET looking_for = NULL, intent_default = NULL WHERE id = ${nulls}`

  const [owner, friend, other] = [await person("dac-owner"), await person("dac-friend"), await person("dac-other")]
  const { eventId } = await liveEvent(owner.id)
  const preference = (user_id: string, intent: Answers["intent_default"]) =>
    db.event_match_preferences.create({ data: { event_id: eventId, user_id, intent, revealed: true } })
  await preference(owner.id, ["dating"])
  await preference(friend.id, ["dating", "networking"])
  await preference(other.id, ["just_here"])
  const crews = { only: await crewOf(owner, [friend], "Only"), both: await crewOf(owner, [friend], "Both"), none: await crewOf(owner, [friend], "None") }
  await db.crews.update({ where: { id: crews.only.crewId }, data: { intent: ["dating"] } })
  await db.crews.update({ where: { id: crews.both.crewId }, data: { intent: ["friendship", "dating"] } })
  await db.crews.update({ where: { id: crews.none.crewId }, data: { intent: ["networking"] } })

  const before = { full: await raw(full), nulls: await raw(nulls), kept: await Promise.all(kept.map(raw)) }

  await migrate()

  // Every other column of the cleared row is what it was, `interests` with its "Speed dating" too.
  expect((await raw(full)).row).toEqual({
    ...before.full.row,
    ...ZERO,
    intent_default: ["networking", "friendship"],
    looking_for: ["Music", "Art", "updating my playlist"],
  })
  for (const [label, id] of Object.entries(single)) {
    // Through Prisma: a list this row never had is NULL, and it hands that back as [].
    expect([label, await db.profiles.findUnique({ where: { id }, select: ANSWERS })]).toEqual([label, { ...ZERO, intent_default: [], looking_for: [] }])
  }
  expect((await raw(nulls)).row).toEqual({ ...before.nulls.row, ...ZERO, looking_for: null, intent_default: null })
  // Not rewritten at all: the same version of the row.
  expect(await Promise.all(kept.map(raw))).toEqual(before.kept)

  const intents = await db.event_match_preferences.findMany({ where: { event_id: eventId }, select: { user_id: true, intent: true, revealed: true } })
  expect(new Map(intents.map((p) => [p.user_id, [p.intent, p.revealed]]))).toEqual(
    new Map([[owner.id, [[], true]], [friend.id, [["networking"], true]], [other.id, [["just_here"], true]]])
  )
  const crewIntent = async (crewId: string) => (await db.crews.findUniqueOrThrow({ where: { id: crewId }, select: { intent: true } })).intent
  expect([await crewIntent(crews.only.crewId), await crewIntent(crews.both.crewId), await crewIntent(crews.none.crewId)]).toEqual([
    [],
    ["friendship"],
    ["networking"],
  ])

  // The four counts the task reads back, over the whole database.
  expect(
    await db.$queryRaw`SELECT
      (SELECT count(*)::int FROM profiles WHERE show_orientation OR gender IS NOT NULL OR cardinality(orientations) > 0 OR cardinality(interested_in) > 0) AS answers,
      (SELECT count(*)::int FROM profiles WHERE 'dating' = ANY (intent_default)) AS profiles,
      (SELECT count(*)::int FROM event_match_preferences WHERE 'dating' = ANY (intent)) AS preferences,
      (SELECT count(*)::int FROM crews WHERE 'dating' = ANY (intent)) AS crews`
  ).toEqual([{ answers: 0, profiles: 0, preferences: 0, crews: 0 }])

  // A second run, as after a deploy that stopped half way: 0 rows on each of the three statements.
  expect(await migrate()).toEqual([0, 0, 0])
})
