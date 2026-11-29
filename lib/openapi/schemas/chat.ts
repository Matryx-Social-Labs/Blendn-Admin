import { z } from "zod"
import { registry } from "@/lib/openapi/registry"
import { FriendOfferSchema, PaginationMetaSchema, RoomLensSchema, RoomUserRefSchema, UserRefParamSchema } from "./common"

// Request schemas
export const SendMessageRequestSchema = z
  .object({
    content: z.string().min(1).max(4000),
    type: z.literal("text").default("text").openapi({
      description:
        "Words only. A room takes no media: any other type, or any `metadata`, is 400 \"Photos can’t be sent in a room\" (R9, SCRUM-626).",
    }),
    parentId: z.string().uuid().optional(),
  })
  .openapi("SendMessageRequest")

export const SendDMRequestSchema = z
  .object({
    text: z.string().min(1).max(5000),
    replyToId: z.string().uuid().optional().openapi({ description: "A message in the same conversation, or 400." }),
    clientId: z.string().uuid().optional().openapi({ description: "This send's own id: a retry with it returns the first write." }),
  })
  .openapi("SendDMRequest", {
    description:
      "Words only (SCRUM-1165). A send carrying `mediaUrl`, with or without `text`, is 403 FORBIDDEN \"Photos can’t be sent in messages yet.\" and nothing is stored.",
  })

export const CreateConversationRequestSchema = z
  .object({
    otherUserId: UserRefParamSchema.openapi({
      description:
        "A user id, or a room handle for someone the caller may already see (`identityVisible`). Any other handle is answered as an unknown user (SCRUM-371).",
    }),
  })
  .openapi("CreateConversationRequest")

// Response schemas
const ChatUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string().nullable(),
})

/** The other person of a direct conversation: their id until they reveal to you is a conversation handle (`rh_…`), yours is always your real id. */
const DmUserSchema = ChatUserSchema.extend({
  id: z.string().describe("A conversation-scoped handle until they reveal to you, then their account id. Accepted by block, report and `POST /conversations`."),
})

/** A message author in a room: yours real, anybody else's a room handle. */
const RoomChatUserSchema = ChatUserSchema.extend({ id: RoomUserRefSchema })

/**
 * A tally, not a roster.
 *
 * This carried `userId` and `userName`, which `docs/CHAT.md:119` forbids —
 * "reactions show the count only, never who — who reacted is exactly the kind
 * of thing this room does not disclose". The client already rendered only the
 * emoji and a tally, so the disclosure was in the payload and nowhere on the
 * screen, which is the version that survives review.
 */
const ReactionSchema = z.object({
  emoji: z.string(),
  count: z.number().openapi({ description: "How many people reacted with this emoji." }),
  mine: z
    .boolean()
    .openapi({ description: "Whether the authenticated caller is one of them." }),
})

/** What a sponsored message's `metadata` says beyond its marker, on both room histories. */
const SPONSORED_METADATA =
  "A sponsored message (`sponsored_message_id`) also carries `sponsor_name`, its brand's name, when the brand has one and it is the name the running creative was approved under (SCRUM-1072, SCRUM-1540): absent otherwise, never empty. The content keeps its `📣 [Sponsored]` head."

export const ChatMessageSchema = z
  .object({
    id: z.string().uuid(),
    type: z.string(),
    content: z.string().nullable().openapi({ description: "Message text. Null when moderation_hidden is true." }),
    moderation_hidden: z.boolean().optional().openapi({ description: "True if this message was hidden by moderation. Content will be null. Only returned to the message sender." }),
    metadata: z.unknown().nullable().openapi({ description: SPONSORED_METADATA }),
    pollId: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe("On a `poll` message only (absent on every other type; null when the message was hidden): the poll to read and vote on at `/events/{eventId}/polls/{pollId}`."),
    isEdited: z.boolean(),
    isPinned: z.boolean(),
    createdAt: z.string().datetime(),
    editedAt: z.string().datetime().nullable().optional(),
    parentId: z.string().uuid().nullable(),
    replyCount: z.number().optional(),
    user: RoomChatUserSchema,
    reactions: z.array(ReactionSchema),
    isOwn: z.boolean().optional(),
  })
  .openapi("ChatMessage")

/** Your own mute of a room's pushes (`POST /chat/groups/{id}/mute`). Not the organiser's mute. */
export const RoomMuteSchema = z
  .object({
    muted: z.boolean(),
    until: z
      .string()
      .datetime()
      .nullable()
      .describe("When the mute lapses. Null with `muted: true` means until you unmute; always null when not muted."),
  })
  .openapi("RoomMute")

/** Who muted the caller (`mutedByOf`, `lib/moderation/actions.ts`): one word, never an id. */
export const MutedBySchema = z
  .enum(["auto", "host", "staff"])
  .describe("Who muted you, while `reason` is `muted` and only then: `auto` (the room's filter), `host` (a person running the event) or `staff` (Blend'n). Never an id. Absent when nobody can be named; treat an absent or unknown value as muted, by nobody named. Additive.")
  .openapi("MutedBy")

/** Whether the room takes writes from the caller, and why not (`mayWriteToRoom`, `lib/chat-window.ts`). */
export const RoomWriteSchema = z
  .object({
    allowed: z.boolean(),
    reason: z
      .enum(["archived", "locked", "window_closed", "not_open_yet", "hidden", "not_live", "muted", "banned", "left"])
      .nullable()
      .describe("Null when `allowed`."),
    mutedBy: MutedBySchema.optional(),
    message: z
      .string()
      .nullable()
      .describe("A sentence for the composer. Null when allowed, and for `muted`, `banned` and `left`."),
    closesAt: z
      .string()
      .datetime()
      .describe("When the 24-hour window after the event shuts. A venue day's room closes at its reset instead."),
    eventEndedAt: z.string().datetime().describe("Past this, the room is a read-only record of the night."),
  })
  .openapi("RoomWrite")

export const EventChatResponseSchema = z
  .object({
    chatGroupId: z.string().uuid(),
    chatGroupName: z.string(),
    status: z
      .enum(["active", "locked", "archived"])
      .describe("The room's own state, the same for everybody in it: `locked` is the organizer's lock; `archived` a closed room's record. `write.reason` is the caller's answer and names a mute or ban first. Additive."),
    write: RoomWriteSchema,
    mute: RoomMuteSchema,
    // Every key is sent on this read, the ones ChatMessage leaves optional too.
    messages: z.array(
      ChatMessageSchema.extend({
        moderation_hidden: z.boolean(),
        editedAt: z.string().datetime().nullable(),
        replyCount: z.number().int(),
        isOwn: z.boolean(),
      })
    ),
    pagination: PaginationMetaSchema,
  })
  .openapi("EventChatResponse")

export const ChatGroupSchema = z
  .object({
    id: z.string().uuid(),
    kind: z.literal("event").describe("Always `event` (a venue day's room is one too). Crew and Mix rooms are in `rooms`."),
    name: z.string(),
    type: z.string(),
    hereCount: z
      .number()
      .int()
      .nullable()
      .describe(
        "In the room now: here at its event (attendees, not suspended, checked in and seen within the last 30 minutes, D-065), the Room's own number (`hereNowFor`). Never the room's members, whose rows outlive the check-in. Null for a venue day's room: an exact count there is a differencing channel (D-19)."
      ),
    hereConfirmed: z
      .number()
      .int()
      .nullable()
      .openapi({ deprecated: true, description: "Deprecated: always equals `hereCount` since SCRUM-1573; kept so installed apps parse. Read `hereCount` and `earlierCount`. Null with it." }),
    earlierCount: z
      .number()
      .int()
      .nullable()
      .describe("Still checked in, not seen (no ping) for more than 30 minutes: \"here earlier\" (D-065, SCRUM-1573). Exact, the same people rules as `hereCount`; `hereCount + earlierCount` is everyone checked in. Never checked out for the silence; back in `hereCount` with their next ping. Always 0 at a venue day. Null for a venue day's room, with `hereCount`."),
    memberCount: z
      .number()
      .nullable()
      .describe("`hereCount` under its old name, for the apps installed before it. Null for a venue day's room."),
    unreadCount: z.number().int().max(10).describe("Messages you can see and have not read, none from somebody in a block with you; capped at 10 (the app says \"9+\" above 9)."),
    mute: RoomMuteSchema,
    lastMessageAt: z.string().datetime().nullable(),
    fromMatch: z
      .boolean()
      .describe(
        "Opened from a mutual like rather than an accepted message request. Not derivable client-side: `theyRevealed` is true for BOTH a never-pseudonymous conversation and a revealed match, so it cannot tell them apart."
      ),
    lastMessage: z
      .object({
        id: z.string().uuid(),
        content: z.string(),
        type: z.string().describe("The message's kind (`text`, `image`, `system`, `announcement`…). A `system` line is the room's: preview it without a sender. Additive: absent from an older server."),
        createdAt: z.string().datetime(),
        user: z.object({ id: RoomUserRefSchema, name: z.string() }),
      })
      .nullable()
      .describe("The newest message you can see — never one from somebody in a block with you, either way."),
    event: z.object({
      id: z.string().uuid(),
      kind: z
        .enum(["event", "venue_day"])
        .describe("`venue_day`: a place's room (listed only while your Go Live there is open). Name it by the room's `name`, the place; its `title` is bookkeeping."),
      venueId: z.string().uuid().nullable().describe("The place, for a venue day's room (\"Go live again\" opens it); null for an event's room."),
      slug: z.string(),
      title: z.string(),
      coverImageUrl: z.string().nullable(),
      startTime: z.string().datetime(),
      endTime: z.string().datetime(),
      status: z.string(),
    }),
    membership: z.object({
      role: z.string(),
      joinedAt: z.string().datetime(),
      status: z
        .enum(["active", "muted"])
        .describe("`muted`: the caller can read this room but a post is refused. Banned and left memberships are not listed."),
    }),
    status: z
      .enum(["active", "locked"])
      .describe("`locked`: read-only for everyone until the organizer reopens it. Archived rooms are not listed."),
    isCheckedIn: z
      .boolean()
      .describe(
        "The caller is checked in to this room's event and has not checked out — the room is live. Not derivable client-side: an event being underway is not the same as the caller being there."
      ),
  })
  .openapi("ChatGroup")

/** A crew's chat or a Blend's room, as the chat list shows it (step 9). */
export const ChatRoomListItemSchema = z
  .object({
    id: z.string().uuid(),
    kind: z.enum(["crew", "blend", "board_post"]).describe("Open it as that room, never as an event's. `board_post`: a Lobby post's room."),
    name: z.string().describe("A Lobby room's is the post's words, clipped."),
    crewId: z.string().uuid().nullable().describe("A crew's chat: its crew (`GET /crews/{crewId}`)."),
    blendId: z.string().uuid().nullable().describe("A Mix's room: its Mix (`GET /blends`)."),
    closesAt: z
      .string()
      .datetime()
      .nullable()
      .describe("A Mix's clock, or a Lobby room's (with its event's room, a day after the end) — gone from this list then. Null for a crew's chat."),
    boardPost: z
      .object({
        id: z.string().uuid(),
        eventId: z.string().uuid().describe("The event whose Lobby it was posted on."),
        kind: z.enum(["offer", "seeking", "chat"]),
        subKind: z.enum(["ride", "spots", "ticket", "buddy"]).nullable().describe("What it is about: \"Your ride\" is an offer of a `ride`. Null on `chat` and on older posts."),
        yours: z.boolean().describe("You wrote the post."),
      })
      .optional()
      .describe("A Lobby room only (Flow 5 C5): the post it belongs to. Absent on a crew's or a Mix's row."),
    others: z
      .object({
        names: z.array(z.string()).max(3).describe("Room pseudonyms, the post's author first; never yours, never somebody in a block with you."),
        count: z.number().int().describe("Everyone else seated, named or not: \"With Lunar Fox and 2 others\"."),
      })
      .optional()
      .describe("A Lobby room only: who else is in it, as the room names people."),
    unreadCount: z.number().int().max(10).describe("Messages you can see and have not read, none from somebody in a block with you; capped at 10 (the app says \"9+\" above 9)."),
    mute: RoomMuteSchema,
    lastMessageAt: z.string().datetime().nullable().describe("The newest message you can see — never one from somebody in a block with you."),
    lastMessage: z
      .object({
        id: z.string().uuid(),
        content: z.string(),
        type: z
          .string()
          .describe("The message's kind. A crew's \"liked … for the crew\" line is `system` (metadata kind `crew_like`): preview it without \"You:\". Additive."),
        createdAt: z.string().datetime(),
        user: z
          .object({ id: RoomUserRefSchema, name: z.string() })
          .describe("As the room names people: a crewmate's first name; in a Mix, tonight's pseudonym (a reveal names people on GET /blends, never in the chat); in a Lobby room, the pseudonym seated there."),
      })
      .nullable(),
    membership: z.object({ role: z.string(), joinedAt: z.string().datetime(), status: z.enum(["active", "muted"]) }),
    status: z.enum(["active", "locked"]),
  })
  .openapi("ChatRoomListItem")

export const ChatGroupListResponseSchema = z
  .object({
    groups: z.array(ChatGroupSchema).describe("Event and venue-day rooms, paged."),
    rooms: z
      .array(ChatRoomListItemSchema)
      .describe(
        "My crews' chats, my Mixes' rooms while open and the Lobby rooms I am seated in until they close, each as its door admits me now (never a Mix across a block; a Lobby room only while its post stands and I am its author or an accepted asker), newest message I can see first. Not paged: sent with page 1, [] after."
      ),
    pagination: PaginationMetaSchema,
  })
  .openapi("ChatGroupListResponse")

/** The rooms you silenced (`GET /me/muted-rooms`): chat-list rows of all three kinds, paged by a cursor. */
export const MutedRoomsResponseSchema = z
  .object({
    rooms: z
      .array(z.union([ChatGroupSchema, ChatRoomListItemSchema]))
      .describe(
        "Each row is exactly a `GET /chat/groups` row (`groups` rows for `kind: event`, `rooms` rows for `crew` and `blend`), built by the same code, newest mute first. Only a room that list would show: live, through its owner's door."
      ),
    nextCursor: z.string().nullable().describe("Pass as `cursor` for the next page; null on the last."),
    pagination: z.object({ limit: z.number().int(), hasMore: z.boolean() }),
  })
  .openapi("MutedRoomsResponse")

/**
 * The stored `chat_messages` row, snake_case, with its includes — not the
 * camelCase `ChatMessage` that `GET /events/{eventId}/chat` builds.
 */
export const GroupChatMessageSchema = z
  .object({
    id: z.string().uuid(),
    chat_group_id: z.string().uuid(),
    user_id: RoomUserRefSchema,
    parent_id: z.string().uuid().nullable(),
    type: z.enum(["text", "image", "video", "system", "sponsored", "announcement", "poll"]),
    content: z.string().nullable().describe("Null when `moderation_hidden`."),
    metadata: z.unknown().nullable().describe(SPONSORED_METADATA),
    is_edited: z.boolean(),
    edited_at: z.string().datetime().nullable(),
    is_pinned: z.boolean(),
    client_id: z.string().uuid().nullable().describe("The sender's own id for the send (SCRUM-410)."),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
    deleted_at: z.string().datetime().nullable(),
    deleted_by: RoomUserRefSchema.nullable(),
    moderation_status: z.string().nullable().describe("`clean`, `flagged` or `hidden`; null when never examined."),
    moderation_hidden: z.boolean(),
    pollId: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe("On a `poll` message only (absent on every other type; null when the message was hidden): the poll to read and vote on."),
    user: RoomChatUserSchema,
    reactions: z.array(ReactionSchema),
    parent_message: z
      .object({
        id: z.string().uuid(),
        type: z.string(),
        metadata: z.unknown().nullable(),
        content: z.string().nullable(),
        moderation_hidden: z
          .boolean()
          .describe("The quoted message was taken down: its content and metadata are null (SCRUM-444)."),
        user: z.object({ id: RoomUserRefSchema, name: z.string() }),
      })
      .nullable()
      .describe("The message this one replies to."),
    _count: z.object({ replies: z.number().int() }),
  })
  .openapi("GroupChatMessage")

export const GroupMessagesResponseSchema = z
  .object({
    status: z.enum(["active", "locked", "archived"]).describe("The room's own state. Additive."),
    write: z
      .object({
        allowed: z.boolean().describe("May you send here now."),
        reason: z.string().nullable().describe("Why not: `locked`, `archived`, `window_closed`, `not_open_yet`, `hidden`, `not_live`, `muted`, `banned`, `left` or `not_member`."),
        reasonCode: z.string().nullable().describe("Equal to `reason`, under the name every refusal carries."),
        mutedBy: MutedBySchema.optional(),
        message: z.string().nullable().describe("A sentence for a closed room; null for a mute, ban or leave."),
      })
      .describe("Whether you may write, for every kind of room (the answer `POST` gives), so the composer needs no second door read. Additive."),
    messages: z.array(GroupChatMessageSchema),
    pagination: z.object({
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }),
  })
  .openapi("GroupMessagesResponse")

export const ParticipantSchema = z
  .object({
    userId: RoomUserRefSchema,
    name: z.string(),
    avatar: z.string().nullable(),
    role: z.string(),
    status: z.string(),
    joinedAt: z.string().datetime(),
  })
  .openapi("Participant")

export const ParticipantsResponseSchema = z
  .object({
    participants: z.array(ParticipantSchema),
    totalCount: z.number(),
  })
  .openapi("ParticipantsResponse")

// Conversation response schemas
export const ConversationSchema = z
  .object({
    id: z.string().uuid(),
    otherUser: DmUserSchema,
    fromMatch: z.boolean().describe("Opened from a mutual like rather than an accepted message request."),
    pseudonymous: z
      .boolean()
      .describe(
        "Whether there is anything left to reveal. False for an accepted message request — real names from the start — so the client draws no reveal header on it."
      ),
    youRevealed: z.boolean(),
    theyRevealed: z.boolean(),
    revealRequested: z.boolean(),
    lastMessage: z
      .object({
        id: z.string().uuid(),
        text: z.string().nullable(),
        senderId: z.string(),
        createdAt: z.string().datetime(),
        isRead: z.boolean(),
      })
      .nullable(),
    unreadCount: z.number(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Conversation")

export const ConversationDetailSchema = z
  .object({
    id: z.string().uuid(),
    otherUser: DmUserSchema,
    friend: FriendOfferSchema,
    yourPseudonym: z.string().nullable().describe("Your own room pseudonym in this conversation (your side of the reveal strip). Null for a message request."),
    lens: RoomLensSchema.nullable().describe(
      "The lens of the room this pair matched in (Flow 5 D-A): the thread opens with its `question`. Null for a message request, a match with no room, or a room whose categories map to no lens. The same for both sides; never an answer."
    ),
    createdAt: z.string().datetime(),
    lastMessageAt: z.string().datetime().nullable(),
  })
  .openapi("ConversationDetail")

export const CreateConversationResponseSchema = z
  .object({
    id: z.string().uuid(),
    otherUser: DmUserSchema,
    createdAt: z.string().datetime(),
    isNew: z.boolean(),
  })
  .openapi("CreateConversationResponse")

export const DMMessageSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    senderId: z.string(),
    sender: ChatUserSchema,
    text: z.string().nullable(),
    mediaUrl: z.string().nullable(),
    mediaType: z.string().nullable(),
    isRead: z.boolean(),
    moderation_hidden: z.boolean().optional().openapi({ description: "True on the sender's own hidden message; its content is withheld." }),
    createdAt: z.string().datetime(),
  })
  .openapi("DMMessage")

export const DMMessagesResponseSchema = z
  .object({
    messages: z.array(DMMessageSchema),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  })
  .openapi("DMMessagesResponse")

// Register all
const schemas = {
  SendMessageRequest: SendMessageRequestSchema,
  SendDMRequest: SendDMRequestSchema,
  CreateConversationRequest: CreateConversationRequestSchema,
  ChatMessage: ChatMessageSchema,
  RoomWrite: RoomWriteSchema,
  EventChatResponse: EventChatResponseSchema,
  GroupChatMessage: GroupChatMessageSchema,
  ChatGroup: ChatGroupSchema,
  ChatRoomListItem: ChatRoomListItemSchema,
  ChatGroupListResponse: ChatGroupListResponseSchema,
  GroupMessagesResponse: GroupMessagesResponseSchema,
  Participant: ParticipantSchema,
  ParticipantsResponse: ParticipantsResponseSchema,
  Conversation: ConversationSchema,
  ConversationDetail: ConversationDetailSchema,
  CreateConversationResponse: CreateConversationResponseSchema,
  DMMessage: DMMessageSchema,
  DMMessagesResponse: DMMessagesResponseSchema,
}

for (const [name, schema] of Object.entries(schemas)) {
  registry.register(name, schema)
}
