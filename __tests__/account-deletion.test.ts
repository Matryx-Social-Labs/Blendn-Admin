// What this file proves is the erasure; who may delete (the re-auth proof) is deletion-reauth.itest.ts.
jest.mock("@/lib/deletion-reauth", () => ({ deletionReauthRefusal: async () => null }))
jest.mock("@/lib/cities", () => jest.requireActual("./support/empty-catalogue"))
process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"

/*
 * What "delete my account" actually removes.
 *
 * The `User` row is deliberately kept and anonymised rather than deleted:
 * `organized_events`, `chat_messages` and several other relations cascade on
 * `User`, so a hard delete would destroy other people's event and chat history
 * to honour one person's request. That decision is right, and it has a cost —
 * nothing is removed automatically, so every new column on `profiles` is a
 * field that survives deletion until somebody remembers it.
 *
 * `goals` and `looking_for` already survived one release that way. The second
 * test below is the one that stops it happening again: it reads the schema and
 * fails when a field is neither scrubbed nor explicitly listed as kept.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

const mockDb = {
  user: { update: jest.fn().mockReturnValue({ op: "user.update" }) },
  profiles: { updateMany: jest.fn() },
  user_interests: { deleteMany: jest.fn() },
  this_or_that_answers: { deleteMany: jest.fn() },
  // Two open RSVPs on future events, read before the transaction; both go.
  event_rsvps: { findMany: jest.fn().mockResolvedValue([{ event_id: "ev-1" }, { event_id: "ev-2" }]), deleteMany: jest.fn() },
  event_match_preferences: { deleteMany: jest.fn() },
  // Memberships are marked left, never deleted: the pseudonym lives on the row.
  chat_group_members: { updateMany: jest.fn(() => ({ op: "chat_group_members.updateMany" })) },
  mobile_refresh_tokens: { deleteMany: jest.fn() },
  push_tokens: { deleteMany: jest.fn() },
  photo_checks: { deleteMany: jest.fn() },
  city_demand: { deleteMany: jest.fn() },
  market_previewers: { deleteMany: jest.fn() },
  friendships: { deleteMany: jest.fn() },
  friend_requests: { deleteMany: jest.fn() },
  friend_invites: { deleteMany: jest.fn() },
  // Blendn+ (step 11): who brought whom, and their entitlements (D-17).
  referrals: { deleteMany: jest.fn() },
  event_waves: { deleteMany: jest.fn() },
  event_likes: { deleteMany: jest.fn() },
  entitlements: { deleteMany: jest.fn() },
  // Their crews: locked and left INSIDE the transaction (raw SQL, below), settled after.
  crew_invites: { deleteMany: jest.fn() },
  blend_reveals: { deleteMany: jest.fn() },
  product_events: { deleteMany: jest.fn() },
  venue_regular_optins: { deleteMany: jest.fn() },
  venue_offer_mutes: { deleteMany: jest.fn() },
  crew_hides: { deleteMany: jest.fn() },
  crew_invite_tokens: { deleteMany: jest.fn() },
  user_oauth_accounts: { deleteMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  account: { deleteMany: jest.fn() },
  session: { deleteMany: jest.fn() },
  // Rows that deliberately SURVIVE the deletion and are scrubbed in place —
  // attendance is somebody else's history, the coordinates are not.
  // `findMany` is the open check-ins the deletion then checks out (SCRUM-481; covered by the itest).
  event_check_ins: { updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  presence_sessions: { updateMany: jest.fn() },
  notifications: { deleteMany: jest.fn() },
  password_reset_tokens: { deleteMany: jest.fn() },
  message_requests: { updateMany: jest.fn() },
  board_posts: { deleteMany: jest.fn(), updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  board_alert_preferences: { deleteMany: jest.fn() },
  // The rooms of their posts: read before the transaction, archived inside it (step 7, E1).
  chat_groups: { findMany: jest.fn().mockResolvedValue([{ id: "room-1" }]), updateMany: jest.fn() },
  // Their asks, read before the transaction to keep any with an open report.
  board_requests: { updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  message_reports: { findMany: jest.fn().mockResolvedValue([]) },
  private_conversations: { updateMany: jest.fn() },
  // Returns what it was given, so a test can find a statement in the batch.
  $executeRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: strings.join("?"), values })),
  $queryRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: strings.join("?"), values })),
  // The batch answers each statement as Postgres would; the crew DELETE returns the crew it took them out of.
  $transaction: jest.fn(async (ops: unknown) =>
    Array.isArray(ops)
      ? ops.map((op: { sql?: string }) => (op?.sql?.includes("RETURNING crew_id") ? [{ crew_id: "crew-1" }] : op))
      : []
  ),
}
jest.mock("@/lib/db", () => ({ db: mockDb }))

const mockAuth = jest.fn()
const mockBlockNow = jest.fn()
jest.mock("@/lib/mobile-auth", () => ({
  getAuthenticatedUser: (...a: unknown[]) => mockAuth(...a),
}))
jest.mock("@/lib/account-blocklist", () => ({ blockAccountNow: (...a: unknown[]) => mockBlockNow(...a) }))
const mockCancelHolds = jest.fn().mockResolvedValue(0)
jest.mock("@/lib/ticket-holds", () => ({ cancelBuyerHolds: (...a: unknown[]) => mockCancelHolds(...a) }))
const mockEvict = jest.fn()
jest.mock("@/lib/socket-server", () => ({ evictUserSockets: (...a: unknown[]) => mockEvict(...a) }))
const mockCloseRoom = jest.fn()
jest.mock("@/lib/room-close", () => ({ closeRoomSockets: (...a: unknown[]) => mockCloseRoom(...a) }))
const mockSettleCrews = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/crews/sweep", () => ({ settleCrewsAfterErasure: (...a: unknown[]) => mockSettleCrews(...a) }))
const mockPromote = jest.fn().mockResolvedValue([])
jest.mock("@/lib/waitlist", () => ({ promoteFromWaitlist: (...a: unknown[]) => mockPromote(...a) }))

const mockDeletePrefix = jest.fn().mockResolvedValue(3)
const mockWithdraw = jest.fn().mockResolvedValue(undefined)
const SEALED_LOBBY_PHOTO_KEY = "chat/sealed/0b6c3f0e-6a59-4d0e-9a3e-1f2b3c4d5e6f"
const SEALED_LOBBY_PHOTO = `https://blendn-media-private.fly.storage.tigris.dev/${SEALED_LOBBY_PHOTO_KEY}`
const mockDeleteFile = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tigris", () => ({
  deletePrefix: (...a: unknown[]) => mockDeletePrefix(...a),
  withdrawFromPublic: (...a: unknown[]) => mockWithdraw(...a),
  deleteFile: (...a: unknown[]) => mockDeleteFile(...a),
  // The real rule, for a key that names nobody: `chat/sealed/<uuid>`.
  sealedChatKey: (url: string) => (url.endsWith(SEALED_LOBBY_PHOTO_KEY) ? SEALED_LOBBY_PHOTO_KEY : null),
}))
const RETAINED = new Set(["chat/kept-image.jpg"])
const RETAINED_PHOTOS = new Set(["profile/u1/pulled.jpg"])
const mockEraseChat = jest.fn().mockResolvedValue(2)
jest.mock("@/lib/retained-media", () => ({
  // SCRUM-448: the chat prefix and the sealed copies the messages point at, minus the kept ones.
  eraseChatMedia: (...a: unknown[]) => mockEraseChat(...a),
  retainedChatMediaKeys: jest.fn(async () => RETAINED),
  retainedProfilePhotoKeys: jest.fn(async () => RETAINED_PHOTOS),
}))
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }))
jest.mock("@/lib/rate-limit", () => ({
  rateLimit: jest.fn().mockResolvedValue(null),
  userLimit: jest.fn().mockReturnValue({ windowMs: 1, maxRequests: 99 }),
}))

import { readFileSync } from "fs"
import { join, resolve } from "path"
import { NextRequest } from "next/server"
import { DELETE } from "@/app/api/mobile/account/route"
import { logger } from "@/lib/logger"

const USER = "u1"

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ userId: USER, email: "a@b.com" })
})

const del = () =>
  DELETE(new NextRequest("https://api.blendn.app/api/mobile/account", { method: "DELETE" }))

/** The `data` object the route hands `profiles.updateMany`. */
async function scrubPayload(): Promise<Record<string, unknown>> {
  await del()
  return mockDb.profiles.updateMany.mock.calls[0][0].data
}

it("scrubs this person's profile and nobody else's: `updateMany` would take a missing `where`", async () => {
  await del()
  expect(mockDb.profiles.updateMany.mock.calls.map(([args]) => args.where)).toEqual([{ id: USER }])
})

describe("deleting an account scrubs the matching inputs", () => {
  it("clears gender, orientation and interested_in", async () => {
    // The most sensitive fields on the row, collected only from people who
    // ticked dating and returned to nobody but their owner. An account that
    // keeps its owner's orientation after deletion is an audit finding.
    const data = await scrubPayload()
    expect(data.gender).toBeNull()
    expect(data.orientations).toEqual([])
    expect(data.interested_in).toEqual([])
  })

  it("clears what they were open to and what they do", async () => {
    const data = await scrubPayload()
    expect(data.intent_default).toEqual([])
    expect(data.reveal_by_default).toBe(false)
    expect(data.work_field).toBeNull()
  })

  it("still clears the fields it always did", async () => {
    const data = await scrubPayload()
    for (const field of ["name", "phone", "age", "location", "bio", "occupation", "education"]) {
      expect(data[field]).toBeNull()
    }
    expect(data.goals).toEqual([])
    expect(data.looking_for).toEqual([])
  })

  it("removes the structured interests, which nothing cascades", async () => {
    // They would cascade on a `User` delete — and the `User` row is kept on
    // purpose, so nothing removes them unless this does.
    await del()
    expect(mockDb.user_interests.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
    // This-or-that answers hang off the kept profile row, so nothing cascades either.
    expect(mockDb.this_or_that_answers.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
    // Where they were waiting is theirs too. It cascades on the foreign key as
    // well; asserted here so the deletion path stays a readable list of
    // everything it removes rather than a set of constraints to go and check.
    expect(mockDb.city_demand.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
    expect(mockDb.market_previewers.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
    // Off every friends list, every request gone, and the link stops opening.
    expect(mockDb.friendships.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ user1_id: USER }, { user2_id: USER }] },
    })
    expect(mockDb.friend_requests.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ sender_id: USER }, { recipient_id: USER }] },
    })
    expect(mockDb.friend_invites.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
    // Out of every referral either way, and their Blendn+ rows gone (D-17);
    // the store's deliveries in payment_events stay (no personal data).
    expect(mockDb.referrals.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ invitee_id: USER }, { inviter_id: USER }] },
    })
    expect(mockDb.entitlements.deleteMany).toHaveBeenCalledWith({ where: { subject_kind: "user", subject_id: USER } })
    // Out of every crew, every crew invite either way gone; the crews are
    // settled after the commit (one left alone dissolves, D-15).
    expect(mockDb.crew_invites.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ invited_user_id: USER }, { invited_by: USER, removed_at: null, declined_at: null }] },
    })
    // The crews are read INSIDE the erasure — the DELETE returns the rows it
    // took — and locked before any room row is touched (crew row first).
    const batch = mockDb.$transaction.mock.calls[0][0] as { sql?: string; values?: unknown[] }[]
    const lock = batch.findIndex((op) => /FROM crews[\s\S]*FOR UPDATE/.test(op?.sql ?? ""))
    const leave = batch.findIndex((op) => /DELETE FROM crew_members[\s\S]*RETURNING crew_id/.test(op?.sql ?? ""))
    const rooms = batch.findIndex((op) => (op as { op?: string })?.op === "chat_group_members.updateMany")
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(batch[leave].values).toEqual([USER])
    expect(lock).toBeLessThan(rooms)
    expect(mockSettleCrews).toHaveBeenCalledWith(["crew-1"])
    expect(mockSettleCrews.mock.invocationCallOrder[0]).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0])
    /*
     * DELETED, not scrubbed. A scrubbed row cannot be counted as a distinct
     * person, so nulling `user_id` would keep a record of when somebody was
     * awake and looking while no longer answering anything.
     */
    expect(mockDb.product_events.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
  })

  it("removes their per-event choices but not their attendance", async () => {
    /*
     * Attendance is somebody else's history too: the organiser's headcount, and
     * the co-presence that lets people who actually met them keep a
     * conversation open. What they were *open to* is only theirs.
     */
    await del()
    expect(mockDb.event_match_preferences.deleteMany).toHaveBeenCalledWith({
      where: { user_id: USER },
    })

    /*
     * This asserted the mock had no `event_check_ins` key at all, which proved
     * the table was never touched. It is touched now — scrubbed of its GPS fix
     * and device fingerprint — so the assertion is the more precise one it
     * always meant: the attendance row is never DELETED, because deleting it
     * would take the organiser's headcount with it.
     */
    expect((mockDb.event_check_ins as { deleteMany?: unknown }).deleteMany).toBeUndefined()
  })

  it("leaves the rooms they were in, keeps a ban, and never deletes the membership row", async () => {
    // Driven on staging (SCRUM-193): the row stayed `active`, so the room's
    // people list and headcount kept them under their pseudonym.
    await del()
    expect(mockDb.chat_group_members.updateMany).toHaveBeenCalledWith({
      where: { user_id: USER, status: { in: ["active", "muted"] } },
      data: { status: "left" },
    })
    expect((mockDb.chat_group_members as { deleteMany?: unknown }).deleteMany).toBeUndefined()
  })

  it("releases the seats they held on events still to come, and promotes whoever was waiting", async () => {
    // The organiser's overview read "1 going · 1 day to go" for a deleted
    // person, and their pacing was measured against it (SCRUM-132). Past
    // events keep their rows — attendance is the organiser's history.
    await del()
    expect(mockDb.event_rsvps.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: USER, event: { start_time: { gt: expect.any(Date) } } },
      })
    )
    expect(mockDb.event_rsvps.deleteMany).toHaveBeenCalledWith({
      where: { user_id: USER, event_id: { in: ["ev-1", "ev-2"] } },
    })
    expect(mockPromote.mock.calls.map((c) => c[0])).toEqual(["ev-1", "ev-2"])
  })

  it("kills the token that made the request, so it cannot write to the erased account for the rest of its life", async () => {
    await del()
    expect(mockBlockNow).toHaveBeenCalledWith(USER)
  })

  it("closes the sockets the account already had open, after the erasure commits (SCRUM-449)", async () => {
    await del()
    expect(mockEvict).toHaveBeenCalledWith(USER)
    expect(mockEvict.mock.invocationCallOrder[0]).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0])
  })

  it("leaves the token and the sockets alone when the erasure rolls back", async () => {
    mockDb.$transaction.mockRejectedValueOnce(new Error("serialization failure"))
    const res = await del()
    expect(res.status).toBe(500)
    expect(mockBlockNow).not.toHaveBeenCalled()
    expect(mockEvict).not.toHaveBeenCalled()
  })

  it("gives their pending ticket holds back after the erasure commits (security L3), and not when it rolls back", async () => {
    await del()
    expect(mockCancelHolds).toHaveBeenCalledWith(USER)
    expect(mockCancelHolds.mock.invocationCallOrder[0]).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0])
    mockCancelHolds.mockClear()
    mockDb.$transaction.mockRejectedValueOnce(new Error("serialization failure"))
    await del()
    expect(mockCancelHolds).not.toHaveBeenCalled()
  })

  it("still erases the account when the holds cannot be given back: they expire on their own", async () => {
    mockCancelHolds.mockRejectedValueOnce(new Error("lock timeout"))
    expect((await del()).status).toBeLessThan(300)
  })

  it("does it all in one transaction", async () => {
    // A half-scrubbed account is worse than an unscrubbed one: it looks done.
    await del()
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1)
  })

  it("copies what they registered with first, inside the same transaction, kept 180 days", async () => {
    /*
     * IT Rules 2021, r.3(1)(h). The copy is a statement IN the batch, not a
     * write beside it: a failed deletion must leave no copy and a successful
     * one must always have one. And it is first, because every statement after
     * it scrubs something it reads.
     */
    await del()
    const batch = mockDb.$transaction.mock.calls[0][0] as Array<{ sql?: string; values?: unknown[] }>
    const at = batch.findIndex((op) => op?.sql?.includes("INSERT INTO deleted_account_records"))
    // Second only to the person's RevenueCat lock (review M2): a purchase being
    // granted finishes first and is erased with the rest.
    expect(batch[0]?.sql).toContain("pg_advisory_xact_lock")
    expect(batch[0]?.values).toEqual([`revenuecat:${USER}`])
    expect(at).toBe(1)
    expect(batch.indexOf(mockDb.user.update.mock.results[0].value)).toBeGreaterThan(at)

    const [deletedAt, purgeAfter, userId] = batch[at].values as [Date, Date, string]
    expect(userId).toBe(USER)
    // The same instant the User row is stamped with, and 180 days on from it.
    expect(deletedAt).toBe(mockDb.user.update.mock.calls[0][0].data.deletedAt)
    expect(purgeAfter.getTime() - deletedAt.getTime()).toBe(180 * 24 * 60 * 60 * 1000)
  })

  it("keeps the board posts moderation took down", async () => {
    // IT Rules 2021, r.3(1)(g): removed content is kept 180 days. `null`, not
    // `not: "hidden"`, which in Prisma would also skip every unmoderated post.
    await del()
    expect(mockDb.board_posts.deleteMany).toHaveBeenCalledWith({
      where: { author_id: USER, moderation_status: null, room: { is: null }, OR: [{ photo_status: null }, { photo_status: { in: ["pending", "approved"] } }] },
    })
  })

  it("keeps a post whose photo moderation rejected, off the Lobby: removed content (SCRUM-1026)", async () => {
    await del()
    expect(mockDb.board_posts.updateMany).toHaveBeenCalledWith({
      where: { author_id: USER, photo_status: "rejected", deleted_at: null },
      data: { deleted_at: expect.any(Date) },
    })
  })

  it("takes a kept post's photo with its words, and erases the photos that go from storage (SCRUM-1026)", async () => {
    mockDb.board_posts.findMany.mockResolvedValueOnce([{ photo_url: SEALED_LOBBY_PHOTO }])
    await del()
    expect(mockDb.board_posts.findMany).toHaveBeenCalledWith({
      where: { author_id: USER, moderation_status: null, photo_status: { in: ["pending", "approved"] } },
      select: { photo_url: true },
    })
    expect(mockDb.board_posts.updateMany).toHaveBeenCalledWith({
      where: { author_id: USER, moderation_status: null, photo_status: { in: ["pending", "approved"] } },
      data: { photo_url: null, photo_status: null, photo_alt: null, photo_checked_at: null },
    })
    expect(mockDb.board_alert_preferences.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER } })
    expect(mockDeleteFile).toHaveBeenCalledWith(SEALED_LOBBY_PHOTO_KEY)
  })

  it("keeps a post that has a room, off the board and without its words, and archives the room (E1)", async () => {
    // board_post_id is ON DELETE RESTRICT: the room is other people's
    // conversation and kept evidence, so only a roomless post is deleted.
    await del()
    expect(mockDb.chat_groups.updateMany).toHaveBeenCalledWith({
      where: { kind: "board_post", board_post: { author_id: USER }, status: { not: "archived" } },
      data: { status: "archived" },
    })
    expect(mockDb.board_posts.updateMany).toHaveBeenCalledWith({
      where: { author_id: USER, moderation_status: null, room: { isNot: null }, deleted_at: null },
      data: { deleted_at: expect.any(Date) },
    })
    expect(mockDb.board_posts.updateMany).toHaveBeenCalledWith({
      where: { author_id: USER, moderation_status: null, room: { isNot: null } },
      data: { body: "" },
    })
    // And whoever was still in the room is taken out once it has committed.
    expect(mockCloseRoom).toHaveBeenCalledWith("room-1")
  })

  it("refuses an unauthenticated caller", async () => {
    mockAuth.mockResolvedValue(null)
    expect((await del()).status).toBe(401)
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })
})

describe("no field on the profile survives deletion unnoticed", () => {
  /*
   * The durable version of this test.
   *
   * Every column added to `profiles` from here on is a field that survives
   * account deletion until somebody remembers to scrub it — `goals` and
   * `looking_for` already survived a release exactly that way. Rather than
   * listing today's fields, this reads the schema: a new column fails here
   * until it is either scrubbed or named below with a reason.
   */
  const KEPT: Record<string, string> = {
    home_city: "the relation over home_city_id, which is scrubbed",
    id: "the FK to User, which is kept so other people's history survives",
    created_at: "when the row was made — not about the person",
    updated_at: "bookkeeping",
    signup_source: "which of five fixed channels brought the account (SCRUM-1273): not about the person, and cohorts keep counting it",
    user: "the relation, not a column",
    // The four settings booleans describe how the (now dead) account would
    // behave, not who the person was. Their defaults are already harmless and
    // nothing reads them for a deleted account.
    push_enabled: "a setting, not an attribute of the person",
    push_matches: "a setting, not an attribute of the person (Flow 9)",
    push_crew: "a setting, not an attribute of the person (Flow 9)",
    push_night: "a setting, not an attribute of the person (Flow 9)",
    push_waves: "a setting, not an attribute of the person (SCRUM-1527)",
    offers_from_places: "a setting, not an attribute of the person (step 12)",
    offer_push_consent_at: "a setting and when it was given, not an attribute of the person (SCRUM-628)",
    show_online: "a setting, not an attribute of the person",
    read_receipts: "a setting, not an attribute of the person",
    share_location: "a setting, not an attribute of the person",
    friends_see_me_in_rooms: "a setting, not an attribute of the person — and the friendships it governs are deleted",
    this_or_that: "the relation to this_or_that_answers, whose rows are deleted (`removes the this-or-that answers` above)",
  }

  function profileFields(): string[] {
    const schema = readFileSync(
      join(resolve(__dirname, ".."), "prisma", "schema.prisma"),
      "utf8"
    )
    const body = schema.match(/model profiles \{([\s\S]*?)\n\}/)?.[1]
    if (!body) throw new Error("could not find the `profiles` model in schema.prisma")

    return body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("//") && !line.startsWith("/") && !line.startsWith("@@"))
      .map((line) => line.split(/\s+/)[0])
      .filter((name) => /^[a-z_][a-z0-9_]*$/i.test(name))
  }

  it("finds the model at all", () => {
    // Without this the assertion below passes vacuously if the regex breaks.
    expect(profileFields().length).toBeGreaterThan(15)
  })

  it("scrubs every field that is not explicitly kept", async () => {
    const scrubbed = new Set(Object.keys(await scrubPayload()))
    const unaccounted = profileFields().filter((f) => !scrubbed.has(f) && !(f in KEPT))

    // Named rather than counted, so a failure says which column to think about.
    expect(unaccounted).toEqual([])
  })
})

describe("what survives a deletion, and what must not", () => {
  /*
   * The transaction scrubbed nineteen profile fields and left a trail of
   * exactly where somebody had been, on which nights, to within a few metres.
   *
   * `event_check_ins` is deliberately kept — attendance is the organiser's
   * headcount and the co-presence that lets people who met them still hold a
   * conversation. None of those readers needs the GPS fix that validated the
   * check-in, or the device fingerprint beside it. So the FACT stays and the
   * COORDINATES go.
   *
   * `presence_sessions` is the same shape and was introduced after this
   * transaction was last reviewed, so the deletion path silently stopped being
   * complete the day that model landed. That is the failure mode worth naming:
   * erasure is not a thing you write once.
   */
  it("keeps the attendance and drops the position", async () => {
    await del()

    expect(mockDb.event_check_ins.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ latitude: null, longitude: null }),
      })
    )
    expect(mockDb.presence_sessions.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ last_lat: null, last_lng: null, last_accuracy: null }),
      })
    )
    // Never deleted: that would take the organiser's numbers with it.
    expect((mockDb.event_check_ins as { deleteMany?: unknown }).deleteMany).toBeUndefined()
  })

  it("removes the notification copies of message previews", async () => {
    // `title` and `body` are a permanent copy of push previews — counterparty
    // names and message text — outside every control that guards the messages.
    await del()
    expect(mockDb.notifications.deleteMany).toHaveBeenCalled()
  })

  it("kills any live password reset token", async () => {
    // A live token for an account that no longer exists is a way back into it.
    await del()
    expect(mockDb.password_reset_tokens.deleteMany).toHaveBeenCalled()
  })

  it("scrubs only the requests they sent, not the ones they received", async () => {
    /*
     * The row is a two-party artifact and stays, or the recipient's inbox
     * develops holes. The `message` is one party's words — theirs to erase
     * when they wrote it, and not theirs when they did not.
     */
    await del()
    const call = mockDb.message_requests.updateMany.mock.calls[0][0]
    expect(call.where).toEqual(expect.objectContaining({ sender_id: expect.any(String) }))
    expect(call.where).not.toHaveProperty("recipient_id")
    // Where they met goes with their words: an event's room or a Lobby room ("Met in the Lobby").
    expect(call.data).toEqual({ message: null, met_in_event_id: null, met_in_room_id: null })
  })

  it("takes their name out of other people's notification centres", async () => {
    /*
     * A DM push is titled with the sender's name and a request push names
     * them in the body; those rows belong to the other person and survive.
     * Driven: "Dev Tester — Sent you a message" two hours after the erasure.
     */
    await del()
    const sql = mockDb.$executeRaw.mock.calls.map((c: unknown[]) => (c[0] as TemplateStringsArray).join("?"))
    expect(sql.some((q: string) => q.includes("kind = 'private_message'") && q.includes("SET title = 'Someone'"))).toBe(true)
    expect(sql.some((q: string) => q.includes("kind = 'message_request'") && q.includes("sender_id ="))).toBe(true)
    expect(sql.some((q: string) => q.includes("kind = 'message_request_response'") && q.includes("recipient_id ="))).toBe(true)
  })

  it("closes every conversation they were in, so nobody keeps writing to an erased account", async () => {
    /*
     * Driven after a deletion: the other person's inbox still listed the
     * thread under the pseudonym, a message into it returned 200 and wrote a
     * notification row for the erased account, and nothing told the sender
     * they were talking to nobody. Closed is "gone for both people".
     */
    await del()
    const call = mockDb.private_conversations.updateMany.mock.calls[0][0]
    expect(call.where).toEqual({
      OR: [{ user1_id: expect.any(String) }, { user2_id: expect.any(String) }],
      closed_at: null,
    })
    expect(call.data).toEqual(expect.objectContaining({ closed_at: expect.any(Date), closed_reason: "account_deleted" }))
  })
})

describe("the photos leave storage, not only the row", () => {
  /*
   * `profiles.photos` was nulled and the objects stayed in a public-read
   * bucket under deterministic keys -- any URL another person had seen kept
   * resolving to the deleted face. The prefix is everything this account ever
   * uploaded as a profile photo.
   */
  it("deletes every object under profile/{userId}/ after the transaction", async () => {
    mockAuth.mockResolvedValue({ userId: USER })
    const res = await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(res.status).toBe(200)
    expect(mockDeletePrefix).toHaveBeenCalledWith(`profile/${USER}/`, RETAINED_PHOTOS)
    // After, not inside: the transaction is the erasure; storage is cleanup.
    const txOrder = mockDb.$transaction.mock.invocationCallOrder[0]
    const delOrder = mockDeletePrefix.mock.invocationCallOrder[0]
    expect(delOrder).toBeGreaterThan(txOrder)
  })

  it("erases the person's chat media too, not only their profile photos (SCRUM-428)", async () => {
    /*
     * DM and room images live under chat/{userId}/ in the public bucket. Only
     * profile/ was listed, so on staging a deleted account's DM image was still
     * in storage (HeadObject: 121427 bytes) and still served.
     */
    mockAuth.mockResolvedValue({ userId: USER })
    const res = await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(res.status).toBe(200)
    // Minus the images of messages moderation removed or somebody reported:
    // removed content is kept 180 days (docs/RETENTION.md, r.3(1)(g)).
    expect(mockEraseChat).toHaveBeenCalledWith(USER, RETAINED)
  })

  it("one folder failing does not leave the other behind", async () => {
    mockAuth.mockResolvedValue({ userId: USER })
    mockDeletePrefix.mockRejectedValueOnce(new Error("listing failed"))
    await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(mockDeletePrefix).toHaveBeenCalledWith(`profile/${USER}/`, RETAINED_PHOTOS)
    expect(mockEraseChat).toHaveBeenCalledWith(USER, RETAINED)
  })

  it("still erases the uploads when the open check-ins cannot be read (SCRUM-481)", async () => {
    // The erasure has committed and a retry is a 401: a 500 here would leave
    // the photos and chat images in the bucket for good.
    mockAuth.mockResolvedValue({ userId: USER })
    mockDb.event_check_ins.findMany.mockRejectedValueOnce(new Error("pool exhausted"))
    const res = await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(res.status).toBe(200)
    expect(mockDeletePrefix).toHaveBeenCalledWith(`profile/${USER}/`, RETAINED_PHOTOS)
    expect(mockEraseChat).toHaveBeenCalledWith(USER, RETAINED)
  })

  it("fails closed: if the retained set cannot be read, chat/ is left alone and profile/ still goes", async () => {
    // Erasing without it would destroy removed content kept for 180 days.
    mockAuth.mockResolvedValue({ userId: USER })
    const { retainedChatMediaKeys } = jest.requireMock("@/lib/retained-media") as { retainedChatMediaKeys: jest.Mock }
    retainedChatMediaKeys.mockRejectedValueOnce(new Error("query failed"))
    const res = await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(res.status).toBe(200)
    expect(mockDeletePrefix).toHaveBeenCalledWith(`profile/${USER}/`, RETAINED_PHOTOS)
    expect(mockEraseChat).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/storage/i), expect.objectContaining({ folder: "chat" }))
  })

  it("withdraws every pulled photo from the public bucket before the profile sweep (SCRUM-479)", async () => {
    // `keep` spares a key in both buckets, so a public copy left by a failed
    // withdrawal would otherwise outlive the account.
    mockAuth.mockResolvedValue({ userId: USER })
    await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(mockWithdraw.mock.calls).toEqual([["profile/u1/pulled.jpg"]])
    const sweep = mockDeletePrefix.mock.calls.findIndex(([prefix]) => prefix === `profile/${USER}/`)
    expect(mockWithdraw.mock.invocationCallOrder[0]).toBeLessThan(mockDeletePrefix.mock.invocationCallOrder[sweep])
  })

  it("fails closed for profile/ too: a pulled photo is kept, so no pulled set means no sweep (SCRUM-479)", async () => {
    mockAuth.mockResolvedValue({ userId: USER })
    const { retainedProfilePhotoKeys } = jest.requireMock("@/lib/retained-media") as { retainedProfilePhotoKeys: jest.Mock }
    retainedProfilePhotoKeys.mockRejectedValueOnce(new Error("query failed"))
    const res = await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(res.status).toBe(200)
    expect(mockDeletePrefix).not.toHaveBeenCalledWith(`profile/${USER}/`, expect.anything())
    expect(mockEraseChat).toHaveBeenCalledWith(USER, RETAINED)
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/storage/i), expect.objectContaining({ folder: "profile" }))
  })

  it("a storage failure does not undo the erasure the database accepted, and is logged by user", async () => {
    mockAuth.mockResolvedValue({ userId: USER })
    mockDeletePrefix.mockRejectedValueOnce(new Error("listing failed"))
    const res = await DELETE(new NextRequest("http://x/api/mobile/account", { method: "DELETE" }))
    expect(res.status).toBe(200)
    // The 200 is right — the row is erased. The objects are not, and the only
    // trace of that is this line, so it has to name who.
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/storage|object|prefix/i),
      expect.objectContaining({ userId: USER })
    )
  })
})
