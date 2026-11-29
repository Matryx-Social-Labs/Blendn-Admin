/*
 * The host's morning results mail (SCRUM-1282, launch gate 14): once per org event, to the org's owners and admins,
 * at 10:00 on the event's clock the morning after it ends, free figures only, with a one-click unsubscribe.
 *
 * Every way it can be wrong is silent: sent at 01:00, sent twice, a figure under the floor printed, an owner who
 * unsubscribed mailed anyway, or one owner's failed send costing the other owner theirs.
 */
const mockDb = {
  events: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  organisation_members: { findMany: jest.fn() },
  event_check_ins: { findMany: jest.fn() },
  email_suppressions: { findUnique: jest.fn() },
}
jest.mock("@/lib/db", () => ({ db: mockDb }))

const mockRatingGroups = jest.fn()
jest.mock("@/lib/rating-batches", () => ({ publishedRatingGroups: (...a: unknown[]) => mockRatingGroups(...a) }))
const mockDigest = jest.fn()
jest.mock("@/lib/feedback-digest", () => ({ buildFeedbackDigest: (...a: unknown[]) => mockDigest(...a) }))
// The Overview's own read of the night (lib/event-insights.ts): the mail's met figure is its funnel's "Met someone".
const mockInsights = jest.fn()
jest.mock("@/lib/event-insights", () => ({ eventInsights: (...a: unknown[]) => mockInsights(...a) }))

import { sendResultsMails } from "@/lib/results-mail"
import { RATING_REQUEST_ENDED_WITHIN_MS } from "@/lib/services/event-notifications.service"
import { unsubscribeToken, verifyUnsubscribeToken } from "@/lib/unsubscribe"

const ORG = "0a000000-0000-4000-8000-000000000001"
/** Ended 23:00 IST Thu 2026-11-26: mailed at 10:00 IST Fri 2026-11-27 (04:30Z). */
const EVENT = {
  id: "e0000000-0000-4000-8000-000000000001",
  title: "Friday at Toit",
  end_time: new Date("2026-11-26T17:30:00Z"),
  timezone: "Asia/Kolkata",
  organizer_org_id: ORG,
}
const TEN_IST = new Date("2026-11-27T04:30:00Z")
const OWNER = { id: "u-owner", email: "owner@blendn.app" }
const ADMIN = { id: "u-admin", email: "Admin@Blendn.app " }

type Sent = { to: string[]; subject: string; text: string; html: string; headers: Record<string, string>; tags: { name: string; value: string }[] }
let sent: Sent[] = []
let fetchStatus: (to: string) => number = () => 200

/** `results_mailed_at` as the database would keep it: the conditional update wins once. */
let mailedAt: Date | null = null

type Funnel = { held: true; floor: number } | { held: false; met: { count: number; pct: number } }

function world(
  o: { attendees?: number; raters?: [number, number, number, number, number]; feedback?: number; moodRead?: boolean; members?: { id: string; email: string }[]; funnel?: Funnel } = {}
) {
  mailedAt = null
  mockDb.events.findMany.mockImplementation(async () => (mailedAt ? [] : [EVENT]))
  mockDb.events.updateMany.mockImplementation(async (args: { where: { results_mailed_at: null }; data: { results_mailed_at: Date } }) => {
    if (mailedAt) return { count: 0 }
    mailedAt = args.data.results_mailed_at
    return { count: 1 }
  })
  mockDb.events.count.mockResolvedValue(0)
  mockDb.organisation_members.findMany.mockResolvedValue((o.members ?? [OWNER, ADMIN]).map((user) => ({ user })))
  mockDb.event_check_ins.findMany.mockResolvedValue(
    Array.from({ length: o.attendees ?? 42 }, (_, i) => ({ user_id: `a${i}`, kind: "attendee" }))
  )
  const spread = o.raters ?? [0, 0, 0, 0, 0]
  mockRatingGroups.mockResolvedValue(
    spread.flatMap((n, i) => (n ? [{ event_id: EVENT.id, rating: i + 1, _count: { _all: n } }] : []))
  )
  // The host's view of the Overview's mood panel: its total is exact for a host at any size (moodSplit, "host").
  mockDigest.mockResolvedValue({ total: o.feedback ?? 0, moodRead: o.moodRead ?? true })
  // Held unless a test says otherwise, so the suites above read the mail as it was before the met line.
  mockInsights.mockResolvedValue({ attendees: o.attendees ?? 42, funnel: o.funnel ?? { held: true, floor: 8 } })
  mockDb.email_suppressions.findUnique.mockResolvedValue(null)
}

beforeAll(() => {
  process.env.RESEND_API_KEY = "re_test"
  process.env.EMAIL_FROM = "Blend'n <hello@blendn.app>"
  process.env.NEXTAUTH_SECRET = "x".repeat(40)
  process.env.DASHBOARD_HOST = "dashboard.blendn.app"
  global.fetch = jest.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Sent
    const status = fetchStatus(body.to[0])
    if (status === 200) sent.push(body)
    return new Response(JSON.stringify({ id: "m" }), { status })
  }) as unknown as typeof fetch
})

beforeEach(() => {
  jest.clearAllMocks()
  sent = []
  fetchStatus = () => 200
  delete process.env.EMAIL_REPLY_TO
  world()
})

describe("when", () => {
  it("is not sent before 10:00 on the event's clock, and is sent at 10:00", async () => {
    expect(await sendResultsMails(new Date(TEN_IST.getTime() - 60_000))).toBe(0)
    expect(mockDb.events.updateMany).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)

    expect(await sendResultsMails(TEN_IST)).toBe(2)
    expect(sent.map((m) => m.to[0]).sort()).toEqual(["admin@blendn.app", "owner@blendn.app"])
  })

  it("follows a Toronto night across the DST change: 10:00 EST, not 10:00 EDT", async () => {
    // Ends 23:00 EDT Sat 2026-10-31; clocks go back at 02:00 Sun 2026-11-01, so 10:00 that day is 15:00Z.
    const toronto = { ...EVENT, end_time: new Date("2026-11-01T03:00:00Z"), timezone: "America/Toronto" }
    mockDb.events.findMany.mockImplementation(async () => (mailedAt ? [] : [toronto]))
    expect(await sendResultsMails(new Date("2026-11-01T14:59:00Z"))).toBe(0)
    expect(await sendResultsMails(new Date("2026-11-01T15:00:00Z"))).toBe(2)
  })

  it("is sent once across two passes: the claim is a conditional update before the send", async () => {
    await sendResultsMails(TEN_IST)
    // A second pass that still sees the row (a replica that read before the claim) loses the update and sends nothing.
    mockDb.events.findMany.mockResolvedValue([EVENT])
    await sendResultsMails(new Date(TEN_IST.getTime() + 5 * 60_000))
    expect(sent).toHaveLength(2)
    expect(mockDb.events.updateMany).toHaveBeenLastCalledWith({
      where: { id: EVENT.id, results_mailed_at: null },
      data: { results_mailed_at: expect.any(Date) },
    })
  })

  it("asks only for org events, real ones, published or completed, ended in the last 34 h and not yet mailed", async () => {
    await sendResultsMails(TEN_IST)
    const { where } = mockDb.events.findMany.mock.calls[0][0]
    expect(where).toMatchObject({
      kind: "event",
      organizer_org_id: { not: null },
      status: { in: ["published", "completed"] },
      deleted_at: null,
      results_mailed_at: null,
      end_time: { lte: TEN_IST, gt: new Date(TEN_IST.getTime() - RATING_REQUEST_ENDED_WITHIN_MS) },
    })
    expect(RATING_REQUEST_ENDED_WITHIN_MS).toBe(34 * 3600_000)
  })
})

describe("who", () => {
  it("reads owners and admins from organisation membership, never events.organizer_id", async () => {
    await sendResultsMails(TEN_IST)
    const { where } = mockDb.organisation_members.findMany.mock.calls[0][0]
    expect(where).toMatchObject({ org_id: ORG, role: { in: ["owner", "admin"] }, user: { deletedAt: null, suspended_at: null } })
  })

  it("skips a suppressed owner and still mails the other", async () => {
    mockDb.email_suppressions.findUnique.mockImplementation(async ({ where }: { where: { email: string } }) =>
      where.email === "owner@blendn.app" ? { reason: "unsubscribe" } : null
    )
    expect(await sendResultsMails(TEN_IST)).toBe(1)
    expect(sent.map((m) => m.to[0])).toEqual(["admin@blendn.app"])
  })

  it("one owner's failed send does not stop the other's", async () => {
    world({ members: [OWNER, { id: "u-owner2", email: "owner2@blendn.app" }] })
    fetchStatus = (to) => (to === "owner@blendn.app" ? 422 : 200)
    expect(await sendResultsMails(TEN_IST)).toBe(1)
    expect(sent.map((m) => m.to[0])).toEqual(["owner2@blendn.app"])
  })

  it("an org with nobody left to mail is claimed and mails nobody", async () => {
    world({ members: [] })
    expect(await sendResultsMails(TEN_IST)).toBe(0)
    expect(mailedAt).not.toBeNull()
  })
})

/** Two events in one pass, with the claim kept per event as the database would (a release is a claim set back). */
function twoEvents(a: typeof EVENT, b: typeof EVENT) {
  const claims = new Map<string, Date | null>()
  mockDb.events.findMany.mockImplementation(async () => [a, b].filter((e) => !claims.get(e.id)))
  mockDb.events.updateMany.mockImplementation(async ({ where, data }: { where: { id: string; results_mailed_at: Date | null }; data: { results_mailed_at: Date | null } }) => {
    if ((claims.get(where.id) ?? null) !== where.results_mailed_at) return { count: 0 }
    claims.set(where.id, data.results_mailed_at)
    return { count: 1 }
  })
  return claims
}

describe("each event on its own", () => {
  const LATER = { ...EVENT, id: "e0000000-0000-4000-8000-000000000002", end_time: new Date("2026-11-27T02:00:00Z") }

  it("an event not yet at its 10:00 is skipped, not the end of the pass", async () => {
    // Sorted by end_time: the Toronto night ended first but its 10:00 is hours away; the IST night after it is due.
    const toronto = { ...EVENT, id: "e0000000-0000-4000-8000-000000000003", end_time: new Date("2026-11-26T17:00:00Z"), timezone: "America/Toronto" }
    const claims = twoEvents(toronto, EVENT)
    expect(await sendResultsMails(TEN_IST)).toBe(2)
    expect(claims.get(EVENT.id)).toEqual(TEN_IST)
    expect(claims.has(toronto.id)).toBe(false)
  })

  it("one event that throws is given back, and the next event is still mailed", async () => {
    const claims = twoEvents(EVENT, LATER)
    mockDb.organisation_members.findMany.mockRejectedValueOnce(new Error("pool timeout"))
    expect(await sendResultsMails(new Date("2026-11-27T05:00:00Z"))).toBe(2)
    expect(claims.get(EVENT.id)).toBeNull()
    expect(claims.get(LATER.id)).toEqual(new Date("2026-11-27T05:00:00Z"))
  })

  it("a night nobody got because the provider failed is given back for the next pass", async () => {
    const claims = twoEvents(EVENT, LATER)
    fetchStatus = () => 422
    expect(await sendResultsMails(TEN_IST)).toBe(0)
    expect(claims.get(EVENT.id)).toBeNull()
    fetchStatus = () => 200
    // Both nights are due by now (LATER ended 07:30 IST), and both owners get each: 2 x 2.
    expect(await sendResultsMails(new Date(TEN_IST.getTime() + 5 * 60_000))).toBe(4)
    expect(claims.get(EVENT.id)).toEqual(new Date(TEN_IST.getTime() + 5 * 60_000))
  })

  it("a partial send keeps the claim: the owner who got it is not mailed twice", async () => {
    fetchStatus = (to) => (to === "owner@blendn.app" ? 422 : 200)
    await sendResultsMails(TEN_IST)
    expect(mailedAt).toEqual(TEN_IST)
    expect(mockDb.events.updateMany).toHaveBeenCalledTimes(1)
  })

  it("a suppressed-only org keeps the claim: nobody to retry for", async () => {
    mockDb.email_suppressions.findUnique.mockResolvedValue({ reason: "unsubscribe" })
    expect(await sendResultsMails(TEN_IST)).toBe(0)
    expect(mailedAt).toEqual(TEN_IST)
  })
})

describe("what", () => {
  it("counts people, not rows: a second check-in and staff are not more people", async () => {
    world({ attendees: 6 })
    mockDb.event_check_ins.findMany.mockResolvedValue([
      ...Array.from({ length: 6 }, (_, i) => ({ user_id: `a${i}`, kind: "attendee" })),
      { user_id: "a0", kind: "attendee" },
      { user_id: "s1", kind: "staff" },
    ])
    await sendResultsMails(TEN_IST)
    expect(sent[0].text).toContain("6 people checked in on Blend’n.")
    expect(mockDb.event_check_ins.findMany.mock.calls[0][0].where).toEqual({ event_id: EVENT.id, check_in_time: { not: null } })
    // No mood messages: no mood line.
    expect(sent[0].text).not.toContain("room’s mood")
  })

  it("escapes the title in the HTML and links the footer's unsubscribe", async () => {
    mockDb.events.findMany.mockImplementation(async () => (mailedAt ? [] : [{ ...EVENT, title: `<b>Rock & "Roll"</b>` }]))
    await sendResultsMails(TEN_IST)
    expect(sent[0].html).toContain("&lt;b&gt;Rock &amp; &quot;Roll&quot;&lt;/b&gt;")
    expect(sent[0].html).not.toContain("<b>Rock")
    expect(sent[0].html).toMatch(/<a href="https:\/\/dashboard\.blendn\.app\/api\/email\/unsubscribe\?t=[^"]+"[^>]*>Unsubscribe from these mails<\/a>/)
    expect(sent[0].html).not.toContain("transactional email")
  })

  it.each([42, 0])("says why it came, in both parts: the morning after each night (%i checked in)", async (attendees) => {
    world({ attendees })
    await sendResultsMails(TEN_IST)
    for (const part of [sent[0].text, sent[0].html]) {
      expect(part).toContain("You get this the morning after each night your organization runs on Blend’n.")
      expect(part).not.toContain("a week after")
    }
  })

  it("12,480 checked in, a long title, the rating once 5 rated, the mood count; one button to the Overview", async () => {
    const title = "Thiruvananthapuram Indie Night: Third Edition Rooftop Session"
    world({ attendees: 12480, raters: [0, 1, 2, 4, 5], feedback: 318 })
    mockDb.events.findMany.mockImplementation(async () => (mailedAt ? [] : [{ ...EVENT, title }]))
    await sendResultsMails(TEN_IST)
    const [mail] = sent
    expect(mail.subject).toBe(`${title}: your night in numbers`)
    expect(mail.text).toContain("12,480 people checked in on Blend’n")
    expect(mail.text).toContain("4.1 average rating from 12 people")
    expect(mail.text).toContain("The room’s mood, from 318 chat messages, is on the results page.")
    expect(mail.text).toContain(`https://dashboard.blendn.app/dashboard/events/${EVENT.id}\n`)
    expect(mail.text).toContain("https://dashboard.blendn.app/dashboard/events/new")
    expect(mail.html).toContain("12,480")
    // One button (the bulletproof table cell), one plain "List your next" link.
    expect(mail.html.match(/bgcolor="#F05423"/g)).toHaveLength(1)
    expect(mail.html.match(/List your next night/g)).toHaveLength(1)
    expect(mail.html).not.toMatch(/Blend’n\+|Blend&rsquo;n\+|Plus|free month/i)
  })

  it("fewer than 5 checked in shows the floor text and never the number", async () => {
    world({ attendees: 3, raters: [0, 0, 1, 1, 0], feedback: 2 })
    await sendResultsMails(TEN_IST)
    const [mail] = sent
    expect(mail.text).toContain("Fewer than 5 people checked in on Blend’n")
    expect(mail.text).not.toMatch(/\b3 people/)
    // Two raters: no average, and the count is not said either.
    expect(mail.text).not.toMatch(/average rating from/)
    expect(mail.text).toContain("Guests are asked to rate the night today. The average shows on the results page once 5 people have rated")
    expect(mail.text).toContain("“fewer than 5”, so nobody can be picked out")
    expect(mail.html).toContain("Fewer than 5 people")
  })

  it("the mood count is the Overview's own: the same builder, host view, no quotes, and its figure as is", async () => {
    // The host's Mood panel prints "24 classified msgs" (exact for a host by the owner's ruling of 2026-11-13), so the
    // mail may say 24; a panel that held it back would hold it here.
    world({ attendees: 30, feedback: 24 })
    await sendResultsMails(TEN_IST)
    expect(mockDigest).toHaveBeenCalledWith(expect.objectContaining({ id: EVENT.id, title: EVENT.title, timezone: EVENT.timezone }), "host", null)
    expect(sent[0].text).toContain("The room’s mood, from 24 chat messages, is on the results page.")
    // Under the floor (D-066) the panel reads no mood, so the mail points to none: three messages from three people.
    world({ attendees: 3, feedback: 3, moodRead: false })
    sent = []
    await sendResultsMails(TEN_IST)
    expect(sent[0].text).not.toContain("room’s mood")
    // A total the builder holds back (a venue's shape) is never printed.
    mockDigest.mockResolvedValue({ total: { atLeast: 20 } })
    world({ attendees: 3 })
    mockDigest.mockResolvedValue({ total: { atLeast: 20 } })
    sent = []
    await sendResultsMails(TEN_IST)
    expect(sent[0].text).not.toContain("room’s mood")
  })

  it("carries one-click unsubscribe headers, the lifecycle tag, and no mailto without a reply inbox", async () => {
    await sendResultsMails(TEN_IST)
    const [mail] = sent
    expect(mail.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click")
    expect(mail.headers["List-Unsubscribe"]).toMatch(/^<https:\/\/dashboard\.blendn\.app\/api\/email\/unsubscribe\?t=[^>]+>$/)
    expect(mail.tags).toEqual([{ name: "kind", value: "results" }])
    // The address is not in the URL.
    expect(mail.headers["List-Unsubscribe"]).not.toContain("blendn.app/api/email/unsubscribe?t=owner")
    expect(decodeURIComponent(mail.headers["List-Unsubscribe"])).not.toMatch(/@blendn\.app/)
    expect(mail.text).toContain("Unsubscribe from these mails:")
  })

  it("adds a mailto only when a reply inbox exists", async () => {
    process.env.EMAIL_REPLY_TO = "hello@blendn.app"
    await sendResultsMails(TEN_IST)
    expect(sent[0].headers["List-Unsubscribe"]).toMatch(/^<https:[^>]+>, <mailto:hello@blendn\.app\?subject=unsubscribe>$/)
  })

  it("the token is over the canonical address, under this key only", () => {
    const token = unsubscribeToken({ id: "u1", email: " Admin@Blendn.app " })
    expect(verifyUnsubscribeToken(token, { id: "u1", email: "admin@blendn.app" })).toBe(true)
    const secret = process.env.NEXTAUTH_SECRET
    process.env.NEXTAUTH_SECRET = "y".repeat(40)
    expect(verifyUnsubscribeToken(token, { id: "u1", email: "admin@blendn.app" })).toBe(false)
    process.env.NEXTAUTH_SECRET = secret
  })

  it("each recipient's link is their own token, over their canonical address", async () => {
    await sendResultsMails(TEN_IST)
    for (const mail of sent) {
      const token = decodeURIComponent(/\?t=([^>]+)>/.exec(mail.headers["List-Unsubscribe"])![1])
      const user = mail.to[0] === "owner@blendn.app" ? OWNER : ADMIN
      expect(verifyUnsubscribeToken(token, { id: user.id, email: user.email })).toBe(true)
      const other = user === OWNER ? ADMIN : OWNER
      expect(verifyUnsubscribeToken(token, { id: user.id, email: other.email })).toBe(false)
    }
  })
})

describe("zero check-ins (Fable advisor pick, 2026-11-26)", () => {
  it("the org's first mailed night: one 'no check-ins on Blend’n' mail with the door QR step", async () => {
    world({ attendees: 0 })
    await sendResultsMails(TEN_IST)
    expect(sent).toHaveLength(2)
    expect(sent[0].subject).toBe("Friday at Toit: no check-ins on Blend’n")
    expect(sent[0].text).toContain("Nobody checked in on Blend’n at Friday at Toit")
    expect(sent[0].text).toContain("“QR & link”")
    expect(sent[0].text).toContain("/dashboard/events/new")
    expect(sent[0].tags).toEqual([{ name: "kind", value: "results" }])
  })

  it("an org already mailed for another night: claimed, and silent", async () => {
    world({ attendees: 0 })
    mockDb.events.count.mockResolvedValue(1)
    expect(await sendResultsMails(TEN_IST)).toBe(0)
    expect(sent).toHaveLength(0)
    expect(mailedAt).not.toBeNull()
    expect(mockDb.events.count.mock.calls[0][0].where).toMatchObject({
      organizer_org_id: ORG,
      id: { not: EVENT.id },
      results_mailed_at: { not: null },
    })
  })
})

it("never throws: it runs on a timer in the server process", async () => {
  mockDb.events.findMany.mockRejectedValue(new Error("db down"))
  await expect(sendResultsMails(TEN_IST)).resolves.toBe(0)
})

/*
 * SCRUM-1526: the printed leave-behind promises "how many actually met". The figure is the Overview's own: its
 * "Did people meet" panel's "Met someone" row, through the same read (`eventInsights`) and so the same floor. Below the
 * floor the mail has no met line at all; above it with nobody met, what the panel says for that case.
 */
describe("met someone (SCRUM-1526)", () => {
  const met = (count: number, pct: number): Funnel => ({ held: false, met: { count, pct } })
  /** The HTML as read: its stylesheet and attributes carry pixel sizes, hex colours and "100%", not figures. */
  const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]*>/g, " ")
  const mailed = async () => {
    expect(await sendResultsMails(TEN_IST)).toBe(2)
    return sent[0]
  }

  it("reads the night through the Overview's own function, for this event", async () => {
    await sendResultsMails(TEN_IST)
    expect(mockInsights).toHaveBeenCalledWith(EVENT.id)
  })

  it("above the floor: the Overview's figure as a sentence, in the text and the HTML", async () => {
    world({ attendees: 42, funnel: met(12, 29) })
    const mail = await mailed()
    expect(mail.text).toContain("\n12 people met someone, 29% of those who came.\n")
    expect(mail.html).toContain("12 people met someone, 29% of those who came.")
    // In the funnel's order: after who came, before the rating.
    expect(mail.text.indexOf("checked in on Blend’n.")).toBeLessThan(mail.text.indexOf("met someone"))
    expect(mail.text.indexOf("met someone")).toBeLessThan(mail.text.indexOf("rate the night"))
    expect(mail.html.indexOf("checked in on Blend’n.")).toBeLessThan(mail.html.indexOf("met someone"))
    expect(mail.html.indexOf("met someone")).toBeLessThan(mail.html.indexOf("rate the night"))
    // No dashboard row dropped between sentences.
    for (const part of [mail.text, visible(mail.html)]) expect(part).not.toMatch(/Met someone:|·/)
  })

  it("a large night prints the count as the Overview does (en-US grouping)", async () => {
    world({ attendees: 12480, funnel: met(6240, 50) })
    const mail = await mailed()
    expect(mail.text).toContain("6,240 people met someone, 50% of those who came.")
    expect(mail.html).toContain("6,240 people met someone, 50% of those who came.")
  })

  it("below the floor: no met line at all, no zero, no held figure", async () => {
    world({ attendees: 7, funnel: { held: true, floor: 8 } })
    const mail = await mailed()
    for (const part of [mail.text, mail.html]) {
      expect(part).not.toMatch(/met someone/i)
      expect(part).not.toMatch(/held back|connection/i)
    }
  })

  it("above the floor with nobody met: only the panel's own sentence for that case, no zero in front of it", async () => {
    world({ attendees: 9, funnel: met(0, 0) })
    const mail = await mailed()
    const line = "No connections: a pair counts once both say yes."
    expect(mail.text).toContain(`\n${line}\n`)
    expect(mail.html).toContain(`>${line}<`)
    for (const part of [mail.text, visible(mail.html)]) expect(part).not.toMatch(/met someone|\b0 people|0%|·/i)
  })

  it("counts only: nothing of the funnel but the met stage reaches the mail", async () => {
    mockInsights.mockResolvedValue({
      attendees: 42,
      funnel: { held: false, met: { count: 12, pct: 29 }, reachedOut: { count: 20, pct: 48 }, connections: 777, byWay: { waves: 555, lobby: 0, requests: 0 } },
      lobby: { posts: 333 },
    })
    const mail = await mailed()
    expect(visible(mail.html)).toContain("12 people met someone, 29% of those who came.")
    for (const part of [mail.text, visible(mail.html)]) expect(part).not.toMatch(/777|555|333|\b20\b|48%/)
  })

  it("an insights read that throws costs the met line, not the mail, and says so in the log", async () => {
    // A huge night's connectionCounts past the 8 s statement timeout, or a pool timeout: the rest of the mail still goes.
    const error = jest.spyOn(console, "error").mockImplementation(() => {})
    world({ attendees: 42, funnel: met(12, 29) })
    mockInsights.mockRejectedValue(new Error("canceling statement due to statement timeout"))
    expect(await sendResultsMails(TEN_IST)).toBe(2)
    expect(sent[0].text).toContain("42 people checked in on Blend’n.")
    expect(sent[0].text).not.toMatch(/met someone/i)
    expect(mailedAt).toEqual(TEN_IST)
    expect(error.mock.calls.flat().join(" ")).toMatch(/Results mail: met line left out[\s\S]*e0000000-0000-4000-8000-000000000001[\s\S]*statement timeout/)
    error.mockRestore()
  })

  it("is read once per night, not per recipient", async () => {
    await sendResultsMails(TEN_IST)
    expect(mockInsights).toHaveBeenCalledTimes(1)
  })

  it("the zero check-in mail is unchanged: no met line, and no insights read behind it", async () => {
    world({ attendees: 0, funnel: { held: true, floor: 8 } })
    expect(await sendResultsMails(TEN_IST)).toBe(2)
    expect(sent[0].text).not.toMatch(/met someone/i)
    expect(mockInsights).not.toHaveBeenCalled()
  })
})
