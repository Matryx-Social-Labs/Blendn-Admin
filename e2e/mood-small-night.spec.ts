import { test, expect, chromium, type Browser, type Page } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { encode } from "next-auth/jwt"
import { randomUUID } from "node:crypto"

/**
 * SCRUM-1546 (D-066) driven: the mood at a small night.
 *
 * Three ended nights of one organisation, their room messages written and left for the server's own sentiment sweeper
 * to label, as on a real night. CI has no model key, so what the sweeper writes says which path each line took: a
 * small room's chatter is escalated and, with no model, settled by the word list's fallback (`lexicon`, 0.3); a room of
 * 50 or more keeps the shortcut (`lexicon`, 0.8). The `llm` source itself is owed to staging.
 *
 * - "small": 10 short chatter lines from 10 people, and a closed poll with 6 votes. As the organizer at 1280 and 390,
 *   the Feedback tab and the Overview say "Too few messages to read the mood", draw no bar and name no mood, and show
 *   people writing and the poll votes.
 * - "bar": 30 lines from 6 people (14 praise, 8 chatter, 8 queue complaints): the bar and the split, as today.
 * - "big": 55 chatter lines, read back only: the shortcut still stands in a big room.
 *
 * Run in CI because the host was over the load limit for a local dev server.
 */

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const tag = `e2e-00p1-${randomUUID().slice(0, 8)}`
const WIDTHS = [1280, 390] as const
const HOUR = 60 * 60 * 1000

const users: string[] = []
const nights: Array<{ event: string; room: string }> = []
let owner = ""
let orgId = ""
let browser: Browser
let small = { event: "", room: "" }
let bar = { event: "", room: "" }
let big = { event: "", room: "" }

async function person(label: string, role: "attendee" | "organizer" = "attendee") {
  const u = await db.user.create({ data: { email: `${tag}-${label}@e2e.invalid`, name: `${tag} ${label}`, role } })
  users.push(u.id)
  return u.id
}

/** An ended night of the org's, its room open (the sweeper reads open rooms) with `size` members. */
async function night(title: string, size: number) {
  const end = new Date(Date.now() - HOUR)
  const start = new Date(end.getTime() - 4 * HOUR)
  const event = (
    await db.events.create({
      data: { slug: `${tag}-${randomUUID().slice(0, 4)}`, title, description: "e2e fixture", start_time: start, end_time: end, timezone: "UTC", status: "published", organizer_id: owner, organizer_org_id: orgId },
    })
  ).id
  await db.event_occurrences.create({ data: { event_id: event, occurs_on: new Date(start.toISOString().slice(0, 10)), start_time: start, end_time: end } })
  const room = (await db.chat_groups.create({ data: { event_id: event, name: "room" }, select: { id: true } })).id
  nights.push({ event, room })
  const members: string[] = []
  for (let i = 0; i < size; i++) {
    const id = await person(`${nights.length}-m${i}`)
    members.push(id)
    await db.chat_group_members.create({ data: { chat_group_id: room, user_id: id, anonymous_name: `${tag} Pseudo ${i}` } })
  }
  return { event, room, members }
}

/**
 * `n` messages of `text`, from `people` in turn, in one statement: a sweeper pass mid-way would count a big room as a
 * small one. No feedback row: the sweeper writes those.
 */
async function said(room: string, people: string[], n: number, text: string) {
  await db.chat_messages.createMany({ data: Array.from({ length: n }, (_, i) => ({ chat_group_id: room, user_id: people[i % people.length], content: text, type: "text" as const })) })
}

async function sessionFor(baseURL: string) {
  const { hostname, protocol } = new URL(baseURL)
  const token = await encode({ token: { sub: owner, role: "organizer" }, secret: process.env.NEXTAUTH_SECRET!, maxAge: 3600 })
  return {
    cookies: [
      {
        name: protocol === "https:" ? "__Secure-next-auth.session-token" : "next-auth.session-token",
        value: token,
        domain: hostname,
        path: "/",
        httpOnly: true,
        secure: protocol === "https:",
        sameSite: "Lax" as const,
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ],
    origins: [],
  }
}

/** The brief's read-back, and the confidence that says which path each line took. */
async function readBack(name: string, event: string) {
  const bySource = await db.$queryRaw<{ source: string; sentiment: string; count: bigint }[]>`
    SELECT source::text AS source, sentiment::text AS sentiment, count(*) FROM event_feedback WHERE event_id = ${event}::uuid GROUP BY 1, 2 ORDER BY 1, 2`
  const byConfidence = await db.$queryRaw<{ confidence: number; count: bigint }[]>`
    SELECT confidence, count(*) FROM event_feedback WHERE event_id = ${event}::uuid GROUP BY 1 ORDER BY 1`
  const rows = bySource.map((r) => ({ source: r.source, sentiment: r.sentiment, count: Number(r.count) }))
  const confidence = byConfidence.map((r) => ({ confidence: r.confidence, count: Number(r.count) }))
  console.log(`READBACK ${name} ${JSON.stringify({ event, rows, confidence })}`)
  return { rows, confidence }
}

/** Waits for the server's sweeper (a pass a minute) to label every text line of the night's room. */
async function labelled(n: { event: string; room: string }) {
  const messages = await db.chat_messages.count({ where: { chat_group_id: n.room, type: "text" } })
  await expect.poll(() => db.event_feedback.count({ where: { event_id: n.event } }), { timeout: 200_000, intervals: [5_000] }).toBe(messages)
}

/** Nothing on the page is wider than the viewport. */
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

/** The Feedback tab's mood panel, found by what it says: the innermost section that says it (a filter matches ancestors too). */
const moodPanel = (page: Page, says: string) => page.locator("section").filter({ hasText: says }).filter({ visible: true }).last()

test.beforeAll(async () => {
  browser = await chromium.launch()
  owner = await person("owner", "organizer")
  orgId = (await db.organisations.create({ data: { kind: "company", display_name: `${tag} org`, status: "verified" } })).id
  await db.organisation_members.create({ data: { org_id: orgId, user_id: owner, role: "owner" } })

  const s = await night(`${tag} small night`, 14)
  small = s
  await said(s.room, s.members.slice(0, 10), 10, "anyone getting there early?")
  // A closed poll with six votes: its results are out, so its votes count.
  const pollMessage = await db.chat_messages.create({ data: { chat_group_id: s.room, user_id: s.members[0], content: "which set next?", type: "poll" } })
  const poll = await db.chat_polls.create({ data: { message_id: pollMessage.id, question: "which set next?", closes_at: new Date(Date.now() - 30 * 60_000) } })
  const [a, b] = await Promise.all([0, 1].map((position) => db.chat_poll_options.create({ data: { poll_id: poll.id, label: `option ${position}`, position } })))
  for (const [i, voter] of s.members.slice(0, 6).entries()) {
    await db.chat_poll_votes.create({ data: { poll_id: poll.id, option_id: (i % 2 ? a : b).id, user_id: voter } })
  }

  // A three-line title for the long-text proof.
  const r = await night(`${tag} Thiruvananthapuram Indie Makers' Late-Night Flea, Food and Vinyl Swap: Winter Edition at the Old Harbour Warehouse`, 14)
  bar = r
  await said(r.room, r.members.slice(0, 6), 14, "the sound was incredible")
  await said(r.room, r.members.slice(0, 6), 8, "anyone getting there early?")
  await said(r.room, r.members.slice(0, 6), 8, "the queue at the door was terrible")

  const g = await night(`${tag} big night`, 6)
  big = g
  await said(g.room, g.members, 55, "anyone getting there early?")
})

test.afterAll(async () => {
  await browser.close()
  const events = nights.map((n) => n.event)
  const rooms = nights.map((n) => n.room)
  await db.event_feedback.deleteMany({ where: { event_id: { in: events } } })
  await db.chat_polls.deleteMany({ where: { message: { chat_group_id: { in: rooms } } } })
  await db.chat_messages.deleteMany({ where: { chat_group_id: { in: rooms } } })
  await db.chat_group_members.deleteMany({ where: { chat_group_id: { in: rooms } } })
  await db.chat_groups.deleteMany({ where: { id: { in: rooms } } })
  await db.event_occurrences.deleteMany({ where: { event_id: { in: events } } })
  await db.events.deleteMany({ where: { id: { in: events } } })
  await db.organisation_members.deleteMany({ where: { org_id: orgId } })
  await db.organisations.deleteMany({ where: { id: orgId } })
  await db.user.deleteMany({ where: { id: { in: users } } })
  await db.$disconnect()
})

test("a small night reads too few, a night of 30 from 6 reads a mood, and the sweeper sends a small room's chatter on", async ({ baseURL }) => {
  test.setTimeout(420_000)
  await labelled(small)
  await labelled(bar)
  await labelled(big)

  for (const width of WIDTHS) {
    const ctx = await browser.newContext({ baseURL, viewport: { width, height: 900 }, storageState: await sessionFor(baseURL!) })
    const page = await ctx.newPage()

    await page.goto(`/dashboard/events/${small.event}/feedback`)
    const tooFew = moodPanel(page, "Too few messages to read the mood")
    // Ended an hour ago: the feedback window is still open, so "yet".
    await expect(tooFew).toContainText("Too few messages to read the mood yet")
    await expect(tooFew).toContainText("10 messages from 10 people. A mood needs 20 messages from 5 people.")
    await expect(tooFew).not.toContainText(/positive|neutral|negative/)
    expect(await tooFew.locator(".bg-success, .bg-destructive, .bg-border-strong").count(), `a bar at ${width}`).toBe(0)
    await expect(tooFew).toContainText("People writing")
    await expect(tooFew).toContainText("Poll votes")
    await expect(tooFew.getByText("6", { exact: true }).first()).toBeVisible()
    expect(await overflow(page), `small Feedback overflow at ${width}`).toBeLessThanOrEqual(0)
    await page.screenshot({ path: `test-results/screens/mood-small-night-feedback-${width}.png`, fullPage: true })
    const smallShown = (await tooFew.innerText()).replace(/\s+/g, " ")

    await page.goto(`/dashboard/events/${small.event}`)
    const overview = page.locator("section").filter({ hasText: "Mood — whole night" }).filter({ visible: true }).last()
    await expect(overview).toContainText("Too few messages to read the mood")
    await expect(overview).not.toContainText(/positive|neutral|negative/)
    expect(await overflow(page), `small Overview overflow at ${width}`).toBeLessThanOrEqual(0)
    await page.screenshot({ path: `test-results/screens/mood-small-night-overview-${width}.png`, fullPage: true })

    await page.goto(`/dashboard/events/${bar.event}/feedback`)
    const mood = moodPanel(page, "14 positive")
    await expect(mood).toContainText("14 positive")
    await expect(mood).toContainText("8 neutral")
    await expect(mood).toContainText("8 negative")
    await expect(mood).not.toContainText("Too few")
    expect(await mood.locator(".bg-success").count(), `the bar at ${width}`).toBe(1)
    await expect(mood).toContainText("People writing")
    expect(await overflow(page), `bar Feedback overflow at ${width}`).toBeLessThanOrEqual(0)
    await page.screenshot({ path: `test-results/screens/mood-small-night-bar-${width}.png`, fullPage: true })
    console.log(`SHOWN ${width} ${JSON.stringify({ small: smallShown, bar: (await mood.innerText()).replace(/\s+/g, " ") })}`)
    await ctx.close()
  }

  // The read-back. With no model key in CI every row is `lexicon`; the confidence says the path.
  const s = await readBack("small", small.event)
  expect(s.rows).toEqual([{ source: "lexicon", sentiment: "neutral", count: 10 }])
  // Escalated (a 10-message room), then the word list's fallback: 0.3, not the shortcut's 0.8.
  expect(s.confidence).toEqual([{ confidence: 0.3, count: 10 }])
  const b = await readBack("bar", bar.event)
  expect(b.rows).toEqual([
    { source: "lexicon", sentiment: "negative", count: 8 },
    { source: "lexicon", sentiment: "neutral", count: 8 },
    { source: "lexicon", sentiment: "positive", count: 14 },
  ])
  // A 30-message room too: its chatter escalated (0.3); the praise and the complaints settled on the word list (0.7).
  expect(b.confidence).toEqual([
    { confidence: 0.3, count: 8 },
    { confidence: 0.7, count: 22 },
  ])
  const g = await readBack("big", big.event)
  // A room of 55: the shortcut stands, no call was due.
  expect(g.confidence).toEqual([{ confidence: 0.8, count: 55 }])
})
