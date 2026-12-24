import { z } from "zod"
import { registry } from "@/lib/openapi/registry"
import { CHECK_IN_REQUIRED_NOTE, checkInRequiredError, ErrorResponseSchema, MODERATION_UNAVAILABLE_NOTE, moderationUnavailableError, PARTICIPATION_GATE, RoomCheckInRequiredSchema, RoomPersonFactsFields, standardErrors, wrap, bearerAuth, ROOM_BAN_GATE } from "@/lib/openapi/schemas/common"
import {
  EventQuerySchema,
  EventCheckinRequestSchema,
  RatingRequestSchema,
  RsvpRequestSchema,
  AnnounceRequestSchema,
  BatchEventIdsSchema,
  EventSearchQuerySchema,
  EventCitiesResponseSchema,
  CityDemandRequestSchema,
  EventListResponseSchema,
  EventDetailSchema,
  CheckinResponseSchema,
  CheckoutResponseSchema,
  RsvpResponseSchema,
  InterestResponseSchema,
  FavoriteResponseSchema,
  RatingResponseSchema,
  BatchCheckinsResponseSchema,
  BatchInterestsResponseSchema,
  BatchInterestCountsResponseSchema,
  AttendeeListResponseSchema,
  LikeRequestSchema,
  LikeResponseSchema,
  ReceivedWavesResponseSchema,
  WavesWaitingResponseSchema,
  RoomPreviewResponseSchema,
  WaveRequestSchema,
  WaveResponseSchema,
  MatchListResponseSchema,
  PeerRatingRequestSchema,
  RatablePeersResponseSchema,
  MatchPreferencesSchema,
  MatchPreferencesStateSchema,
  InterestedUsersResponseSchema,
  EventSummarySchema,
} from "@/lib/openapi/schemas/event"
import { EventChatResponseSchema, SendMessageRequestSchema, ChatMessageSchema } from "@/lib/openapi/schemas/chat"

// GET /api/mobile/events
const FriendHereSchema = z.object({
  userId: z.string().describe("The friend's REAL id (a friend surface, never a room handle). Open the DM with `POST /friends/{userId}/conversation`."),
  name: z.string(),
  photo: z.string().nullable(),
})

// GET /api/mobile/events/{eventId}/friends-here
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/friends-here",
  tags: ["Mobile Events"],
  summary: "Friends here",
  description:
    "Your friends checked in at this event who turned on \"Friends can see I'm here\" (and \"Show online status\"), by real id. Not reciprocal: it is the friend's consent. " +
    "Staff, checked-out and still-pseudonymous (a match not revealed on both sides) friends are not listed, nor one nobody can reach (deleted, suspended or locked as under 18). Friends are on no stranger surface (deck, roster, arrivals, waves, likes). " +
    "`order=recent` (default): the friend you last talked to first, then the newest arrival; `limit` defaults to 8, max 50. `order=name`: A-Z with `cursor` (`nextCursor`) and `q` (1-40 chars, a word prefix) for See all. " +
    "`total` is every friend listed for you here, not this page. No event, room or arrival time is in the payload. 403 `NOT_CHECKED_IN` when you are not checked in; 400 for a bad cursor or an over-long `q`.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({
      order: z.enum(["recent", "name"]).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
      cursor: z.string().optional(),
      q: z.string().max(40).optional(),
    }),
  },
  responses: {
    200: {
      description: "Friends here",
      content: {
        "application/json": {
          schema: wrap(z.object({ friends: z.array(FriendHereSchema), total: z.number().int(), nextCursor: z.string().nullable() })),
        },
      },
    },
    ...standardErrors,
  },
})

// GET and POST /api/mobile/events/{eventId}/board: lib/openapi/paths/mobile-lobby.ts

registry.registerPath({
  method: "delete",
  path: "/api/mobile/events/{eventId}/board/{postId}",
  tags: ["Mobile Events"],
  summary: "Withdraw your own Lobby post",
  description:
    "Soft — the post leaves every Lobby read, and requests filed against it " +
    "stop counting toward their senders' caps. Somebody else's post, or one " +
    "already withdrawn, is a 404.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string(), postId: z.string() }),
  },
  responses: {
    200: {
      description: "Withdrawn",
      content: {
        "application/json": {
          schema: wrap(z.object({ id: z.string(), withdrawn: z.literal(true) })),
        },
      },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/events",
  tags: ["Mobile Events"],
  summary: "List events",
  description: "Paginated event list with optional location, category, date, and status filters.",
  security: bearerAuth,
  request: { query: EventQuerySchema },
  responses: {
    200: {
      description: "Event list",
      content: { "application/json": { schema: wrap(EventListResponseSchema) } },
    },
    ...standardErrors,
  },
})

// POST /api/mobile/events/demand
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/demand",
  tags: ["Mobile Events"],
  summary: "Record that a user is somewhere with no events",
  description:
    "Fire-and-forget. Call this when the device's city is not in GET /events/cities — the user is standing somewhere we have not launched, which is the only demand data the product gets before it has supply. One row per person per city: reopening the app is not a new signal, so send it at most once per session and never rely on the response.",
  security: bearerAuth,
  request: {
    body: { content: { "application/json": { schema: CityDemandRequestSchema } } },
  },
  responses: {
    200: {
      description: "Recorded",
      content: { "application/json": { schema: wrap(z.object({ recorded: z.boolean() })) } },
    },
    ...standardErrors,
  },
})

// GET /api/mobile/events/cities
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/cities",
  tags: ["Mobile Events"],
  summary: "Cities you can browse",
  description:
    "The cities that have upcoming events or listed places: event cities first, busiest first, then cities with places only, by place count. Feeds the city picker: the client shows this immediately rather than reverse-geocoding on first launch, so a cold install with no location still has somewhere to browse. A city listed with N events opens with N events — the counts apply the same visibility and age rules as GET /api/mobile/events. Spellings that mean one catalogued city are one row. A hidden city is never listed. A preview city is listed as `access: comingSoon`, at zero, only for a client declaring `X-Client-Features: travel1`; its previewers get it open on either client. An uncatalogued city with rows is listed with null `slug` and `country`. Send `X-Country` (the device's ISO country, from reverse geocoding) to get `device`, which says whether we serve the person's country and names only a city in it.",
  security: bearerAuth,
  request: {
    headers: z.object({
      "X-Client-Features": z.string().optional().openapi({ description: "Comma-separated. `travel1`: this build can show a coming-soon city." }),
      "X-Country": z.string().optional().openapi({ description: "The device's ISO 3166-1 alpha-2 country. Not stored." }),
    }),
  },
  responses: {
    200: {
      description: "Cities with event counts",
      content: { "application/json": { schema: wrap(EventCitiesResponseSchema) } },
    },
    ...standardErrors,
  },
})

// GET /api/mobile/events/search
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/search",
  tags: ["Mobile Events"],
  summary: "Full-text search events",
  security: bearerAuth,
  request: { query: EventSearchQuerySchema },
  responses: {
    200: {
      description: "Search results",
      content: {
        "application/json": {
          schema: wrap(z.object({
            events: z.array(EventSummarySchema),
            pagination: z.object({
              page: z.number(),
              limit: z.number(),
              totalCount: z.number(),
              totalPages: z.number(),
              hasMore: z.boolean(),
            }),
          })),
        },
      },
    },
    ...standardErrors,
  },
})

// GET /api/mobile/events/{eventId}
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}",
  tags: ["Mobile Events"],
  summary: "Get event details",
  description:
    "Drafts and private events you are not on the list for answer 404. An 18+ event answers " +
    "403 `AGE_RESTRICTED` for a viewer below the line (see lib/event-access.ts), and `reasonCode` says which refusal it is: " +
    "`AGE_RESTRICTED` (a known age below the line, or on taking part an account known to be under 18), `AGE_UNKNOWN`, `PROFILE_INCOMPLETE`, and for an event hidden because its " +
    "organisation was suspended a 404 `NOT_FOUND` with `reasonCode` `ORGANISER_SUSPENDED`, which every route that refuses such an event " +
    "says the same way to the same people (RSVP, save, Lobby, room preview, the door, the guest list, crews, chat). " +
    "Also carries `changedAt`/`changedFields`/`changedFrom` (changed while you are going) and `days`/`dayCount`/`dayNumber` (a multi-day run).",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({
      lat: z.number().optional(),
      lon: z.number().optional(),
      include: z.string().optional(),
      interestedLimit: z.number().optional(),
      s: z
        .string()
        .optional()
        .describe(
          "Where the view came from: `door` (the door QR), `link` (the host's copied link), `invite`, `web` or `share` (SCRUM-1273). " +
            "Recorded on the day's first view of this event by this person; a refused view is not recorded. Unknown values are ignored."
        ),
    }),
  },
  responses: {
    200: {
      description: "Event detail",
      content: { "application/json": { schema: wrap(EventDetailSchema) } },
    },
    ...standardErrors,
  },
})

// PATCH /api/mobile/events/{eventId}
registry.registerPath({
  method: "patch",
  path: "/api/mobile/events/{eventId}",
  tags: ["Mobile Events"],
  summary: "Update event (organizer only)",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            title: z.string().optional(),
            description: z.string().optional(),
            shortDescription: z.string().optional(),
            status: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Updated event",
      content: { "application/json": { schema: wrap(z.object({ id: z.string(), title: z.string(), description: z.string().nullable(), shortDescription: z.string().nullable(), status: z.string() })) } },
    },
    ...standardErrors,
    400: {
      description:
        "Validation error, or a status move a client may not make (lib/event-status-move.ts): `published` only from a draft, " +
        "`draft` only from published, `cancelled` from published (or from a draft somebody has RSVP'd to), never out of `cancelled`, never into or out of `completed`.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
    403: {
      description:
        "Not the organisation's event, or the organisation is Razorpay's review demo, which may take no event out of draft (lib/review-demo-org.ts).",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
    409: {
      description: "The event's status moved between the read and the write (a cancel landed mid-edit); nothing was written. Reload and try again.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
  },
})

// DELETE /api/mobile/events/{eventId}
registry.registerPath({
  method: "delete",
  path: "/api/mobile/events/{eventId}",
  tags: ["Mobile Events"],
  summary: "Delete event (organizer only)",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: z.object({ success: z.literal(true) }) } } },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/checkin
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/checkin",
  tags: ["Mobile Events"],
  summary: "Check in to event",
  description:
    PARTICIPATION_GATE +
    "GPS-verified check-in. Must be within event's check-in radius. Max GPS accuracy: 150m. " +
    "A refusal the person can fix says so in `reasonCode`, with `errorCode` and the sentence unchanged: " +
    "403 `FORBIDDEN` + `PROFILE_INCOMPLETE` before onboarding is finished, 403 `AGE_RESTRICTED` + " +
    "`AGE_UNKNOWN` when an age-restricted event meets no age on file (a known age below the line has none). " +
    "An account known to be under 18 is 403 `AGE_RESTRICTED` + `AGE_RESTRICTED` with the participation sentence. " +
    "404 for a venue day's id: a venue's room is entered by going live there (`POST /api/mobile/venues/{venueId}/live`). " +
    "While `TICKETING` is on, a native ticketed event answers 403 `tickets_required` to someone who holds no ticket whose order is paid " +
    "and is not the event's staff; letting a ticket in at the door does not check its holder in.\n\n" +
    "**The door code (gate 13).** A fix over 150 m accuracy is refused (400 `OUT_OF_RANGE`) and recorded as `weak_fix`. While the host's " +
    "code is live (`doorCode.available` on the event), that refusal and an `OUT_OF_RANGE` within 1 km of the fence carry " +
    "`reasonCode: DOOR_CODE_OFFERED`: offer \"Enter door code\". With `doorCode` (an App Review account at a `review_demo` event " +
    "ignores it), the fence is replaced and the answers are, in this order: 400 `DOOR_CODE_PAUSED` (\"The door code is paused. Ask the host.\"); " +
    "429 `DOOR_CODE_LOCKED` (5 wrong in 10 minutes: \"Too many tries. Try again at 10:52 PM, or step outside and use GPS.\"; 10 wrong in the " +
    "night or removed from the room by the host: \"Too many tries tonight. Step outside and use GPS.\"); 400 `DOOR_CODE_FAR` (no accuracy, " +
    "over 1000 m, mocked, or more than 1 km short: \"You need to be at the venue to use the door code.\"); 400 `DOOR_CODE_CHANGED` (the code " +
    "from just before the last three steps, not counted: \"That code just changed. Read the new one on the host’s screen.\"); 400 " +
    "`DOOR_CODE_WRONG` (\"That code didn’t match. Check the host’s screen; it may have just changed.\"); 503 `DOOR_CODE_UNAVAILABLE` when " +
    "the counters cannot be read (\"The door code isn’t available right now. Try GPS.\"; GPS is unaffected). Every other gate runs first, " +
    "unchanged. A valid code checks in as on GPS; the row records `method: door_code`.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: EventCheckinRequestSchema } } },
  },
  responses: {
    200: { description: "Checked in", content: { "application/json": { schema: wrap(CheckinResponseSchema) } } },
    ...standardErrors,
  },
})

// GET /api/mobile/events/{eventId}/people
const NightPersonSchema = z
  .object({
    userId: z.string().describe("Their handle in this room (`rh_…`), never an account id. `POST /matches/likes` and message requests take it."),
    displayName: z.string().describe("The room's pseudonym, or their name where they revealed here."),
    photo: z.string().nullable().describe("Only beside a name; null beside a pseudonym."),
    age: z.number().int().nullable().describe("Only beside a name; null beside a pseudonym (D-030)."),
    ...RoomPersonFactsFields,
    insideNow: z.boolean().describe("Still checked in. False reads \"Was here\"."),
    youLiked: z.boolean(),
    overlap: z.string().nullable().describe("One sentence of what you share, or null. Always null on a night under 8 people."),
  })
  .openapi("NightPerson")

registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/people",
  tags: ["Mobile Events"],
  summary: "People from a night you attended",
  description:
    "The Recap's \"People from tonight\" deck (Flow 4 · 4.5): who checked in, as the room shows them, until the room's " +
    "chat closes 24 hours after the end; after that `open: false` and the count only. Never listed: you, staff, " +
    "anyone in a block with you either way, anyone you closed a conversation with, anyone you reported, your friends (whatever their " +
    "room setting — friends never meet as stranger cards), anyone with Show online status off, a member a host " +
    "banned from the room, an account nobody can reach (deleted, suspended or locked as under 18). `total` counts who may be listed.\n\n" +
    "Paged by `cursor`: send `nextCursor` (the last card's handle) back; it is valid in this room only. Ordered by " +
    "first arrival. `limit` 1–50, default 30; a value outside that, or one that is not a number, is held to the range (or the default), as on every list route, never refused. 404 for an unknown, draft or deleted event and for a venue's live " +
    "room; 403 if you never checked in, and 403 `USER_BANNED` (the chat's answer) if a host removed you from the room; 400 `INVALID_CURSOR` for a cursor that is not a card from this room.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).optional() }),
  },
  responses: {
    200: {
      description: "The deck, a page at a time",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              open: z.boolean(),
              total: z.number().int(),
              people: z.array(NightPersonSchema),
              nextCursor: z.string().nullable(),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/checkout
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/checkout",
  tags: ["Mobile Events"],
  summary: "Check out of event",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Checked out", content: { "application/json": { schema: wrap(CheckoutResponseSchema) } } },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/presence
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/presence",
  tags: ["Mobile Events"],
  summary: "Report location while checked in",
  description:
    "Called every few minutes while checked in, so the live count reflects who is " +
    "actually in the room. Judged with the same accuracy allowance as check-in, so " +
    "GPS drift indoors does not read as leaving. A first reading outside starts a " +
    "20-minute clock; a second outside reading at least 10 minutes later lets it run " +
    "on silence, and they are checked out at 20 minutes. One outside reading alone, or " +
    "a fix worse than the door's 150 m reading outside (status `unknown`), never checks " +
    "anyone out. Silence alone never checks anyone out " +
    "— a basement with no signal is not an empty room. Staff are never checked out " +
    "automatically. A heartbeat (SCRUM-1579), `{ \"heartbeat\": true }` with neither coordinate, is for a phone with " +
    "no location to send (permission off, no fix): it is judged as silence, keeps a guest here now (D-065) by moving " +
    "`last_seen_at` under the same 5-minute write throttle while no outside reading is on record, and never starts, " +
    "advances or clears a departure clock or carries a Go Live window on. At a fenced event it answers `unknown` / " +
    "`no_signal`; staff and a guest already past the departure rules get the answer a ping would give them " +
    "(`outside` / `staff_exempt`; `outside` / `grace_expired` or `checked_out` / `left_area`). " +
    "`{}` or a half body is a 400; with both coordinates the flag is ignored.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: {
      content: {
        "application/json": {
          schema: z.union([
            z.object({
              latitude: z.number(),
              longitude: z.number(),
              accuracy: z.number().nullable().optional().openapi({
                description: "Metres, as the device reports it. Omit if unknown.",
              }),
            }),
            z
              .object({ heartbeat: z.literal(true) })
              .describe("No location to send: the app is open. Judged as silence (SCRUM-1579)."),
          ]),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Presence recorded",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              status: z.enum(["inside", "outside", "unknown", "checked_out", "not_checked_in"]),
              reason: z.string().optional(),
              shortfallMetres: z.number().nullable().optional(),
              graceEndsAt: z.string().nullable().optional(),
              expiresAt: z
                .string()
                .datetime()
                .nullable()
                .optional()
                .describe(
                  "A venue Go Live's end, after this ping: a \"stay\" window moves on with each in-fence ping, " +
                    "up to four hours or the venue's reset. Null at an event. A ping past the end checks you out " +
                    "with `status: checked_out`, `reason: expired`."
                ),
              nextPingInSeconds: z.number().optional(),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/rsvp
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/rsvp",
  tags: ["Mobile Events"],
  summary: "RSVP to event",
  description:
    PARTICIPATION_GATE +
    "403 `AGE_RESTRICTED` on an age-restricted event for an under-age or unknown age (`reasonCode` `AGE_UNKNOWN` for the latter); 404 for a draft " +
    "or a private event you are not on the list for (lib/event-access.ts); 409 `CONFLICT` + `reasonCode` `EVENT_CANCELLED` for a new `going` or " +
    "`maybe` on a cancelled event (`not_going` and DELETE stay open, so somebody who was in can get out). " +
    "A `not_going` gets 409 `CONFLICT` + `reasonCode` `ALREADY_CHECKED_IN` while the caller is checked in here. " +
    "409 `errorCode` `tickets_required` on a native ticketed event while TICKETING is on: the paid ticket writes the RSVP, a full refund removes it.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: RsvpRequestSchema } } },
  },
  responses: {
    200: { description: "RSVP recorded", content: { "application/json": { schema: wrap(RsvpResponseSchema) } } },
    ...standardErrors,
  },
})

// DELETE /api/mobile/events/{eventId}/rsvp
registry.registerPath({
  method: "delete",
  path: "/api/mobile/events/{eventId}/rsvp",
  tags: ["Mobile Events"],
  summary: "Cancel RSVP",
  description:
    "409 `errorCode` `tickets_required` on a native ticketed event while TICKETING is on: the RSVP is the ticket's. " +
    "409 `CONFLICT` + `reasonCode` `ALREADY_CHECKED_IN` (\"You’re checked in here. Check out first.\") while the caller is checked in here. " +
    "Before the doors (start − 90 min) the RSVP is deleted. From the doors on, on an event that is not cancelled, a going/maybe/waitlisted RSVP from somebody who has not checked in here is kept as `not_going` with `cancelled_at` (a late cancel, SCRUM-1095); the response is the same. " +
    "Sends `event:rsvpUpdate` `{ eventId, rsvpCount }` to the event's room.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "RSVP cancelled", content: { "application/json": { schema: wrap(RsvpResponseSchema) } } },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/interest
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/interest",
  tags: ["Mobile Events"],
  summary: "Toggle interest in event",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Interest toggled", content: { "application/json": { schema: wrap(InterestResponseSchema) } } },
    ...standardErrors,
  },
})

// GET /api/mobile/events/{eventId}/interest
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/interest",
  tags: ["Mobile Events"],
  summary: "Get interest status",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Interest status", content: { "application/json": { schema: wrap(InterestResponseSchema) } } },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/favorite
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/favorite",
  tags: ["Mobile Events"],
  summary: "Favorite event",
  description:
    PARTICIPATION_GATE +
    "Same answers as RSVP: 403 `AGE_RESTRICTED` on an age-restricted event for an under-age or unknown age " +
    "(`reasonCode` `AGE_UNKNOWN` for the latter); 404 for a draft or a private event you are not on the list for.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Favorited", content: { "application/json": { schema: wrap(FavoriteResponseSchema) } } },
    ...standardErrors,
  },
})

// DELETE /api/mobile/events/{eventId}/favorite
registry.registerPath({
  method: "delete",
  path: "/api/mobile/events/{eventId}/favorite",
  tags: ["Mobile Events"],
  summary: "Unfavorite event",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Unfavorited", content: { "application/json": { schema: wrap(FavoriteResponseSchema) } } },
    ...standardErrors,
  },
})

// GET /api/mobile/events/{eventId}/rating
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/rating",
  tags: ["Mobile Events"],
  summary: "My rating of this event",
  description:
    "Your own rating only — there is no route that returns anyone else's. `rating` is null when you have not rated (including when you never attended; " +
    "the POST is what refuses). `ratedAt` is when you last set it. 404 `NOT_FOUND` for an unknown or deleted event.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: {
      description: "Your rating",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              rating: z.number().int().min(1).max(5).nullable(),
              ratedAt: z.string().datetime().nullable(),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/rating
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/rating",
  tags: ["Mobile Events"],
  summary: "Rate event",
  description:
    "Anyone with a check-in row may rate, once the event has ended — attendance, not presence, so leaving the venue does not forfeit it. One row per person; rating again edits it. 403 for no check-in or an event still on.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: RatingRequestSchema } } },
  },
  responses: {
    200: { description: "Rating submitted", content: { "application/json": { schema: wrap(RatingResponseSchema) } } },
    ...standardErrors,
  },
})


// GET /api/mobile/events/{eventId}/checkins
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/checkins",
  tags: ["Mobile Events"],
  summary: "List event attendees",
  description:
    "Who is in the room now, by the name the room gives them. Leaves out who the deck leaves out (one list, " +
    "`hiddenInRooms`): anyone in a block with you either way, anyone you closed a conversation with, anyone you " +
    "reported, your friends; and Show online status off. `pagination.totalCount` is the people listed, not `hereCount`.\n\n" +
    ROOM_BAN_GATE,
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({ page: z.number().optional(), limit: z.number().optional() }),
  },
  responses: {
    200: { description: "Attendee list", content: { "application/json": { schema: wrap(AttendeeListResponseSchema) } } },
    ...standardErrors,
  },
})


// GET /api/mobile/events/{eventId}/matches
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/matches",
  tags: ["Mobile Events"],
  summary: "Who else was in the room, ranked",
  description: ROOM_BAN_GATE +
    "Only for people who checked in — 403 otherwise. Pseudonymous unless someone revealed themselves for this event. No score is exposed.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({ limit: z.number().optional() }),
  },
  responses: {
    200: { description: "Ranked matches", content: { "application/json": { schema: wrap(MatchListResponseSchema) } } },
    ...standardErrors,
  },
})

// POST /api/mobile/events/{eventId}/matches/likes
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/matches/likes",
  tags: ["Mobile Events"],
  summary: "Like someone from this event",
  description: ROOM_BAN_GATE +
    "A mutual like opens a conversation. The response never reveals whether the other person liked you first.\n\n" +
    "`userId` must be the handle this event's deck or roster gave you (SCRUM-371). A raw user id, another event's handle or a forged one is answered exactly as an unknown person — 404 `User not found` — because a raw-id like would say whether that account is in this room. Your own id is 400. A pair that left each other (an unmatch) is liked as a stranger: stored, `{ mutual: false }`, and never a match, a like back included (SCRUM-1476)." +
    "\n\nWith `asCrewId` it is a **crew → person** like, on your crew's behalf (step 8): your crew must be here (two of you checked in; 403 otherwise) with " +
    "\"Room for one more\" on and 6 or fewer active members (403). About the person, nothing is said: if they are not here now, not opted in " +
    "to crews tonight, kept apart from anybody in the crew (a block or a closed conversation), or a member of your own crew, " +
    "the answer is `{ liked: true, blend: null }`, exactly as for a like that stood, and nothing is stored. " +
    "Answers `{ liked: true, blend }`: `blend` is the Mix room when they had liked your crew. Nothing is said in your crew chat: a line only for a like that stood would tell the crew what the answer hides.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: LikeRequestSchema } } },
  },
  responses: {
    200: { description: "Like recorded", content: { "application/json": { schema: wrap(LikeResponseSchema) } } },
    ...standardErrors,
  },
})

// GET /api/mobile/events/{eventId}/room-preview
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/room-preview",
  tags: ["Mobile Events"],
  summary: "The room from the door: how many are here, how many share your taste",
  description:
    "Anyone who can open the event (404 otherwise). `hereCount` is distinct people here right now: checked in and seen within the last 30 minutes (D-065; the socket's `hereCount`, not `checkInCount`); `earlierCount` the rest still checked in, and `hereConfirmed` is deprecated (equals `hereCount`). `tasteMatchCount` is a bucket of those here now and visible to you who share at least one interest, never the count (it could be differenced across a join): `3` for three to nine, `10` for ten or more, `null` for fewer than three (or no interests of your own). An installed client prints it as \"N people here share your taste\".",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Preview", content: { "application/json": { schema: wrap(RoomPreviewResponseSchema) } } },
    ...standardErrors,
  },
})

// POST + GET /api/mobile/events/{eventId}/waves
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/waves",
  tags: ["Mobile Events"],
  summary: "Wave at someone in the room (recorded)",
  description: ROOM_BAN_GATE +
    "Recorded (SCRUM-1042): one wave per person per room, never re-sent — a second tap answers `{ sent: true, mutual: false }` and stores and emits nothing. " +
    "A new wave needs both people checked in now. A **wave back** (they waved at you here) may be sent until the room closes, even if either of you has left. " +
    "Two waves, or a wave and an old like (read as a hidden wave, never shown), open the anonymous conversation: `mutual: true` with `conversationId` and `pseudonyms`, `room:match` to both, and the match push to the earlier one only. " +
    "Otherwise `room:wave` goes to the recipient, unless their own lists hide you (you left each other, or they reported you): the wave is then stored and answered as any other, and nobody is pinged (SCRUM-1476). No push for a single wave.\n\n" +
    "**Limits, read before anything about the recipient:** 20 per room per hour, 60 a day; 5 per room per hour and 15 a day for an account under 24 h; 5 per room per hour once 20 of your waves in the last 24 h are unanswered. Counted from stored waves, so a refused wave never counts.\n\n" +
    "`toUserId` must be the handle this event's roster gave you (SCRUM-371). A raw user id, another event's handle or a forged one is answered exactly as somebody not in the room (403 `RECIPIENT_NOT_HERE`). Your own id is 400.\n\n" +
    "**For your crew (`asCrewId`, crews 5-A):** a crew → person wave, stored as the crew like with `is_wave` and shown to that person alone, or might not be shown (`crewWaves` on `GET` here, `crewRooms` on `GET /waves`, a `room:crew_wave` ping, `wavedAtYou` on the crew's card); never a line in your crew's chat, never a push. The crew like's rules, limits (the 30 a day) and refusals about your own crew apply (403 not checked in, crew not here, no room for one more). Every refusal about THEM — not here, not open to crews, a block across the crew, a friend, a member of your own crew, banned, a forged handle — is `{ sent: true, mutual: false }`, storing nothing. Their wave back at the crew opens the Mix (`blend`).\n\n" +
    "**Error codes:** `VALIDATION_FAILED` (400, waving at yourself), `NOT_CHECKED_IN` (403, you: not in the room, staff, a host, or the room closed), `RECIPIENT_NOT_HERE` (403 — not in the room, hidden, banned, a friend, a host, or a block either way; and also when YOU have Show online off, since a hidden person waves at nobody (SCRUM-1056); deliberately indistinguishable), `RATE_LIMITED` (429, a limit above, with `retryAfter`; says nothing about them)",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: WaveRequestSchema } } },
  },
  responses: {
    200: { description: "Recorded (or already recorded)", content: { "application/json": { schema: wrap(WaveResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/waves",
  tags: ["Mobile Events"],
  summary: "Who waved at you in this room",
  description: ROOM_BAN_GATE +
    "Newest first, 20 a page (`cursor` from `nextCursor`). Room handles and the roster's name only, never an id or a photo. Hidden: anybody blocked either way, a pair that left each other, friends, anybody you reported, suspended, hidden from the roster or banned from the room. A like is never listed. " +
    "Readable by a guest who was checked in here while the room is open; after it closes `open: false` and an empty list. A host or staff gets 403 `NOT_CHECKED_IN`. " +
    "Crews that waved at you (crews 5-A) are apart, in `crewWaves` / `crewTotal` on the first page, so `total` still matches `waves` for builds that know no crew row.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({ cursor: z.string().optional() }),
  },
  responses: {
    200: { description: "Waves received here", content: { "application/json": { schema: wrap(ReceivedWavesResponseSchema) } } },
    ...standardErrors,
  },
})

// GET /api/mobile/waves
registry.registerPath({
  method: "get",
  path: "/api/mobile/waves",
  tags: ["Mobile Events"],
  summary: "Rooms where a wave is waiting for you (Banter's pinned rows)",
  description:
    "One entry per open room with an unanswered wave: how many, the newest, and the newest three for the row's pile (`latestFaces`: handle and name only), as `GET /events/{eventId}/waves` names them. Never a room you run or host or were banned from, never a closed room: closed counts from the run's last held day, so a festival whose last day was called off closes with the day before. At most 20 rooms. Crews' waves are in `crewRooms`, by the same rules.",
  security: bearerAuth,
  responses: {
    200: { description: "Waiting waves by room", content: { "application/json": { schema: wrap(WavesWaitingResponseSchema) } } },
    ...standardErrors,
  },
})

// GET + PUT /api/mobile/events/{eventId}/matches/preferences
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/matches/preferences",
  tags: ["Mobile Events"],
  summary: "Your own choices for this room, and its lens",
  description: ROOM_BAN_GATE +
    "Your row only: intent, reveal, open to crews, your answer to tonight's question, why you are here (work lens), and the room's `lens` (what leads on a card here and the question it asks). In the room only (403 otherwise), as PUT. Nothing about anybody else.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Your preferences", content: { "application/json": { schema: wrap(MatchPreferencesStateSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "put",
  path: "/api/mobile/events/{eventId}/matches/preferences",
  tags: ["Mobile Events"],
  summary: "Set your intent, reveal and tonight's answer for this event",
  description: ROOM_BAN_GATE +
    "Answers the same body as GET. `tonightAnswer` and `workIntent` are read by people checked in to this room, beside your pseudonym, and never by anyone who runs or hosts it.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: MatchPreferencesSchema } } },
  },
  responses: {
    200: { description: "Saved", content: { "application/json": { schema: wrap(MatchPreferencesStateSchema) } } },
    ...standardErrors,
  },
})


// GET + POST /api/mobile/events/{eventId}/peer-ratings
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/peer-ratings",
  tags: ["Mobile Events"],
  summary: "Who you can still rate for this event",
  description: ROOM_BAN_GATE +
    "Only people you matched with at this event (a conversation born of a mutual like there), and only once the event has ended. Each is the id the inbox shows for them: a conversation handle until they reveal to you, their id after. Empty is the common case.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string().uuid() }) },
  responses: {
    200: { description: "Ratable peers", content: { "application/json": { schema: wrap(RatablePeersResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/peer-ratings",
  tags: ["Mobile Events"],
  summary: "Rate someone you met",
  description: ROOM_BAN_GATE +
    "`userId` is the ref the list gave (a handle from before they revealed still works; a raw id for somebody still a pseudonym is 403). Never visible to the person rated, and no endpoint returns it to them. A harassment report goes to moderation on its own and is never averaged into a score.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: PeerRatingRequestSchema } } },
  },
  responses: {
    200: { description: "Recorded", content: { "application/json": { schema: wrap(z.object({ recorded: z.boolean() })) } } },
    ...standardErrors,
  },
})


// GET /api/mobile/events/{eventId}/interested-users
registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/interested-users",
  tags: ["Mobile Events"],
  summary: "List interested users",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({ page: z.number().optional(), limit: z.number().optional() }),
  },
  responses: {
    200: { description: "Interested users", content: { "application/json": { schema: wrap(InterestedUsersResponseSchema) } } },
    ...standardErrors,
  },
})


// POST /api/mobile/events/{eventId}/announce
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/announce",
  tags: ["Mobile Events"],
  summary: "Send announcement (organizer only)",
  description:
    "Text only, up to 1000 characters: media is refused with 400. `kind: \"sponsored\"` is refused with 400 " +
    "`Sponsored content goes out through a campaign` and writes nothing; sponsored content reaches a room only through a campaign.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: AnnounceRequestSchema } } },
  },
  responses: {
    200: { description: "Announcement sent", content: { "application/json": { schema: wrap(z.object({ id: z.string().uuid() })) } } },
    ...standardErrors,
  },
})

// GET /api/mobile/events/{eventId}/chat
const RoomNotOpenYetSchema = z
  .object({
    success: z.literal(false),
    error: z.string().describe("\"The room opens when the doors open.\""),
    errorCode: z.literal("CHAT_CLOSED"),
    reasonCode: z.literal("NOT_OPEN_YET"),
    opensAt: z.string().datetime().nullable().describe("When the room opens: at doors, 90 minutes before the event's start (when check-in opens). There is no pre-event room any more: the Lobby is the only \"before\" (SCRUM-1026)."),
    chatGroupId: z.string().uuid().optional().describe("Only when the room already exists. Reading it does not join you."),
  })
  .openapi("RoomNotOpenYet")

const NOT_OPEN_YET_NOTE =
  " Somebody the room admits who asks before it opens (a host before doors) gets 403 `CHAT_CLOSED` with `reasonCode` `NOT_OPEN_YET` and `opensAt` (ISO 8601), " +
  "plus `chatGroupId` when the room already exists; nothing is written, no membership. Anybody else gets `CHECK_IN_REQUIRED`, without `opensAt`. " +
  CHECK_IN_REQUIRED_NOTE

registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/chat",
  tags: ["Mobile Events"],
  summary: "Get event chat messages (must be checked in)",
  description: "Returns paginated messages. Moderation-hidden messages are included for the sender only, with `content: null` and `moderation_hidden: true` — render these as placeholders. A non-member is joined if the room admits them (checked in at the event, or running it); nobody else is joined, no room is made for them, and no member row is written; a `banned` member is refused 403 `USER_BANNED` instead of being served the room; a draft event answers 404. Somebody who left the room themselves is NOT rejoined: 403 `LEFT_ROOM` with `chatGroupId` in the body (rejoin with `DELETE /chat/groups/{chatGroupId}/leave`, or by checking in). `mute` is your own mute of the room's pushes. A day after the event ends the room is closed to everyone, members included: 403 `CHAT_CLOSED` with `reasonCode` `ROOM_CLOSED` (SCRUM-1026; it is kept server-side only, then purged). Lines from anybody in a block with you either way, anybody you closed a conversation with or reported are left out, and `pagination.totalCount` counts the lines you can read (SCRUM-1476)." + NOT_OPEN_YET_NOTE,
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({
      page: z.number().optional(),
      limit: z.number().optional(),
      before: z.string().datetime().optional(),
      after: z.string().datetime().optional(),
    }),
  },
  responses: {
    200: { description: "Chat messages", content: { "application/json": { schema: wrap(EventChatResponseSchema) } } },
    ...standardErrors,
    403: {
      description: "Forbidden; with `reasonCode` `CHECK_IN_REQUIRED`, not admitted (no check-in at the event); with `reasonCode` `NOT_OPEN_YET`, the room has not opened yet",
      content: { "application/json": { schema: z.union([RoomCheckInRequiredSchema, RoomNotOpenYetSchema]) } },
    },
  },
})

// POST /api/mobile/events/{eventId}/chat
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/chat",
  tags: ["Mobile Events"],
  summary: "Send event chat message (must be checked in)",
  description: [
    "Send a message to an event chat. Same moderation pipeline as group chat:",
    "",
    "1. **Spam check** → 2. **Keyword filter** (instant) → 3. **OpenAI Moderation** (raced against 1 s; a later verdict is waited for in an event room with more than 200 people inside, " +
      "and in a smaller room the message is broadcast at once and removed again if the verdict hides it)",
    "",
    "If caught before the send returns, response has `moderation_hidden: true`, `content: null`. Message is never broadcast.",
    "",
    "**Error codes:** `USER_MUTED` (403), `USER_BANNED` (403), `FORBIDDEN` with `reasonCode` `CHECK_IN_REQUIRED` (403), `SPAM_BLOCKED` (429), `MODERATION_UNAVAILABLE` (503)",
    "",
    MODERATION_UNAVAILABLE_NOTE,
    "",
    NOT_OPEN_YET_NOTE.trim(),
  ].join("\n"),
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    body: { content: { "application/json": { schema: SendMessageRequestSchema } } },
  },
  responses: {
    201: { description: "Message sent (check `moderation_hidden` — if true, content was blocked)", content: { "application/json": { schema: wrap(z.object({ message: ChatMessageSchema })) } } },
    503: moderationUnavailableError,
    ...standardErrors,
    403: checkInRequiredError,
  },
})

// Batch operations
registry.registerPath({
  method: "post",
  path: "/api/mobile/events/checkins/batch",
  tags: ["Mobile Events"],
  summary: "Batch check-in status lookup",
  description: "Get check-in status for multiple events at once. Max 50 event IDs.",
  security: bearerAuth,
  request: { body: { content: { "application/json": { schema: BatchEventIdsSchema } } } },
  responses: {
    200: { description: "Batch statuses", content: { "application/json": { schema: wrap(BatchCheckinsResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/interests/batch",
  tags: ["Mobile Events"],
  summary: "Batch interest status lookup",
  description: "Get interest status for multiple events. Max 50 event IDs.",
  security: bearerAuth,
  request: { body: { content: { "application/json": { schema: BatchEventIdsSchema } } } },
  responses: {
    200: { description: "Batch interests", content: { "application/json": { schema: wrap(BatchInterestsResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/interest-counts/batch",
  tags: ["Mobile Events"],
  summary: "Batch interest count lookup",
  description: "Get interest counts for multiple events. Max 50 event IDs.",
  security: bearerAuth,
  request: { body: { content: { "application/json": { schema: BatchEventIdsSchema } } } },
  responses: {
    200: { description: "Batch counts", content: { "application/json": { schema: wrap(BatchInterestCountsResponseSchema) } } },
    ...standardErrors,
  },
})

// === The board's requests ===

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/board/{postId}/requests",
  tags: ["Mobile Events"],
  summary: "Ask to come with somebody",
  description:
    "A request is always filed against a post, and the recipient is read off " +
    "that post — so somebody who has not put themselves forward cannot be " +
    "asked at all. Same gates as posting: RSVP 'going', a complete profile, " +
    "and room under both caps. One ask per post, ever: any earlier ask — " +
    "waiting, declined, withdrawn or accepted — is a 409 \"You have already " +
    "asked — give them a moment\", the same sentence whatever became of it, so " +
    "the refusal never tells the asker they were declined. A post by somebody " +
    "blocked either way, somebody you reported or a friend is the same 404 as a post that is gone (a closed pair's ask is taken and silenced). A `chat` post " +
    "takes no requests (422); an offer at `spacesLeft: 0` is 409 \"That offer " +
    "is full\". Closed once the doors open (403). A `message` " +
    "gets the post's moderation checks; a hit is a 422 and nothing is sent.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string(), postId: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            message: z.string().max(300).optional(),
            namesOnAccept: z.literal(true).optional().describe("The app showed \"If they say yes, you'll both see each other's first name and photo.\" Needed (with the accepter's) for the chat to open swapped."),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: "Sent, and waiting on them",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              id: z.string(),
              status: z.enum(["pending", "accepted", "declined", "withdrawn"]),
              createdAt: z.string(),
            })
          ),
        },
      },
    },
    ...standardErrors,
    409: {
      description:
        "\"You have already asked — give them a moment\" (any earlier ask on this post, " +
        "whatever became of it), or \"That offer is full\"",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
    422: {
      description: "The message was refused by moderation, or the post is a `chat` post; nothing sent",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
  },
})

const boardRequest = z.object({
  id: z.string(),
  status: z.enum(["pending", "accepted", "declined", "withdrawn"]),
  message: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  /**
   * Still answerable: pending, its event not ended, its post not taken down.
   * To the asker, also false once either of the two has blocked the other —
   * their row then reads as an ask on a withdrawn post (`post.body` null).
   */
  live: z.boolean(),
  /** The pseudonym at that event, never the name. Accepting exchanges those. */
  counterpart: z.string(),
  event: z.object({ id: z.string(), title: z.string(), startTime: z.string() }),
  post: z.object({
    id: z.string(),
    kind: z.enum(["offer", "seeking", "chat"]),
    /** Null once the post is withdrawn or removed — its words leave with it. */
    body: z.string().nullable(),
  }),
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/board/requests",
  tags: ["Mobile Events"],
  summary: "Your Lobby requests, both directions",
  description:
    "Not scoped to an event: a request is answered from a notification days " +
    "after the Lobby was last opened. Pending first, then newest — a decided " +
    "request is history and an undecided one is a person waiting. A decline is " +
    "never delivered: in `outgoing` a declined ask reads `status: \"pending\"`, " +
    "`decidedAt: null`, live until it lapses with its event or post, and sorts " +
    "with the pending ones — `declined` only ever appears in `incoming`. A " +
    "declined ask the asker withdrew reads `withdrawn` to them and `declined` to " +
    "the author. Asks from somebody blocked either way are left out of " +
    "`incoming`; in `outgoing` an ask to them reads as an ask on a withdrawn " +
    "post. Each direction lists live asks first, then settled, then lapsed, up " +
    "to 50.",
  security: bearerAuth,
  responses: {
    200: {
      description: "What is waiting on you, and what you are waiting on",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              incoming: z.array(boardRequest),
              outgoing: z.array(boardRequest),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

// === Reporting and blocking from the board (SCRUM-322) ===

const boardReportBody = {
  body: {
    content: {
      "application/json": {
        schema: z.object({
          reason: z.enum(["harassment", "hate_speech", "inappropriate_content", "spam", "other"]),
          description: z.string().max(500).optional(),
        }),
      },
    },
  },
}
const reported = {
  description: "Report filed",
  content: { "application/json": { schema: wrap(z.object({ reported: z.literal(true) })) } },
}
const blocked = {
  description: "Blocked — the same transaction and response as POST /users/{userId}/block",
  content: { "application/json": { schema: wrap(z.object({ blocked: z.literal(true) })) } },
}
const BY_POST =
  "The Lobby never gives the client a user id, so the author is resolved on the server " +
  "and never returned. Allowed for anyone who can read this event's Lobby (RSVP'd or " +
  "favourited) or has an ask on the post — a withdrawn or removed post included. " +
  "Anything else, including no such post, is 404. Your own post is 400."

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/board/{postId}/report",
  tags: ["Mobile Events"],
  summary: "Report a Lobby post",
  description:
    BY_POST +
    " Lands in the admin reports queue as \"Lobby · offer|seeking|chat\" (stored in " +
    "`message_reports` as `message_type: \"board_post\"`). Rate limited per user.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string(), postId: z.string() }), ...boardReportBody },
  responses: { 201: reported, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/board/{postId}/block",
  tags: ["Mobile Events"],
  summary: "Block a Lobby post's author",
  description: BY_POST + " Then exactly POST /users/{userId}/block for that author.",
  security: bearerAuth,
  request: { params: z.object({ eventId: z.string(), postId: z.string() }) },
  responses: { 200: blocked, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/board/requests/{requestId}/report",
  tags: ["Mobile Events"],
  summary: "Report a Lobby ask",
  description:
    "Either of the ask's two people may report it; the report is about the other one, " +
    "resolved on the server and never returned. Anyone else, or no such ask, is 404. Lands " +
    "in the admin reports queue as \"Lobby ask\" (`message_type: \"board_request\"`). " +
    "Rate limited per user.",
  security: bearerAuth,
  request: { params: z.object({ requestId: z.string() }), ...boardReportBody },
  responses: { 201: reported, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/board/requests/{requestId}/block",
  tags: ["Mobile Events"],
  summary: "Block the other person on a Lobby ask",
  description:
    "Either of the ask's two people may block the other, by the ask. Anyone else, or no " +
    "such ask, is 404. Then exactly POST /users/{userId}/block for that person.",
  security: bearerAuth,
  request: { params: z.object({ requestId: z.string() }) },
  responses: { 200: blocked, ...standardErrors },
})

registry.registerPath({
  method: "patch",
  path: "/api/mobile/board/requests/{requestId}",
  tags: ["Mobile Events"],
  summary: "Answer a Lobby request",
  description:
    "Accept or decline if you were asked; withdraw if you did the asking — " +
    "'withdrawn' is a separate status from 'declined' because afterwards, " +
    "which of the two people ended it is the thing worth knowing. Accepting " +
    "opens a pseudonymous conversation scoped to the event, marked with its " +
    "Lobby request so the client can tell it from a match. Still possible " +
    "after the doors open: a pending request holds a slot in the asker's cap, " +
    "so an unanswerable one would consume it for ever. Accepting an `offer` " +
    "with a number of seats spends one atomically; the last seat goes to " +
    "exactly one accept and the other is 409 \"That offer is full\" (the ask " +
    "stays pending). Withdrawing succeeds on a pending or declined ask and " +
    "again on a withdrawn one — a decline is never delivered to the asker, " +
    "so withdrawing one cannot be the place it lands; only an accepted ask is 409. " +
    "Between people who already have a link (a friendship, any conversation open or closed, any friend request, a report) an ask is decided when it is MADE: recorded as declined and silenced, pending to the asker, never shown to the author and never pushed. If the pair becomes linked between ask and accept, the accept answers 404 exactly as for an ask the author was never shown, and so does a block — there is no 409 for a closed pair any more. " +
    "From an asker who is deleted, suspended or locked as known to be under 18, `accept` and `decline` are the same 404 as an ask that does not exist; `withdraw` is unchanged.",
  security: bearerAuth,
  request: {
    params: z.object({ requestId: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({ action: z.enum(["accept", "decline", "withdraw"]), namesOnAccept: z.literal(true).optional().describe("On accept: the app showed that both will see each other's first name and photo. With the ask's own `namesOnAccept` the chat opens swapped; otherwise unswapped.") }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Answered. `conversationId` is present on accept, and is always the new pseudonymous conversation.",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              id: z.string(),
              status: z.enum(["accepted", "declined", "withdrawn"]),
              conversationId: z.string().optional(),
            })
          ),
        },
      },
    },
    ...standardErrors,
    409: {
      description:
        "Accept refused, the ask left pending: \"That request has already been answered\", " +
        "\"That post was taken down\", \"That event has ended\", \"That offer is full\", or " +
        "\"This request can no longer be accepted\" (a block either way or a closed pair — " +
        "one answer for both). Withdraw: only an accepted ask is refused.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
  },
})
