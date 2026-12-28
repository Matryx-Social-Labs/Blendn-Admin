/*
 * A report reaching a human, and what the human can do about it.
 *
 * `user_reports`, `message_reports` and `event_reports` were written by mobile
 * routes and
 * read by nothing at all — so the tests that matter here are less about
 * rendering and more about the decisions: who may take them, what they write,
 * and which ones a row is even allowed to offer.
 */
const tx = {
  user_reports: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  message_reports: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  event_reports: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  chat_messages: { update: jest.fn() },
  user: { update: jest.fn() },
  mobile_refresh_tokens: { updateMany: jest.fn() },
  push_tokens: { deleteMany: jest.fn() },
  event_check_ins: { findFirst: jest.fn().mockResolvedValue(null) },
  chat_group_members: { updateMany: jest.fn() },
}

const mockDb = {
  $queryRaw: jest.fn((): Promise<Record<string, unknown>[]> => mockSessionRows(mockDb.user.findUnique())),
  // requireAdmin reads the role from the database (lib/current-user.ts): here, the session's own.
  user: { findUnique: jest.fn(async () => ({ role: (await mockAuth()).user.role, suspended_at: null, deletedAt: null, password_changed_at: null, sessions_revoked_at: null })) },
  user_reports: { findMany: jest.fn(), findUnique: jest.fn(), groupBy: jest.fn() },
  message_reports: { findMany: jest.fn(), findUnique: jest.fn(), groupBy: jest.fn() },
  event_reports: { findMany: jest.fn(), findUnique: jest.fn(), groupBy: jest.fn() },
  chat_messages: { findMany: jest.fn(), findUnique: jest.fn() },
  private_messages: { findMany: jest.fn(), findUnique: jest.fn() },
  board_posts: { findMany: jest.fn() },
  board_requests: { findMany: jest.fn() },
  $transaction: jest.fn(),
}

jest.mock("@/lib/db", () => ({ db: mockDb }))

const mockAuth = jest.fn()
jest.mock("@/lib/auth", () => ({ getAuth: async () => { const s = await mockAuth(); return s?.user ? { ...s, user: { signedInAt: Date.now(), ...s.user } } : s } }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

const mockAuditLog = jest.fn()
jest.mock("@/lib/audit-log", () => ({
  auditLog: (...a: unknown[]) => mockAuditLog(...a),
  auditInTx: (_tx: unknown, entry: unknown) => mockAuditLog(entry),
}))

const emitChatMessageHidden = jest.fn()
const evictUserSockets = jest.fn()
jest.mock("@/lib/socket-server", () => ({ emitChatMessageHidden, evictUserSockets }))

const mockTellCheckedOut = jest.fn()
jest.mock("@/lib/checkout", () => ({
  writeCheckouts: async () => ({}),
  tellCheckedOut: (...a: unknown[]) => mockTellCheckedOut(...a),
}))
const mockNotifyReportActioned = jest.fn(async (_reporterId: string) => true)
jest.mock("@/lib/push-notifications", () => ({
  ...jest.requireActual("@/lib/push-notifications"),
  notifyReportActioned: (reporterId: string) => mockNotifyReportActioned(reporterId),
}))

import { revalidatePath } from "next/cache"

import { getReportQueue, resolveReport } from "@/app/dashboard/moderation/reports/actions"
import { logger } from "@/lib/logger"
import { mockSessionRows } from "./support/session-account"

const T0 = new Date("2026-08-10T12:00:00.000Z")

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "admin1", role: "app_admin" } })
  mockDb.user_reports.findMany.mockResolvedValue([])
  mockDb.message_reports.findMany.mockResolvedValue([])
  mockDb.event_reports.findMany.mockResolvedValue([])
  mockDb.user_reports.groupBy.mockResolvedValue([])
  mockDb.message_reports.groupBy.mockResolvedValue([])
  mockDb.event_reports.groupBy.mockResolvedValue([])
  mockDb.chat_messages.findMany.mockResolvedValue([])
  mockDb.private_messages.findMany.mockResolvedValue([])
  mockDb.board_posts.findMany.mockResolvedValue([])
  mockDb.board_requests.findMany.mockResolvedValue([])
  mockDb.$transaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx))
})

describe("getReportQueue", () => {
  it("refuses anyone who is not a platform admin", async () => {
    // A server action is a POST endpoint dispatched by action id, with the page
    // component nowhere in the path — the page's redirect guards the view, not
    // this. And this returns private message content beside real names.
    mockAuth.mockResolvedValue({ user: { id: "o1", role: "organizer" } })
    await expect(getReportQueue()).rejects.toThrow(/forbidden/i)
    expect(mockDb.user_reports.findMany).not.toHaveBeenCalled()
  })

  it("returns both kinds in one queue, oldest first inside a severity", async () => {
    mockDb.user_reports.findMany.mockResolvedValue([
      {
        id: "ur1",
        created_at: new Date(T0.getTime() - 60 * 60 * 1000),
        reason: "harassment",
        description: null,
        reviewed_by: null,
        reporter: { name: "Reporter", email: "r@b.com" },
        reported: { id: "u9", name: "Subject", email: "s@b.com", suspended_at: null },
      },
    ])
    mockDb.message_reports.findMany.mockResolvedValue([
      {
        id: "mr1",
        created_at: new Date(T0.getTime() - 10 * 60 * 60 * 1000),
        // The same severity as ur1's harassment: across severities, S1 leads.
        reason: "hate_speech",
        description: "said something vile",
        message_id: "m1",
        message_type: "group",
        reviewed_by: null,
        reporter: { name: "Reporter", email: "r@b.com" },
      },
    ])
    mockDb.chat_messages.findMany.mockResolvedValue([
      {
        id: "m1",
        content: "vile thing",
        deleted_at: null,
        user: { id: "u8", name: "Author", email: "a@b.com", suspended_at: null },
        chat_group: { event_id: "e1", event: { title: "Techno Tuesday" } },
      },
    ])

    const { rows } = await getReportQueue()
    expect(rows.map((r) => r.id)).toEqual(["mr1", "ur1"])
    expect(rows[0].excerpt).toBe("vile thing")
    expect(rows[0].eventTitle).toBe("Techno Tuesday")
    expect(rows[1].kind).toBe("user")
  })

  it("resolves a reported message's author across both message tables", async () => {
    // `message_id` carries no foreign key — it points at one of two tables,
    // discriminated by `message_type` — so nothing resolves the author for us.
    mockDb.message_reports.findMany.mockResolvedValue([
      {
        id: "mr2",
        created_at: T0,
        reason: "abuse",
        description: null,
        message_id: "p1",
        message_type: "private",
        reviewed_by: null,
        reporter: { name: "R", email: "r@b.com" },
      },
    ])
    mockDb.private_messages.findMany.mockResolvedValue([
      {
        id: "p1",
        message_text: "a DM",
        sender: { id: "u7", name: "DM Author", email: "d@b.com", suspended_at: new Date() },
      },
    ])

    const [row] = (await getReportQueue()).rows
    expect(row.subjectId).toBe("u7")
    expect(row.subjectName).toBe("DM Author")
    expect(row.subjectSuspended).toBe(true)
    expect(row.messageType).toBe("private")
  })

  it("survives a message deleted between the report and the review", async () => {
    // The row still has to render, and it has to say the message is gone rather
    // than show an empty quotation.
    mockDb.message_reports.findMany.mockResolvedValue([
      {
        id: "mr3",
        created_at: T0,
        reason: "abuse",
        description: null,
        message_id: "gone",
        message_type: "group",
        reviewed_by: null,
        reporter: { name: "R", email: "r@b.com" },
      },
    ])

    const [row] = (await getReportQueue()).rows
    expect(row.excerpt).toBeNull()
    expect(row.subjectId).toBeNull()
    expect(row.subjectName).toBe("Deleted account")
  })

  it("counts both tables into one per-status total", async () => {
    mockDb.user_reports.groupBy.mockResolvedValue([{ status: "pending", _count: { _all: 3 } }])
    mockDb.message_reports.groupBy.mockResolvedValue([{ status: "pending", _count: { _all: 4 } }])
    expect((await getReportQueue()).counts.pending).toBe(7)
  })
})

describe("getReportQueue — board rows", () => {
  const person = (id: string) => ({ id, name: `Name ${id}`, email: `${id}@b.com`, suspended_at: null })
  const boardReport = (id: string, type: "board_post" | "board_request", messageId: string, over = {}) => ({
    id,
    created_at: T0,
    reason: "harassment",
    description: null,
    message_id: messageId,
    message_type: type,
    excerpt: null,
    reviewed_by: null,
    reporter_id: "rep",
    reporter: { name: "Reporter", email: "r@b.com" },
    ...over,
  })
  const post = (over = {}) => ({
    id: "bp1",
    kind: "offer",
    body: "two seats, insta first",
    deleted_at: null,
    moderation_status: "reported",
    event_id: "e1",
    event: { title: "Techno Tuesday" },
    author: person("author"),
    ...over,
  })

  it("names a board post's kind and author, and offers removal while it stands", async () => {
    mockDb.message_reports.findMany.mockResolvedValue([boardReport("r1", "board_post", "bp1")])
    mockDb.board_posts.findMany.mockResolvedValue([post()])
    const [row] = (await getReportQueue()).rows
    expect(row).toMatchObject({
      messageType: "board_post",
      boardKind: "offer",
      subjectId: "author",
      excerpt: "two seats, insta first",
      eventId: "e1",
      gone: false,
      removable: true,
      messageDeleted: false,
    })
  })

  it("prefers the words as reported over the post as it reads now", async () => {
    mockDb.message_reports.findMany.mockResolvedValue([
      boardReport("r1", "board_post", "bp1", { excerpt: "what it said then" }),
    ])
    mockDb.board_posts.findMany.mockResolvedValue([post({ body: "edited since" })])
    expect((await getReportQueue()).rows[0].excerpt).toBe("what it said then")
  })

  it("still offers removal on a post its author withdrew, and not on one already removed", async () => {
    mockDb.message_reports.findMany.mockResolvedValue([
      boardReport("r1", "board_post", "bp1"),
      boardReport("r2", "board_post", "bp2"),
    ])
    mockDb.board_posts.findMany.mockResolvedValue([
      post({ id: "bp1", deleted_at: new Date() }),
      post({ id: "bp2", deleted_at: new Date(), moderation_status: "removed" }),
    ])
    const rows = (await getReportQueue()).rows
    expect(rows.find((r) => r.id === "r1")).toMatchObject({ messageDeleted: true, removable: true })
    expect(rows.find((r) => r.id === "r2")).toMatchObject({ messageDeleted: true, removable: false })
  })

  it("says an erased post or ask is gone, and offers nothing to remove", async () => {
    mockDb.message_reports.findMany.mockResolvedValue([
      boardReport("r1", "board_post", "gone-post"),
      boardReport("r2", "board_request", "gone-ask"),
    ])
    const rows = (await getReportQueue()).rows
    expect(rows.find((r) => r.id === "r1")).toMatchObject({ gone: true, removable: false, excerpt: null, subjectId: null })
    expect(rows.find((r) => r.id === "r2")).toMatchObject({ gone: true, excerpt: null, subjectId: null })
  })

  it("reports an ask about whichever of its two people did not file it", async () => {
    mockDb.message_reports.findMany.mockResolvedValue([
      boardReport("r1", "board_request", "ask1", { reporter_id: "author" }),
    ])
    mockDb.board_requests.findMany.mockResolvedValue([
      { id: "ask1", message: null, event_id: "e1", event: { title: "T" }, from: person("asker"), to: person("author") },
    ])
    const [row] = (await getReportQueue()).rows
    expect(row).toMatchObject({ subjectId: "asker", gone: false, excerpt: null, removable: false })
  })

  it("counts the reports that name the same thing", async () => {
    mockDb.message_reports.findMany.mockResolvedValue([boardReport("r1", "board_post", "bp1")])
    mockDb.board_posts.findMany.mockResolvedValue([post()])
    mockDb.message_reports.groupBy.mockImplementation((args: { by: string[] }) =>
      Promise.resolve(args.by[0] === "message_id" ? [{ message_id: "bp1", _count: { _all: 3 } }] : [])
    )
    expect((await getReportQueue()).rows[0].sameSubject).toBe(3)
  })
})

describe("resolveReport", () => {
  const pendingUserReport = { id: "ur1", status: "pending", reported_id: "u9" }
  const pendingGroupReport = {
    id: "mr1",
    status: "pending",
    message_id: "m1",
    message_type: "group",
  }

  it("refuses anyone who is not a platform admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "o1", role: "organizer" } })
    await expect(resolveReport("user", "ur1", "suspend")).rejects.toThrow(/forbidden/i)
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })

  it("refuses a report another admin already actioned", async () => {
    // Two people working the queue at once would otherwise both act on it, and
    // the second click would suspend an account for a report already dismissed.
    mockDb.user_reports.findUnique.mockResolvedValue({ ...pendingUserReport, status: "resolved" })
    await expect(resolveReport("user", "ur1", "suspend")).rejects.toThrow(/Someone else decided this/)
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })

  it("suspending reaches every channel a suspended person could still act through", async () => {
    /*
     * This test used to assert `session.deleteMany()` and pass — against a
     * statement that could never do anything, because the strategy is `jwt` and
     * there are no `Session` rows. So the test agreed with the code and both
     * were wrong, while the reviewer's UI said suspension "blocks the account
     * everywhere and signs it out".
     *
     * Each channel has its own assertion, because "everywhere"
     * is only checkable as a list. `__tests__/suspension-blast-radius.test.ts`
     * holds the other half: the four gates that have to read it.
     */
    mockDb.user_reports.findUnique.mockResolvedValue(pendingUserReport)
    await resolveReport("user", "ur1", "suspend")

    // The fact.
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "u9" },
        data: expect.objectContaining({ suspended_by: "admin1" }),
      })
    )
    // No new app session. Access tokens are verified without a database read,
    // so without this a suspended account keeps signing in for thirty days.
    expect(tx.mobile_refresh_tokens.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: "u9", revoked_at: null } })
    )
    // No notifications.
    expect(tx.push_tokens.deleteMany).toHaveBeenCalledWith({ where: { user_id: "u9" } })
    // Out of the event or venue they are in (here, none is open).
    expect(tx.event_check_ins.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: "u9", status: "checked_in" } })
    )
    // And the connection that already exists, which no row reaches.
    expect(evictUserSockets).toHaveBeenCalledWith("u9")
    // No posting, in any room.
    expect(tx.chat_group_members.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ user_id: "u9" }),
        data: { status: "banned" },
      })
    )
  })

  it("dismissing records that a human looked and did nothing", async () => {
    mockDb.user_reports.findUnique.mockResolvedValue(pendingUserReport)
    await resolveReport("user", "ur1", "dismiss")

    expect(tx.user_reports.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "reviewed", reviewed_by: "admin1" }),
      })
    )
    expect(tx.user.update).not.toHaveBeenCalled()
  })

  it("separates 'looked at' from 'acted on' in the status", async () => {
    // `reviewed` and `resolved` are the difference between "we found nothing"
    // and "we removed it" — the question that gets asked six weeks later.
    mockDb.message_reports.findUnique.mockResolvedValue(pendingGroupReport)
    await resolveReport("message", "mr1", "remove_message")
    expect(tx.message_reports.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "resolved" }) })
    )
    expect(tx.chat_messages.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "m1" } })
    )
  })

  it("tells the room a removed message is gone", async () => {
    /*
     * Driven from a phone: the report landed, the admin pressed Remove, the
     * row got `deleted_at`, and the message stayed on the reporter's screen
     * until the next reload. The flag queue's twin already emitted; this did
     * not.
     */
    mockDb.message_reports.findUnique.mockResolvedValue(pendingGroupReport)
    mockDb.chat_messages.findUnique.mockResolvedValue({ user_id: "u9", chat_group_id: "g1" })
    await resolveReport("message", "mr1", "remove_message")
    expect(emitChatMessageHidden).toHaveBeenCalledWith("g1", "m1", "u9")
    expect(tx.chat_messages.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ deleted_by: "admin1" }) })
    )
  })

  it("will not try to remove a private message", async () => {
    // `private_messages` has no `deleted_at`, so there is nothing to set. The
    // button is hidden for DMs; this is the server refusing to be asked anyway.
    mockDb.message_reports.findUnique.mockResolvedValue({
      ...pendingGroupReport,
      message_type: "private",
    })
    await expect(resolveReport("message", "mr1", "remove_message")).rejects.toThrow(
      /only a room message or a Lobby post/i
    )
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })

  it("will not suspend when the reported message no longer exists", async () => {
    // Fails loudly rather than suspending whoever `null` resolves to.
    mockDb.message_reports.findUnique.mockResolvedValue(pendingGroupReport)
    mockDb.chat_messages.findUnique.mockResolvedValue(null)
    await expect(resolveReport("message", "mr1", "suspend")).rejects.toThrow(/no longer exists/i)
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })

  // What the suspended person is told is the report's reason as a fixed category (SCRUM-1174).
  it.each([
    ["user", "harassment", "harassment"],
    ["message", "spam", "spam"],
    ["user", "he was rude to me at the bar", "guidelines"],
  ] as const)("a %s report for %j suspends with the category %j", async (kind, reason, category) => {
    if (kind === "user") mockDb.user_reports.findUnique.mockResolvedValue({ ...pendingUserReport, reason })
    else {
      mockDb.message_reports.findUnique.mockResolvedValue({ ...pendingGroupReport, reason })
      mockDb.chat_messages.findUnique.mockResolvedValue({ user_id: "u9", chat_group_id: "g1" })
    }
    await resolveReport(kind, kind === "user" ? "ur1" : "mr1", "suspend")
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "u9" }, data: expect.objectContaining({ suspension_reason: category }) })
    )
  })

  it("reinstating clears the suspension", async () => {
    mockDb.user_reports.findUnique.mockResolvedValue(pendingUserReport)
    await resolveReport("user", "ur1", "reinstate")
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "u9" },
      data: { suspended_at: null, suspended_by: null, suspension_reason: null },
    })
  })

  it("reinstating works on a report that was already resolved — that is when it is offered", async () => {
    /*
     * The table offers Reinstate only on resolved rows ("a suspension that can
     * only be reversed by an engineer with database access is not reversible
     * in any sense the product can rely on"), and the already-reviewed guard
     * refused exactly that row — every Reinstate 500'd. Found by suspending
     * someone and trying to undo it.
     */
    mockDb.user_reports.findUnique.mockResolvedValue({ ...pendingUserReport, status: "resolved" })
    await resolveReport("user", "ur1", "reinstate")
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "u9" },
      data: { suspended_at: null, suspended_by: null, suspension_reason: null },
    })
    // The report's own verdict stands; only the suspension is lifted.
    expect(tx.user_reports.updateMany).not.toHaveBeenCalled()
  })

  it("a suspension stands when telling the room fails", async () => {
    // By then it is committed: an error here would tell the admin it had failed, and the reporter nothing.
    const logged = jest.spyOn(logger, "error").mockImplementation(() => undefined)
    mockDb.user_reports.findUnique.mockResolvedValue({ ...pendingUserReport, reporter_id: "r1" })
    tx.event_check_ins.findFirst.mockResolvedValueOnce({ id: "ci1" })
    mockTellCheckedOut.mockRejectedValueOnce(new Error("the room is out of reach"))

    await expect(resolveReport("user", "ur1", "suspend")).resolves.toBeUndefined()

    expect(mockTellCheckedOut).toHaveBeenCalledTimes(1)
    expect(mockNotifyReportActioned).toHaveBeenCalledWith("r1")
    expect(revalidatePath).toHaveBeenCalledWith("/dashboard/moderation/reports")
    expect(revalidatePath).toHaveBeenCalledWith("/dashboard/moderation")
    // The report's id and the error's message, and nothing of the person.
    expect(logged.mock.calls).toEqual([[expect.any(String), { reportId: "ur1", error: "the room is out of reach" }]])
    logged.mockRestore()
  })

  it("writes every decision to the audit log", async () => {
    mockDb.user_reports.findUnique.mockResolvedValue(pendingUserReport)
    await resolveReport("user", "ur1", "suspend")
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "admin1",
        action: "report.suspend",
        resource: "user_report",
        resourceId: "ur1",
      })
    )
  })
})
