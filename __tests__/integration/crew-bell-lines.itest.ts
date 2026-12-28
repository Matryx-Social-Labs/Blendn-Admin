/*
 * A crew's line in the bell (SCRUM-1816): how many of the crew are in, or that
 * somebody wants to go together. The push says who. Real rows, and the
 * migration that gives the lines already stored the same words, run as
 * `migrate deploy` runs it.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("expo-server-sdk", () => jest.requireActual("./pushes"))
// What is under test is what stays in other people's bells; who may delete is deletion-reauth.itest.ts.
jest.mock("@/lib/deletion-reauth", () => ({ deletionReauthRefusal: async () => null }))
process.env.NEXTAUTH_SECRET ??= "itest-crew-bell-secret-of-32-characters-x"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { randomUUID } from "crypto"
import { readFileSync } from "fs"
import { join } from "path"
import { Client, type QueryResult } from "pg"

import { tellCrewAtTheHold } from "@/lib/crews/presence"
import { storedBodyFor } from "@/lib/push-notifications"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { api, arrive, call, cleanupCrewWorld, crewOf, liveEvent, person, world, type Person } from "./crew-world"
import { db } from "./helpers"
import { phone, pushed } from "./pushes"

/* eslint-disable @typescript-eslint/no-require-imports */
const plansRoute = require("@/app/api/mobile/crews/[crewId]/plans/route") as typeof import("@/app/api/mobile/crews/[crewId]/plans/route")
const feedRoute = require("@/app/api/mobile/notifications/route") as typeof import("@/app/api/mobile/notifications/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const HOLD = " Hold to Blend’n when you get there."
const PLAN = "Someone in your crew wants to go together. Open the crew to see the night."

beforeEach(() => resetMemoryStore())
afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { OR: [{ resource_id: { in: world.users } }, { user_id: { in: world.users } }] } })
  await cleanupCrewWorld()
})

/** The crew Nebula, a phone each, at a live event: the first is its owner. */
async function nebula(label: string, ...names: string[]) {
  const host = await person(`${label}-host`)
  const { eventId, occurrenceId } = await liveEvent(host.id)
  const crew: Person[] = []
  for (const [i, name] of names.entries()) crew.push(await person(`${label}-${i}`, name))
  const { crewId } = await crewOf(crew[0], crew.slice(1), "Nebula")
  await db.push_tokens.createMany({ data: crew.map((p) => phone(p.id)) })
  return {
    crew,
    plan: async (p: Person) =>
      expect((await call(plansRoute.POST, `/api/mobile/crews/${crewId}/plans`, p, { method: "POST", body: { eventId }, params: { crewId } })).status).toBe(200),
    /** Their own check-in, telling the crew: what the hold runs (crew-arrive-together.itest.ts goes through its door). */
    hold: async (p: Person) => {
      await arrive(eventId, occurrenceId, p)
      expect(await tellCrewAtTheHold(p.id, crewId, eventId)).toBe(true)
    },
  }
}

/** Somebody's crew lines, as the app reads them: oldest first. */
async function bell(p: Person) {
  const res = await call(feedRoute.GET, "/api/mobile/notifications", p)
  expect(res.status).toBe(200)
  const rows = res.body.data.notifications as { kind: string; title: string; body: string }[]
  return rows.filter((n) => n.kind === "crew_here").map(({ title, body }) => ({ title, body })).reverse()
}

it("a plan's line in the bell is the crew's, and the push says who", async () => {
  const { crew: [priya, arjun, meera], plan } = await nebula("cbl-plan", "Priya Raman", "Arjun Mehta", "Meera Iyer")
  await plan(priya)
  for (const p of [arjun, meera]) {
    expect(pushed(p.id, "crew_here")).toEqual([{ title: "Nebula", body: "Priya wants to go together. Open the crew to see the night." }])
    expect(await bell(p)).toEqual([{ title: "Nebula", body: PLAN }])
  }
  expect(await bell(priya)).toEqual([])
})

it("an arrival's line says how many are in, and the push says who", async () => {
  const { crew: [priya, arjun, meera, kabir, dev], hold } = await nebula("cbl-in", "Priya Raman", "Arjun Mehta", "Meera Iyer", "Kabir Das", "Dev Rao")
  await hold(priya)
  await hold(arjun)
  // Priya is in already when Arjun comes: nothing to hold for.
  expect(pushed(priya.id, "crew_here").map((m) => m.body)).toEqual(["Arjun is in."])
  expect(pushed(meera.id, "crew_here").map((m) => m.body)).toEqual([`Priya is in.${HOLD}`, `Priya and Arjun are in.${HOLD}`])
  // One line a night: the last arrival's.
  expect([await bell(priya), await bell(meera)]).toEqual([
    [{ title: "Nebula", body: "1 of your crew is in." }],
    [{ title: "Nebula", body: `2 of your crew are in.${HOLD}` }],
  ])

  // The push names three at most; the line counts everybody who is in.
  await hold(kabir)
  await hold(dev)
  expect(pushed(meera.id, "crew_here").at(-1)!.body).toBe(`Priya, Arjun and 2 others are in.${HOLD}`)
  expect((await bell(meera)).map((m) => m.body)).toEqual([`4 of your crew are in.${HOLD}`])
})

it("a crew's line reads the same after a member leaves Blend'n", async () => {
  const { crew: [priya, arjun, kabir, meera], plan, hold } = await nebula("cbl-left", "Priya Raman", "Arjun Mehta", "Kabir Das", "Meera Iyer")
  await plan(arjun)
  await hold(arjun)
  await hold(kabir)
  // Control: both were named to the crew that night, on the phone.
  expect(pushed(meera.id, "crew_here").at(-1)!.body).toBe(`Arjun and Kabir are in.${HOLD}`)
  const bells = async () => [await bell(priya), await bell(meera)]
  const before = await bells()

  expect((await api.erase(arjun)).status).toBe(200)
  await db.profiles.update({ where: { id: kabir.id }, data: { under_18_since: new Date() } })

  const lines = [
    { title: "Nebula", body: PLAN },
    { title: "Nebula", body: `2 of your crew are in.${HOLD}` },
  ]
  expect(await bells()).toEqual([lines, lines])
  expect(before).toEqual([lines, lines])
})

/** A line as it was stored, what its row says beside the words, and the line it becomes. */
const STORED: [was: string, data: Record<string, string> | null, becomes: string][] = [
  [`Priya is in.${HOLD}`, { count: "1" }, `1 of your crew is in.${HOLD}`],
  ["Priya and Arjun are in.", { count: "2" }, "2 of your crew are in."],
  [`Priya, Arjun and 22 others are in.${HOLD}`, { count: "24" }, `24 of your crew are in.${HOLD}`],
  // What the row says beside the words comes first.
  ["Priya is in.", { count: "3" }, "3 of your crew are in."],
  ["Priya is in.", { kind: "crew_plan" }, PLAN],
  // No count beside the words, or none to read: the words say it.
  ["Marc-André is in.", {}, "1 of your crew is in."],
  [`Anand and D’Arcy are in.${HOLD}`, {}, `2 of your crew are in.${HOLD}`],
  ["Priya, Arjun and Meera are in.", {}, "3 of your crew are in."],
  ["Raman, and Arjun are in.", {}, "2 of your crew are in."],
  [`Priya, Arjun and 2 others are in.${HOLD}`, {}, `4 of your crew are in.${HOLD}`],
  ["Priya, Arjun and 10 others are in.", {}, "12 of your crew are in."],
  ["Priya and Arjun are in.", { count: "many" }, "2 of your crew are in."],
  ["Priya and Arjun are in.", null, "2 of your crew are in."],
  // The oldest words give no number: one, at least, was in.
  ["Someone from your crew is here 👋", {}, "1 of your crew is in."],
  ["Priya wants to go together. Open the crew to see the night.", { kind: "crew_plan" }, PLAN],
  ["Priya wants to go together. Open the crew to see the night.", {}, PLAN],
]
/** Lines that are as they should be, and other kinds. */
const KEPT = [
  { kind: "crew_here", body: PLAN },
  { kind: "crew_here", body: "1 of your crew is in." },
  { kind: "crew_here", body: `3 of your crew are in.${HOLD}` },
  { kind: "crew_invite", body: "A friend wants you in their crew. Open Blend’n to see." },
  { kind: "blend", body: "Nebula and Orbit both waved. Say hi in the Mix." },
] as const

it("the stored lines take the same words, and a second run changes nothing", async () => {
  // Read here, so a missing file fails this test and not the three above.
  const sql = readFileSync(join(__dirname, "../../prisma/migrations/20261225120000_crew_bell_lines_say_how_many/migration.sql"), "utf8")
  /** The whole file in one round trip, as Prisma sends it: how many rows its UPDATE changed. */
  const migrate = async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL })
    await client.connect()
    try {
      // One result per statement: pg types only the single-statement shape.
      const results = (await client.query(sql)) as unknown as QueryResult[]
      return results.filter((r) => r.command === "UPDATE").map((r) => r.rowCount)
    } finally {
      await client.end()
    }
  }
  // The count to read back after a deploy, by the file's own list of a crew's lines.
  const lines = /!~ '([^']+)'/.exec(sql)![1]
  const toChange = async () =>
    (await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM notifications WHERE kind = 'crew_here' AND body !~ '${lines}'`))[0].n

  const reader = await person("cbl-stored")
  const row = (kind: "crew_here" | "crew_invite" | "blend", body: string, data: Record<string, string> | null, i: number) => ({
    id: randomUUID(),
    user_id: reader.id,
    kind,
    title: "Nebula",
    body,
    ...(data && { data: { type: kind, crewId: "c", chatGroupId: "g", ...data } }),
    read_at: i % 2 ? new Date() : null,
  })
  const stored = STORED.map(([was, data], i) => row("crew_here", was, data, i))
  const kept = KEPT.map(({ kind, body }, i) => row(kind, body, {}, i))
  await db.notifications.createMany({ data: [...stored, ...kept] })
  /** Each row as Postgres holds it, and `xmin`: it moves on any UPDATE, one that changes nothing too. */
  const raw = async () =>
    new Map(
      (
        await db.$queryRaw<{ id: string; v: string; body: string; rest: unknown }[]>`
          SELECT id::text AS id, xmin::text AS v, body, to_jsonb(n) - 'body' AS rest FROM notifications n WHERE user_id = ${reader.id}`
      ).map((r) => [r.id, r])
    )
  const before = await raw()
  const waiting = await toChange()
  expect(waiting).toBeGreaterThanOrEqual(STORED.length)

  expect(await migrate()).toEqual([waiting])

  const after = await raw()
  for (const [i, [was, , becomes]] of STORED.entries()) {
    const { id } = stored[i]
    expect([was, after.get(id)!.body]).toEqual([was, becomes])
    // Nothing else of the row moved: not its data, not when it was read.
    expect(after.get(id)!.rest).toEqual(before.get(id)!.rest)
    // The same words as a line stored from now on.
    const said = becomes === PLAN ? { kind: "crew_plan" } : { count: becomes.split(" ")[0] }
    expect(storedBodyFor({ type: "crew_here", ...said }, was)).toBe(becomes)
  }
  for (const { id } of kept) expect(after.get(id)).toEqual(before.get(id))
  expect(await toChange()).toBe(0)

  expect(await migrate()).toEqual([0])
  expect(await raw()).toEqual(after)
})
