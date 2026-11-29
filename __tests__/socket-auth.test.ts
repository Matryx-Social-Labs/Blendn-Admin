const mockDb = {
  chat_group_members: { findUnique: jest.fn() },
  private_conversations: { findUnique: jest.fn() },
  events: { findFirst: jest.fn(), findUnique: jest.fn() },
  event_rsvps: { findFirst: jest.fn() },
  user: { findUnique: jest.fn() },
  organisation_members: { findMany: jest.fn() },
}

jest.mock("@/lib/db", () => ({ db: mockDb }))

import { chatJoinDenial, canJoinConversation, canJoinEvent } from "@/lib/socket-auth"

const USER = "user_self"
const OTHER = "user_other"
const CHAT_ID = "11111111-1111-1111-1111-111111111111"
const CONVO_ID = "22222222-2222-2222-2222-222222222222"
const EVENT_ID = "33333333-3333-3333-3333-333333333333"

beforeEach(() => {
  jest.clearAllMocks()
  // An attendee with no memberships, unless a test says otherwise.
  mockDb.user.findUnique.mockResolvedValue({ role: "attendee" })
  mockDb.organisation_members.findMany.mockResolvedValue([])
})

describe("chatJoinDenial", () => {
  it("refuses the room of a hidden event, whatever the membership says (SCRUM-8)", async () => {
    // A suspended organiser's events flip to draft; a draft has no room.
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "active", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 1 }, status: "draft", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.not.toBeNull()
  })

  it("denies a non-member", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(null)
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.not.toBeNull()
  })

  it("allows an active member", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "active", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 1 }, status: "published", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.toBeNull()
  })

  it("allows a muted member (muting blocks writes, not reads)", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "muted", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 1 }, status: "published", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.toBeNull()
  })

  it("denies a banned member", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "banned", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 1 }, status: "published", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.not.toBeNull()
  })

  it("refuses a member row with no check-in behind it, saying why (D-064)", async () => {
    // An RSVP wrote the row; nobody runs the event for this attendee.
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "active", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 0 }, status: "published", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    mockDb.events.findUnique.mockResolvedValue({ kind: "event", organizer_org_id: "org-1", start_time: new Date(), venue: null })
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.toMatchObject({ denial: "check_in_required", hasRow: true })
  })

  it("lets in somebody who runs the event with no check-in", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "active", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 0 }, status: "published", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    mockDb.events.findUnique.mockResolvedValue({ kind: "event", organizer_org_id: "org-1", start_time: new Date(), venue: null })
    mockDb.organisation_members.findMany.mockResolvedValue([{ org_id: "org-1", role: "staff" }])
    await expect(chatJoinDenial(USER, CHAT_ID)).resolves.toBeNull()
  })

  it("scopes the lookup to the requesting user, not just the group", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue({ status: "active", chat_group: { kind: "event", event: { id: EVENT_ID, kind: "event", _count: { check_ins: 1 }, status: "published", deleted_at: null, end_time: new Date(Date.now() + 86_400_000) } } })
    await chatJoinDenial(USER, CHAT_ID)
    expect(mockDb.chat_group_members.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          chat_group_id_user_id: { chat_group_id: CHAT_ID, user_id: USER },
        },
      })
    )
  })
})

describe("canJoinConversation", () => {
  it("denies a non-existent conversation", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue(null)
    await expect(canJoinConversation(USER, CONVO_ID)).resolves.toBe(false)
  })

  it("allows user1", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue({
      user1_id: USER,
      user2_id: OTHER,
    })
    await expect(canJoinConversation(USER, CONVO_ID)).resolves.toBe(true)
  })

  it("allows user2", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue({
      user1_id: OTHER,
      user2_id: USER,
    })
    await expect(canJoinConversation(USER, CONVO_ID)).resolves.toBe(true)
  })

  it("denies a third party — the DM eavesdropping case", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue({
      user1_id: OTHER,
      user2_id: "user_third",
    })
    await expect(canJoinConversation(USER, CONVO_ID)).resolves.toBe(false)
  })
})

describe("canJoinEvent", () => {
  it("denies a non-existent event", async () => {
    mockDb.events.findFirst.mockResolvedValue(null)
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
  })

  it("denies a hidden event's counter, public or not (SCRUM-8)", async () => {
    mockDb.events.findFirst.mockResolvedValue({ visibility: "public", status: "draft", organizer_id: OTHER })
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
  })

  it("allows any authenticated user into a public event", async () => {
    // The mobile client subscribes on opening an event detail modal, without
    // checking in — this carve-out keeps the live attendee counter working.
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "public",
      organizer_id: OTHER,
    })
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(true)
    expect(mockDb.event_rsvps.findFirst).not.toHaveBeenCalled()
  })

  it("allows any authenticated user into an unlisted event", async () => {
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "unlisted",
      organizer_id: OTHER,
    })
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(true)
  })

  it("denies a stranger from a private event", async () => {
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "private",
      organizer_id: OTHER,
    })
    mockDb.event_rsvps.findFirst.mockResolvedValue(null)
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
  })

  it("does not let the creator in by authorship: outside the running org they are a stranger (SCRUM-1250)", async () => {
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "private",
      organizer_id: USER,
      kind: "event",
      organizer_org_id: "org_nightshift",
      venue: null,
    })
    mockDb.user.findUnique.mockResolvedValue({ role: "organizer" })
    mockDb.event_rsvps.findFirst.mockResolvedValue(null)
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
  })

  it("allows a colleague at the organisation running a private event — access is org-shaped", async () => {
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "private",
      organizer_id: OTHER,
      kind: "event",
      organizer_org_id: "org_nightshift",
      venue: null,
    })
    mockDb.user.findUnique.mockResolvedValue({ role: "organizer" })
    mockDb.organisation_members.findMany.mockResolvedValue([{ org_id: "org_nightshift", role: "owner" }])
    mockDb.event_rsvps.findFirst.mockResolvedValue(null)
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(true)
  })

  it("denies an organiser from a different organisation", async () => {
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "private",
      organizer_id: OTHER,
      kind: "event",
      organizer_org_id: "org_nightshift",
      venue: null,
    })
    mockDb.user.findUnique.mockResolvedValue({ role: "organizer" })
    mockDb.organisation_members.findMany.mockResolvedValue([{ org_id: "org_elsewhere", role: "owner" }])
    mockDb.event_rsvps.findFirst.mockResolvedValue(null)
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
  })

  it("allows an RSVP'd attendee into a private event", async () => {
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "private",
      organizer_id: OTHER,
    })
    mockDb.event_rsvps.findFirst.mockResolvedValue({ id: "rsvp_1" })
    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(true)
  })

  it("only counts a going/maybe RSVP — declining must not grant access", async () => {
    // rsvp_status includes `not_going`. Treating any RSVP row as access would
    // hand a live attendance feed to someone who explicitly declined.
    mockDb.events.findFirst.mockResolvedValue({
      visibility: "private",
      organizer_id: OTHER,
    })
    mockDb.event_rsvps.findFirst.mockResolvedValue(null)

    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
    expect(mockDb.event_rsvps.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { in: ["going", "maybe"] } }),
      })
    )
  })

  it("excludes soft-deleted events", async () => {
    mockDb.events.findFirst.mockResolvedValue(null)

    await expect(canJoinEvent(USER, EVENT_ID)).resolves.toBe(false)
    expect(mockDb.events.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deleted_at: null }),
      })
    )
  })
})

describe("malformed room IDs", () => {
  // Room ID columns are `@db.Uuid`, so Prisma throws on a non-UUID string
  // instead of returning null. These must reject, never resolve true: `guardJoin`
  // refuses a non-uuid before asking, and answers any rejection that gets past
  // it as "try again" (SCRUM-1402) rather than letting it crash the process.
  const prismaError = new Error("Inconsistent column data: Error creating UUID")

  it("propagates the error from chatJoinDenial rather than resolving null", async () => {
    mockDb.chat_group_members.findUnique.mockRejectedValue(prismaError)
    await expect(chatJoinDenial(USER, "not-a-uuid")).rejects.toThrow()
  })

  it("propagates the error from canJoinConversation", async () => {
    mockDb.private_conversations.findUnique.mockRejectedValue(prismaError)
    await expect(canJoinConversation(USER, "not-a-uuid")).rejects.toThrow()
  })

  it("propagates the error from canJoinEvent", async () => {
    mockDb.events.findFirst.mockRejectedValue(prismaError)
    await expect(canJoinEvent(USER, "not-a-uuid")).rejects.toThrow()
  })
})
