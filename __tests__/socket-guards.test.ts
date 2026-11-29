process.env.NEXTAUTH_SECRET = "socket-guards-test-secret-of-32-characters"
const mockDb = {
  chat_group_members: { findUnique: jest.fn() },
  // Typing leaves out the typist's closed pairs and reporters too (`keptApartFrom`, SCRUM-1476).
  private_conversations: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  user_reports: { findMany: jest.fn().mockResolvedValue([]) },
  // Typing leaves out the typist's block counterparties (SCRUM-338).
  blocked_users: { findMany: jest.fn().mockResolvedValue([]) },
  profiles: { findUnique: jest.fn() },
  // `emitPrivateRead` persists before it relays: the receipt used to be a live
  // broadcast that reverted to a single tick on reload.
  private_messages: { updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  // The emitter asks a room's kind: a venue day's goes only to the people live in it.
  events: { findUnique: jest.fn().mockResolvedValue({ kind: "event" }) },
}

jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("socket.io", () => ({ Server: class {} }))
jest.mock("@/lib/mobile-auth", () => ({ verifyAccessToken: jest.fn() }))
const mockEventOpsView = jest.fn()
jest.mock("@/lib/socket-ops-auth", () => ({
  ...jest.requireActual("@/lib/socket-ops-auth"),
  eventOpsView: (...args: unknown[]) => mockEventOpsView(...args),
}))
const mockReadLiveSnapshot = jest.fn().mockResolvedValue(null)
jest.mock("@/lib/live-snapshot", () => ({ readLiveSnapshot: (...a: unknown[]) => mockReadLiveSnapshot(...a) }))

import { startSponsoredScheduler, stopSponsoredScheduler } from "@/lib/sponsored-scheduler"
import {
  guardJoin,
  joinEventOps,
  JOIN_RETRY_MESSAGE,
  emitChatTyping,
  emitPrivateTyping,
  emitPrivateRead,
  TYPING_ROOM_CAP,
} from "@/lib/socket-server"
import type { AuthenticatedSocket } from "@/lib/socket-server"
import { roomHandle } from "@/lib/room-handle"
import { logger } from "@/lib/logger"
import { opsRoom } from "@/lib/socket-ops-auth"

const USER = "user_self"
const CHAT_ID = "11111111-1111-1111-1111-111111111111"
const EVENT_ID = "22222222-2222-4222-8222-222222222222"
const member = (anonymous_name: string | null, status: string, venueDayWindow?: Date | null) => ({
  anonymous_name,
  status,
  last_allowed_at: venueDayWindow ?? null,
  chat_group: {
    id: CHAT_ID,
    kind: "event",
    event_id: EVENT_ID,
    event: { status: "published", deleted_at: null, kind: venueDayWindow === undefined ? "event" : "venue_day" },
    board_post: null,
  },
})
// Deliberately shares no substring with USER, so the leak assertion below
// can only fail on a genuine email leak.
const EMAIL_LOCAL_PART = "zaphod.beeblebrox"

/** `roomSize`: the sockets the adapter holds in the chat room, the typist's included (`TYPING_ROOM_CAP`). */
function makeSocket({ roomSize = 3, chatId = CHAT_ID, inRoom = true } = {}) {
  const roomEmit = jest.fn()
  const except = jest.fn()
  // `socket.to(room).volatile.emit`: the room-level `typing:several`.
  const volatileRoomEmit = jest.fn()
  const broadcast = { emit: roomEmit, except, volatile: { emit: volatileRoomEmit } }
  except.mockReturnValue(broadcast)
  /*
   * The chat room as `fetchSockets` returns it: somebody else, the typist's
   * other device, and the typing socket itself. Typing is per recipient now
   * (SCRUM-371), so `roomEmit` is what the other person's socket receives.
   */
  const ownOtherDeviceEmit = jest.fn()
  const typingSocketEmit = jest.fn()
  const chatRoom = {
    except,
    fetchSockets: jest.fn(async () => [
      { id: "sock-peer", data: { userId: "user_peer" }, emit: roomEmit },
      { id: "sock-self-2", data: { userId: USER }, emit: ownOtherDeviceEmit },
      { id: "sock-self", data: { userId: USER }, emit: typingSocketEmit },
    ]),
  }
  except.mockImplementation(() => ({ ...broadcast, ...chatRoom }))
  const socket = {
    id: "sock-self",
    data: { userId: USER, email: `${EMAIL_LOCAL_PART}@example.com` },
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    to: jest.fn(() => broadcast),
    rooms: new Set(inRoom ? ["sock-self", `chat:${chatId}`] : ["sock-self"]),
    nsp: {
      in: jest.fn(() => chatRoom),
      adapter: { rooms: new Map([[`chat:${chatId}`, new Set(Array.from({ length: roomSize }, (_, i) => `sock-${i}`))]]) },
    },
  }
  return {
    socket: socket as unknown as AuthenticatedSocket,
    raw: socket,
    roomEmit,
    volatileRoomEmit,
    except,
    ownOtherDeviceEmit,
    typingSocketEmit,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

afterEach(() => jest.restoreAllMocks())

describe("guardJoin", () => {
  it("joins the room when the check authorizes", async () => {
    const { socket, raw } = makeSocket()
    await guardJoin(socket, `chat:${CHAT_ID}`, "denied", async () => true)

    expect(raw.join).toHaveBeenCalledWith(`chat:${CHAT_ID}`)
    expect(raw.emit).not.toHaveBeenCalled()
  })

  it("does not join and tells the client when the check denies", async () => {
    const { socket, raw } = makeSocket()
    await guardJoin(socket, `chat:${CHAT_ID}`, "Not authorized to join this chat", async () => false)

    expect(raw.join).not.toHaveBeenCalled()
    expect(raw.emit).toHaveBeenCalledWith("error", {
      message: "Not authorized to join this chat",
      code: "FORBIDDEN",
    })
  })

  /*
   * A check that threw is not a refusal (SCRUM-1402). Since #1061 a read that
   * waits for a pool connection fails after 5 s and a statement is cancelled at
   * 8 s, so under the doors-open burst a checked-in guest's join throws -- and
   * was told FORBIDDEN. A malformed id never gets this far (the uuid check
   * below), so a throw here is the database failing to answer: "try again".
   */
  it.each([
    ["a pool acquire timeout", new Error("timeout exceeded when trying to connect")],
    ["a cancelled statement (57014)", Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })],
  ])("answers try-again, not FORBIDDEN, when the check throws %s", async (_, failure) => {
    const { socket, raw } = makeSocket()
    const logged = jest.spyOn(logger, "error").mockImplementation(() => undefined)

    // Socket.io does not await listeners: an escaping rejection would take the process down.
    await expect(
      guardJoin(socket, `chat:${CHAT_ID}`, "Not authorized to join this chat", async () => {
        throw failure
      })
    ).resolves.toBeUndefined()

    expect(raw.join).not.toHaveBeenCalled()
    expect(raw.emit).toHaveBeenCalledTimes(1)
    expect(raw.emit).toHaveBeenCalledWith("error", { message: JOIN_RETRY_MESSAGE, code: "SERVER_ERROR" })
    // An error line, so a saturated pool reaches Sentry; once per join.
    expect(logged).toHaveBeenCalledTimes(1)
  })

  it("denies a room whose id is not a uuid, without asking the check (SCRUM-940)", async () => {
    // `{ not: <uuid> }` where an id belongs would widen a findFirst filter and
    // the socket would join `event:[object Object]`.
    const check = jest.fn().mockResolvedValue(true)
    const objectId = { not: EVENT_ID } as unknown as string
    for (const room of [`event:${objectId}`, `event:room:${objectId}`, "chat:abc", "conversation:"]) {
      const { socket, raw } = makeSocket()
      await guardJoin(socket, room, "denied", check)
      expect(raw.join).not.toHaveBeenCalled()
      expect(raw.emit).toHaveBeenCalledWith("error", { message: "denied", code: "FORBIDDEN" })
    }
    expect(check).not.toHaveBeenCalled()
  })

  it("does not leak whether the room exists: a malformed id and a refusal answer alike", async () => {
    const malformed = makeSocket()
    await guardJoin(malformed.socket, "chat:abc", "Not authorized to join this chat", async () => true)

    const refused = makeSocket()
    await guardJoin(refused.socket, `chat:${CHAT_ID}`, "Not authorized to join this chat", async () => false)

    expect(malformed.raw.emit.mock.calls).toEqual(refused.raw.emit.mock.calls)
  })
})

describe("joinEventOps (the Live tab's join)", () => {
  const dashboard = () => {
    const made = makeSocket()
    Object.assign(made.raw.data, { principal: "dashboard", role: "organizer" })
    return made
  }

  it("answers try-again, not OPS_FORBIDDEN, when the access check throws, and leaves both copies (SCRUM-1402)", async () => {
    const { socket, raw } = dashboard()
    jest.spyOn(logger, "error").mockImplementation(() => undefined)
    mockEventOpsView.mockRejectedValue(new Error("timeout exceeded when trying to connect"))

    await joinEventOps(socket, EVENT_ID)

    expect(raw.emit).toHaveBeenCalledTimes(1)
    expect(raw.emit).toHaveBeenCalledWith("error", { message: JOIN_RETRY_MESSAGE, code: "SERVER_ERROR" })
    expect(raw.join).not.toHaveBeenCalled()
    expect(raw.leave).toHaveBeenCalledWith(opsRoom(EVENT_ID, "host"))
    expect(raw.leave).toHaveBeenCalledWith(opsRoom(EVENT_ID, "venue"))
  })

  it("still refuses with OPS_FORBIDDEN when the check says no", async () => {
    const { socket, raw } = dashboard()
    mockEventOpsView.mockResolvedValue(null)

    await joinEventOps(socket, EVENT_ID)

    expect(raw.emit).toHaveBeenCalledWith("error", { message: "Not authorized to watch this event", code: "OPS_FORBIDDEN" })
    expect(raw.join).not.toHaveBeenCalled()
  })

  it("is out of both copies before it asks, so a failed re-check keeps neither", async () => {
    const { socket, raw } = dashboard()
    let answer: (view: string | null) => void = () => undefined
    mockEventOpsView.mockReturnValue(new Promise((resolve) => (answer = resolve)))

    const joining = joinEventOps(socket, EVENT_ID)
    expect(raw.leave).toHaveBeenCalledTimes(2)
    answer("host")
    await joining

    expect(raw.join).toHaveBeenCalledWith(opsRoom(EVENT_ID, "host"))
    expect(raw.emit).not.toHaveBeenCalled()
  })

  it("sends a venue its copy, bucketed from the window's exact negatives, and the host the snapshot alone (SCRUM-1500)", async () => {
    // The host's band is 23–27 (midpoint 25, "20+" either way); the exact 19 is "10-19". Only the exact one is the venue's.
    const snapshot = {
      view: "host", eventId: EVENT_ID, at: "2026-11-27T20:00:00.000Z", inside: 30, guestsInside: 28, staffInside: 2, checkedInTotal: 36,
      checkedOutTotal: 6, unconfirmed: 0, capacity: 80, fillPct: 38, overCapacity: false, checkInRate10m: 4, medianRate10m: 4,
      messagesPerMinute: 2, activeChatters30m: 12, openFlags: 0, social: null, topics: [], alerts: [],
      sentiment: { positive: 25, neutral: 9, negative: { min: 23, max: 27 } },
      categories: [{ category: "crowding", count: 7, suppressed: false }, { category: "entry_queue", count: null, suppressed: true }],
    }
    mockReadLiveSnapshot.mockResolvedValue({ snapshot, negatives: 19 })
    for (const view of ["venue", "host"] as const) {
      const { socket, raw } = dashboard()
      mockEventOpsView.mockResolvedValue(view)
      await joinEventOps(socket, EVENT_ID)
      const sent = raw.emit.mock.calls.find(([name]: [string]) => name === "ops:snapshot")?.[1]
      if (view === "venue") {
        expect(sent).toMatchObject({ view: "venue", sentiment: { negative: "10-19" }, raised: ["entry_queue", "crowding"] })
        expect(sent).not.toHaveProperty("categories")
      } else {
        expect(sent).toBe(snapshot)
        expect(JSON.stringify(sent)).not.toContain("19")
      }
    }
    mockReadLiveSnapshot.mockResolvedValue(null)
  })

  it("never asks for a phone socket", async () => {
    const { socket, raw } = makeSocket()
    await joinEventOps(socket, EVENT_ID)
    expect(raw.emit).toHaveBeenCalledWith("error", { message: "Not authorized", code: "OPS_FORBIDDEN" })
    expect(mockEventOpsView).not.toHaveBeenCalled()
  })
})

describe("emitChatTyping", () => {
  it("broadcasts under the anonymous name for an active member", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Cosmic Panda", "active"))
    const { socket, raw, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    expect(raw.nsp.in).toHaveBeenCalledWith(`chat:${CHAT_ID}`)
    // Everybody else reads the typist as this event's handle (SCRUM-371).
    expect(roomEmit).toHaveBeenCalledWith("chat:typing", {
      chatGroupId: CHAT_ID,
      userId: roomHandle(EVENT_ID, USER),
      userName: "Cosmic Panda",
      isTyping: true,
    })
  })

  it("names the typist by their real id to their own other device, and not back to the typing socket", async () => {
    // The app drops its own typing by comparing ids, so its own copy stays real.
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Cosmic Panda", "active"))
    const { socket, ownOtherDeviceEmit, typingSocketEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    expect(ownOtherDeviceEmit).toHaveBeenCalledWith("chat:typing", expect.objectContaining({ userId: USER }))
    expect(typingSocketEmit).not.toHaveBeenCalled()
  })

  it("leaves out everyone the typist blocked or was blocked by (SCRUM-338), a closed pair and whoever reported them (SCRUM-1476)", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Hidden Dune", "active"))
    mockDb.blocked_users.findMany.mockResolvedValueOnce([
      { blocker_id: USER, blocked_id: "they_were_blocked" },
      { blocker_id: "they_blocked_me", blocked_id: USER },
    ])
    mockDb.private_conversations.findMany.mockResolvedValueOnce([{ user1_id: "unmatched", user2_id: USER }])
    mockDb.user_reports.findMany.mockResolvedValueOnce([{ reporter_id: "reported_me" }])
    const { socket, except, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    // Never whom the typist reported: a report is one direction.
    expect(mockDb.user_reports.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { reported_id: USER } }))
    expect(except).toHaveBeenCalledWith(["user:they_were_blocked", "user:they_blocked_me", "user:unmatched", "user:reported_me"])
    expect(roomEmit).toHaveBeenCalledTimes(1)
  })

  it("drops the indicator rather than throwing when the block lookup fails", async () => {
    // Inside the same try as the membership read: a failed lookup must neither
    // escape the listener (it would take the process down) nor fall back to
    // broadcasting to everyone, blocked people included.
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Hidden Dune", "active"))
    mockDb.blocked_users.findMany.mockRejectedValueOnce(new Error("connection terminated"))
    const { socket, roomEmit } = makeSocket()

    await expect(emitChatTyping(socket, CHAT_ID, true)).resolves.toBeUndefined()
    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("types into a venue's room only while the typist's Go Live is open (F6)", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Neon Phoenix", "active", new Date(Date.now() - 60_000)))
    const ended = makeSocket()
    await emitChatTyping(ended.socket, CHAT_ID, true)
    expect(ended.roomEmit).not.toHaveBeenCalled()

    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Neon Phoenix", "active", new Date(Date.now() + 60_000)))
    const live = makeSocket()
    await emitChatTyping(live.socket, CHAT_ID, true)
    expect(live.roomEmit).toHaveBeenCalledTimes(1)
  })

  it("passes isTyping:false through for stopTyping", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Neon Phoenix", "active"))
    const { socket, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)
    await emitChatTyping(socket, CHAT_ID, false)

    expect(roomEmit).toHaveBeenLastCalledWith(
      "chat:typing",
      expect.objectContaining({ isTyping: false, userName: "Neon Phoenix" })
    )
  })

  it("never broadcasts the real identity — falls back to 'Someone'", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member(null, "active"))
    const { socket, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    expect(roomEmit).toHaveBeenCalledWith(
      "chat:typing",
      expect.objectContaining({ userName: "Someone" })
    )
    // The email local part must never reach other participants — group chat is
    // pseudonymous by design.
    expect(JSON.stringify(roomEmit.mock.calls)).not.toContain(EMAIL_LOCAL_PART)
  })

  it("stays silent for a non-member", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(null)
    const { socket, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("stays silent for a muted member", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Muted Otter", "muted"))
    const { socket, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("stays silent for a member banned after they joined the room", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Banned Wolf", "banned"))
    const { socket, roomEmit } = makeSocket()

    await emitChatTyping(socket, CHAT_ID, true)

    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("swallows a DB error instead of crashing the process", async () => {
    mockDb.chat_group_members.findUnique.mockRejectedValue(
      new Error("Inconsistent column data: Error creating UUID")
    )
    const { socket, roomEmit } = makeSocket()

    await expect(emitChatTyping(socket, "not-a-uuid", true)).resolves.toBeUndefined()
    expect(roomEmit).not.toHaveBeenCalled()
  })
})

describe("emitChatTyping above TYPING_ROOM_CAP (SCRUM-1309)", () => {
  // Each test its own room: the 5 s window is per room and process-wide.
  let n = 0
  const room = () => `abcdef33-3333-4333-8333-${String(++n).padStart(12, "0")}`
  const reads = () =>
    mockDb.chat_group_members.findUnique.mock.calls.length +
    mockDb.blocked_users.findMany.mock.calls.length +
    mockDb.events.findUnique.mock.calls.length

  it("is 50", () => {
    expect(TYPING_ROOM_CAP).toBe(50)
  })

  it("at the cap keeps today's per-person event, sent volatile", async () => {
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Cosmic Panda", "active"))
    const plain = jest.fn()
    const volatile = jest.fn()
    const { socket, raw, volatileRoomEmit } = makeSocket({ roomSize: TYPING_ROOM_CAP })
    raw.nsp.in.mockReturnValue({
      except: () => ({ fetchSockets: async () => [{ id: "sock-peer", data: { userId: "user_peer" }, emit: plain, volatile: { emit: volatile } }] }),
    } as never)

    await emitChatTyping(socket, CHAT_ID, true)

    expect(volatile).toHaveBeenCalledWith("chat:typing", expect.objectContaining({ userName: "Cosmic Panda", isTyping: true }))
    expect(plain).not.toHaveBeenCalled()
    expect(volatileRoomEmit).not.toHaveBeenCalled()
  })

  it("above it reads nothing and sends one room-level typing:several, no names", async () => {
    const id = room()
    const { socket, raw, roomEmit, volatileRoomEmit, except } = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })

    await emitChatTyping(socket, id, true)

    expect(reads()).toBe(0)
    expect(raw.nsp.in).not.toHaveBeenCalled()
    expect(raw.to).toHaveBeenCalledWith(`chat:${id}`)
    // Nameless, so the app cannot drop its own: the typist's other devices are left out here.
    expect(except).toHaveBeenCalledWith(`user:${USER}`)
    expect(volatileRoomEmit).toHaveBeenCalledTimes(1)
    expect(volatileRoomEmit).toHaveBeenCalledWith("typing:several", { chatGroupId: id })
    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("sends it at most once every 5 s per room, whoever types", async () => {
    const id = room()
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000)
    const a = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })
    const b = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })

    await emitChatTyping(a.socket, id, true)
    now.mockReturnValue(1_004_999)
    await emitChatTyping(b.socket, id, true)
    expect(a.volatileRoomEmit).toHaveBeenCalledTimes(1)
    expect(b.volatileRoomEmit).not.toHaveBeenCalled()

    now.mockReturnValue(1_005_000)
    await emitChatTyping(a.socket, id, true)
    expect(a.volatileRoomEmit).toHaveBeenCalledTimes(2)
    expect(reads()).toBe(0)
  })

  it("sends no stop: the app lets it expire", async () => {
    const id = room()
    const { socket, volatileRoomEmit, roomEmit } = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })

    await emitChatTyping(socket, id, true)
    await emitChatTyping(socket, id, false)

    expect(volatileRoomEmit).toHaveBeenCalledTimes(1)
    expect(roomEmit).not.toHaveBeenCalled()
    expect(reads()).toBe(0)
  })

  it("reads nothing and says nothing for a socket that is not in the room, at any size", async () => {
    // The join is the door; a socket that never passed it, or was taken out, types into nothing.
    const id = room()
    const outsider = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id, inRoom: false })
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Cosmic Panda", "active"))
    const small = makeSocket({ roomSize: 3, inRoom: false })

    await emitChatTyping(outsider.socket, id, true)
    await emitChatTyping(small.socket, CHAT_ID, true)

    expect(outsider.volatileRoomEmit).not.toHaveBeenCalled()
    expect(small.roomEmit).not.toHaveBeenCalled()
    expect(reads()).toBe(0)
    // And an outsider does not spend the room's 5 s: a member right after is heard.
    const member_ = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })
    await emitChatTyping(member_.socket, id, true)
    expect(member_.volatileRoomEmit).toHaveBeenCalledTimes(1)
  })

  it("names the room in lower case, as every broadcast does: an upper-case spelling is still a big room", async () => {
    const id = room()
    const { socket, volatileRoomEmit } = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })

    await emitChatTyping(socket, id.toUpperCase(), true)

    expect(reads()).toBe(0)
    expect(volatileRoomEmit).toHaveBeenCalledTimes(1)
  })

  it("a muted member above the cap still says typing:several: nothing names them", async () => {
    // A mute is read nowhere on this path, by design; a ban takes the socket out of the room.
    mockDb.chat_group_members.findUnique.mockResolvedValue(member("Cosmic Panda", "muted"))
    const id = room()
    const { socket, volatileRoomEmit } = makeSocket({ roomSize: TYPING_ROOM_CAP + 1, chatId: id })

    await emitChatTyping(socket, id, true)

    expect(volatileRoomEmit).toHaveBeenCalledTimes(1)
    expect(reads()).toBe(0)
  })
})

const CONVO_ID = "44444444-4444-4444-4444-444444444444"

describe("emitPrivateTyping / emitPrivateRead", () => {
  // socket.to(room) broadcasts into a room the SENDER need not have joined, so
  // the join guard alone does not protect these. Without a participant check,
  // any authenticated user who guessed a conversation id could spoof typing
  // state and read receipts into someone else's DM.
  const asParticipant = () =>
    mockDb.private_conversations.findUnique.mockResolvedValue({
      user1_id: USER,
      user2_id: "user_other",
      // An accepted message request: real names, one conversation room.
      user1_pseudonym: null,
      user2_pseudonym: null,
    })
  const asOutsider = () =>
    mockDb.private_conversations.findUnique.mockResolvedValue({
      user1_id: "user_other",
      user2_id: "user_third",
    })

  it("broadcasts typing for a participant", async () => {
    asParticipant()
    mockDb.profiles.findUnique.mockResolvedValue({ name: "Trillian" })
    const { socket, roomEmit } = makeSocket()

    await emitPrivateTyping(socket, CONVO_ID, true)

    expect(roomEmit).toHaveBeenCalledWith("private:typing", {
      conversationId: CONVO_ID,
      userId: USER,
      userName: "Trillian",
      isTyping: true,
    })
  })

  it("uses the profile name, never the email local part", async () => {
    asParticipant()
    mockDb.profiles.findUnique.mockResolvedValue({ name: null })
    const { socket, roomEmit } = makeSocket()

    await emitPrivateTyping(socket, CONVO_ID, true)

    expect(roomEmit).toHaveBeenCalledWith(
      "private:typing",
      expect.objectContaining({ userName: "Someone" })
    )
    expect(JSON.stringify(roomEmit.mock.calls)).not.toContain(EMAIL_LOCAL_PART)
  })

  it("drops typing from a non-participant", async () => {
    asOutsider()
    const { socket, roomEmit } = makeSocket()

    await emitPrivateTyping(socket, CONVO_ID, true)

    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("drops typing for a conversation that does not exist", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue(null)
    const { socket, roomEmit } = makeSocket()

    await emitPrivateTyping(socket, CONVO_ID, true)

    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("records the read, then relays it, for a participant", async () => {
    asParticipant()
    mockDb.profiles.findUnique.mockResolvedValue({ read_receipts: true })
    const { socket, roomEmit } = makeSocket()

    await emitPrivateRead(socket, CONVO_ID, ["m1", "m2"])

    // Persisted, and only for messages the reader did not send — otherwise
    // somebody can mark their own and manufacture a receipt on the other side.
    expect(mockDb.private_messages.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["m1", "m2"] },
          conversation_id: CONVO_ID,
          sender_id: { not: USER },
        }),
        data: { is_read: true },
      })
    )

    expect(roomEmit).toHaveBeenCalledWith("private:read", {
      conversationId: CONVO_ID,
      messageIds: ["m1", "m2"],
      readBy: USER,
    })
  })

  it("records the read but says nothing when the reader has receipts off", async () => {
    /*
     * The setting governs disclosure, never the record. Somebody with read
     * receipts off still clears their own unread badge — suppressing the write
     * would be a privacy toggle silently breaking an unrelated feature.
     */
    asParticipant()
    mockDb.profiles.findUnique.mockResolvedValue({ read_receipts: false })
    const { socket, roomEmit } = makeSocket()

    await emitPrivateRead(socket, CONVO_ID, ["m1"])

    expect(mockDb.private_messages.updateMany).toHaveBeenCalled()
    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("drops forged read receipts from a non-participant", async () => {
    asOutsider()
    const { socket, roomEmit } = makeSocket()

    await emitPrivateRead(socket, CONVO_ID, ["m1"])

    expect(roomEmit).not.toHaveBeenCalled()
  })

  it("swallows DB errors instead of crashing the process", async () => {
    mockDb.private_conversations.findUnique.mockRejectedValue(new Error("boom"))
    const a = makeSocket()
    const b = makeSocket()

    await expect(emitPrivateTyping(a.socket, "not-a-uuid", true)).resolves.toBeUndefined()
    await expect(emitPrivateRead(b.socket, "not-a-uuid", ["m1"])).resolves.toBeUndefined()
    expect(a.roomEmit).not.toHaveBeenCalled()
    expect(b.roomEmit).not.toHaveBeenCalled()
  })
})

describe("stopSponsoredScheduler", () => {
  it("clears the pending pass so shutdown isn't held open by the event loop", () => {
    jest.useFakeTimers()

    startSponsoredScheduler()
    expect(jest.getTimerCount()).toBe(1)

    // Idempotent in both directions: the boot hook can run twice on a hot
    // reload, and the shutdown handler runs on both SIGINT and SIGTERM.
    startSponsoredScheduler()
    expect(jest.getTimerCount()).toBe(1)

    stopSponsoredScheduler()
    expect(jest.getTimerCount()).toBe(0)
    expect(() => stopSponsoredScheduler()).not.toThrow()

    jest.useRealTimers()
  })
})
