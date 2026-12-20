import { test, expect, chromium, type Browser, type Page } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { encode } from "next-auth/jwt"
import { randomUUID } from "node:crypto"

/**
 * SCRUM-1546 (D-066) driven: the mood at a small night.
 *
 * Two ended nights of one organisation, each room line written with the label the sweeper gives it with no model key.
 * Which label each line gets, and the digest it adds up to, is `__tests__/integration/mood-small-night.itest.ts`
 * (SCRUM-1589): this spec is the page. That the running server's sweeper labels anything is
 * e2e/zz-sentiment-sweeper.spec.ts. The `llm` source itself is owed to staging.
 *
 * - "small": 10 short chatter lines from 10 people, and a closed poll with 6 votes. As the organizer at 1280 and 390,
 *   the Feedback tab and the Overview say "Too few messages to read the mood", draw no bar and name no mood, and show
 *   people writing and the poll votes.
 * - "bar": 30 lines from 6 people (14 praise, 8 chatter, 8 queue complaints): the bar and the split, as today.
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

type Label = { sentiment: "positive" | "neutral" | "negative"; category: "other" | "sound_av" | "entry_queue"; confidence: number }

/**
 * `n` messages of `text`, from `people` in turn, each with its label. One nested write per line, so the server's sweeper
 * (it labels lines with no row) never sees a line without its row.
 */
async function said(n: { event: string; room: string }, people: string[], count: number, text: string, label: Label) {
  for (let i = 0; i < count; i++) {
    await db.chat_messages.create({
      data: { chat_group_id: n.room, user_id: people[i % people.length], content: text, type: "text", feedback: { create: { event_id: n.event, source: "lexicon", ...label } } },
    })
  }
}

const CHATTER: Label = { sentiment: "neutral", category: "other", confidence: 0.3 }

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
  await said(s, s.members.slice(0, 10), 10, "anyone getting there early?", CHATTER)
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
  await said(r, r.members.slice(0, 6), 14, "the sound was incredible", { sentiment: "positive", category: "sound_av", confidence: 0.7 })
  await said(r, r.members.slice(0, 6), 8, "anyone getting there early?", CHATTER)
  await said(r, r.members.slice(0, 6), 8, "the queue at the door was terrible", { sentiment: "negative", category: "entry_queue", confidence: 0.7 })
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

test("a small night reads too few, and a night of 30 from 6 reads a mood", async ({ baseURL }) => {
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
})
