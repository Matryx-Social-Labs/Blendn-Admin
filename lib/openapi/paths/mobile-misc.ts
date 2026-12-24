import { z } from "zod"
import { registry } from "@/lib/openapi/registry"
import { ErrorResponseSchema, ListPaginationSchema, ListQuerySchema, PageOrCursorQuerySchema, PaginationMetaSchema, PARTICIPATION_GATE, standardErrors, UserRefParamSchema, wrap, bearerAuth, ROOM_BAN_GATE, ReportReasonSchema } from "@/lib/openapi/schemas/common"
import {
  UserPublicProfileSchema,
  UserFavoritesResponseSchema,
  MessageRequestCreateSchema,
  MessageRequestRespondSchema,
  MessageRequestSchema,
  MessageRequestListResponseSchema,
  MessageRequestRespondResponseSchema,
  PresignedUrlRequestSchema,
  PresignedUrlResponseSchema,
  DeleteUploadRequestSchema,
  NotificationTokenRequestSchema,
  CategorySchema,
  ActiveCheckinSchema,
} from "@/lib/openapi/schemas/profile"
import { MessageResponseSchema } from "@/lib/openapi/schemas/auth"
import { MutedRoomsResponseSchema } from "@/lib/openapi/schemas/chat"
import { CheckinRequestSchema, LeftRoomSchema } from "@/lib/openapi/schemas/event"
import { LIVE_COUNT_BUCKETS, type LiveCountBucket } from "@/lib/disclosure"

/** The live-count buckets, from the one list the routes bucket with — never typed out twice. */
const LIVE_COUNT_ENUM = LIVE_COUNT_BUCKETS as unknown as [LiveCountBucket, ...LiveCountBucket[]]

// === Categories ===

registry.registerPath({
  method: "get",
  path: "/api/mobile/categories",
  tags: ["Mobile Categories"],
  summary: "List all categories",
  description: "Returns hierarchical category tree with event and interest counts.",
  security: bearerAuth,
  responses: {
    // `data.categories`, matching every other list endpoint — see
    // app/api/mobile/categories/route.ts.
    200: {
      description: "Categories",
      content: {
        "application/json": {
          schema: wrap(z.object({ categories: z.array(CategorySchema) })),
        },
      },
    },
    ...standardErrors,
  },
})

// === Venues (Hotspots) ===

const VenueListItemSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    address: z.string().nullable(),
    city: z.string().nullable(),
    latitude: z.number().nullable(),
    longitude: z.number().nullable(),
    capacity: z.number().int().nullable(),
    tier: z.enum(["live", "open", "quiet"]).describe("The tier `order=live` ranks by: `live` (somebody is live here now, `liveNow` not `quiet`), `open` (open tonight: hours for the venue's current day, or a public event starting before its day ends), else `quiet`. Present on every item, whatever the order; null `liveNow` (a caller who may not go live) never makes a venue `live`."),
    venueType: z.string().nullable(),
    venueTypeLabel: z.string(),
    area: z.string().nullable().describe("The neighbourhood, as the dataset names it (Overture's own division polygons): \"Indiranagar\". Null when unknown: never guessed, so fall back to the address or city."),
    areaSlug: z.string().nullable().describe("`area`'s slug, the value of the `area=` filter and of `areas[].slug` on `GET /api/mobile/venues/summary`. Null with `area`."),
    tonight: z
      .object({
        opensAt: z.string().regex(/^\d\d:\d\d$/),
        closesAt: z.string().regex(/^\d\d:\d\d$/),
      })
      .nullable()
      .describe("Tonight's opening from `venues.hours`: wall-clock `HH:MM` in the venue's own timezone, for the weekday of its current day (a day resets at its `dayResetHour`, not midnight). A close at or before the open runs past midnight. With two openings in a day, the later one. Null when no hours are given for that day. The venue's owner sets the week on the dashboard: one opening a day, opening at or after `dayResetHour` and closing by the next one (SCRUM-1154)."),
    floors: z.number().int().min(1).max(200).nullable()
      .describe(
        "How many floors the venue's building has, set by its owner or an admin: the 3D map draws it " +
          "`floors × 3.2` m tall over the building data's own height. `null`: use the map's height."
      ),
    distance: z
      .number()
      .nullable()
      .describe("Kilometres from the supplied lat/lon, or null when either side has no fix."),
    upcomingEventCount: z.number().int(),
    liveNow: z
      .enum(LIVE_COUNT_ENUM)
      .nullable()
      .describe(
        "How many guests are live here (Go Live), as a bucket and never a number: `quiet` is under 5, " +
          "none included. Steady for a minute per venue, slow to fall, and leaving the caller out only when " +
          "the figure counted them — the same figure as `live.liveNow` on `GET /api/mobile/venues/{venueId}`. " +
          "`null` for a caller the venue page would refuse (not onboarded, or no known adult age): hide the chip."
      ),
    nextEvent: z
      .object({
        id: z.string().uuid(),
        title: z.string(),
        slug: z.string().nullable(),
        coverImageUrl: z.string().nullable(),
        startTime: z.string().datetime(),
        endTime: z.string().datetime(),
        timezone: z.string().describe("The event's IANA zone (`events.timezone`, as `GET /events/{eventId}` sends it). Format `startTime`/`endTime` in it. Additive: absent from an older server."),
      })
      .nullable()
      .describe(
        "The soonest public event this venue is hosting, age-filtered for the caller. " +
          "Supplies the card image — `venues` has no image column of its own. Null when " +
          "nothing is coming up, so no card claims something is happening when nothing is."
      ),
  })
  .openapi("VenueListItem")

registry.registerPath({
  method: "get",
  path: "/api/mobile/venues",
  tags: ["Mobile Venues"],
  summary: "List venues (the Hotspots feed)",
  description:
    "The venue-shaped twin of the events feed. Takes the same `city`, `lat`/`lon`, `radius` " +
    "and pagination vocabulary as `GET /api/mobile/events`, because one screen switches " +
    "between them.\n\n" +
    "Returns active, non-deleted venues only. Each item carries `upcomingEventCount` and its " +
    "`nextEvent`, both computed with the **same** filter — published, public, not yet ended, " +
    "not disputed by the venue, and within the caller's `min_age` where their age is known.\n\n" +
    "**A venue a real event has taken over is left out**: from an hour before a published, public " +
    "event at it starts until that event ends (per day of a multi-day run), when its link is confirmed " +
    "or its area is at the venue, and never for a disputed link, a venue's own Go Live day, or an event " +
    "the caller is too young for. The event's card on `GET /api/mobile/events` names the venue instead " +
    "(`venue`). **A claimed venue its owner took off Blendn** (\"Open on Blendn\" switched off, D-13) is " +
    "left out too; its events still show on `GET /api/mobile/events`. An unclaimed venue is always listed. " +
    "Each item's `liveNow` is a bucket, never a count, or null for a caller who may not go live. " +
    "Ordered by name then id, so equal names keep one order across pages. 60 reads a minute per person.\n\n" +
    "`radius` has no default: sending coordinates means *sort by distance*, never *hide " +
    "anything further than N km*. `sortBy` offers `name` and `distance` only — ranking by " +
    "\"most going on\" would need a filtered relation count Prisma cannot order by.",
  security: bearerAuth,
  request: {
    query: z.object({
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      search: z.string().max(200).optional().describe("Matches name, address, city and area (the neighbourhood)."),
      city: z.string().min(1).max(100).optional(),
      lat: z.coerce.number().min(-90).max(90).optional(),
      lon: z.coerce.number().min(-180).max(180).optional(),
      radius: z.coerce.number().min(0.1).max(100).optional(),
      bbox: z.string().optional().describe("The map's view, as on GET /api/mobile/events: `minLon,minLat,maxLon,maxLat`; only venues inside it, and `pagination.totalCount` is how many are. Never with `radius`."),
      venueType: z.string().optional().describe("One venue type, or a comma list (`pub_bar,brewery`): a venue of any of them. Each must be a known type; an unknown one is a 400."),
      venueTypes: z.string().optional().describe("The same filter as `venueType`; if both are sent, a venue of either matches."),
      area: z.string().min(1).max(100).optional().describe("A neighbourhood by `areaSlug`. A venue with no area is in none."),
      order: z.enum(["live"]).optional().describe("`live`: three tiers — live now (`liveNow` not `quiet`), then open tonight (hours for the venue's current day, or a public event starting before its day ends), then the rest — each in the chosen sort, id as tiebreak, so pages never repeat or skip. A caller who may not go live gets the last two tiers. The response echoes `pagination.order: \"live\"` when applied. Venues can move between tiers between two page requests: de-duplicate by `id` across pages."),
      sortBy: z.enum(["name", "distance"]).optional(),
      sortOrder: z.enum(["asc", "desc"]).optional(),
    }),
  },
  responses: {
    200: {
      description: "Venues",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              venues: z.array(VenueListItemSchema),
              pagination: PaginationMetaSchema.extend({
                order: z.literal("live").optional().describe("Echoed only when `order=live` was applied. Pages are windows over a ranking that can shift between requests (a venue goes live), so de-duplicate by venue `id` across pages."),
              }),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

const VenueSummarySchema = z
  .object({
    total: z.number().int().describe("Venues `GET /api/mobile/venues` lists for you in this city."),
    liveCount: z.number().int().describe("Venues with live guests (`liveNow` not `quiet`) for a caller who may go live; 0 for anyone else, as their `liveNow` is null. Places, never people."),
    openTonightCount: z.number().int().describe("Venues whose tier is `open` (not also live): hours for their current day, or a public event starting before it ends."),
    types: z
      .array(z.object({ venueType: z.string(), label: z.string(), count: z.number().int() }))
      .describe("Venues per type, most first; unclassified venues are in `total` only."),
    areas: z
      .array(
        z.object({
          slug: z.string(),
          name: z.string(),
          count: z.number().int(),
          liveCount: z.number().int(),
          typeMix: z.array(z.string()).max(4).describe("Up to the 4 most common venue types here, most first."),
        })
      )
      .describe("Busiest first: live venues, then places, then slug. At most 100. Venues with no area are in no entry."),
  })
  .openapi("VenueSummary")

registry.registerPath({
  method: "get",
  path: "/api/mobile/venues/summary",
  tags: ["Mobile Venues"],
  summary: "Places counts by type and by area",
  description:
    "Counts of places, never of people, over exactly the venues `GET /api/mobile/venues` lists for you in `city`: " +
    "active, not deleted, not taken off Blendn by its owner, and not taken over by an event (the takeover rule is " +
    "per your age). The split is one grouped read; the answer is kept 60 s per city, per your age and per whether you " +
    "may go live. `lat` and `lon` are accepted and ignored. Without `city`, every city. Same limit as the list: 60 reads a minute per person.",
  security: bearerAuth,
  request: {
    query: z.object({
      city: z.string().min(1).max(100).optional(),
      lat: z.coerce.number().min(-90).max(90).optional(),
      lon: z.coerce.number().min(-180).max(180).optional(),
    }),
  },
  responses: {
    200: {
      description: "Counts",
      content: { "application/json": { schema: wrap(VenueSummarySchema) } },
    },
    ...standardErrors,
  },
})

const LiveCountBucketSchema = z
  .enum(LIVE_COUNT_ENUM)
  .describe(
    "How many guests are live here, never as a number (D-19): a count that moved from 4 to 5 as you watched " +
      "would tell you somebody just walked in. `quiet` is under 5, none included. Never counts the caller."
  )

const VenueDetailSchema = z
  .object({
    venue: z.object({
      id: z.string().uuid(),
      name: z.string(),
      address: z.string().nullable(),
      city: z.string().nullable(),
      latitude: z.number().nullable(),
      longitude: z.number().nullable(),
      venueType: z.string().nullable(),
      venueTypeLabel: z.string(),
      floors: z.number().int().min(1).max(200).nullable()
        .describe(
          "How many floors the venue's building has, set by its owner or an admin: the 3D map draws it " +
            "`floors × 3.2` m tall over the building data's own height. `null`: use the map's height."
        ),
      claimed: z.boolean().describe("False: the app may offer \"Own this place? Claim it\"."),
      capacity: z.number().int().nullable().describe("Null when unknown."),
      dayResetHour: z.number().int().min(0).max(23).describe("The local hour (venue timezone) its day starts."),
      timezone: z.string().describe("The venue's IANA timezone (`Area/Location`, or `UTC`) its day and `hours` are read in. Read this with `dayResetHour`; never derive either from a time on the phone."),
      hours: z
        .array(z.object({ day: z.number().int().min(0).max(6), open: z.string(), close: z.string() }))
        .nullable()
        .describe("Opening hours: `day` 0 (Sunday) to 6, wall-clock `HH:MM` in the venue's own timezone; a close at or before the open runs past midnight. Null until given. Set by the venue's owner on the dashboard: one opening a day, opening at or after `dayResetHour` and closing by the next `dayResetHour`, so a night always belongs to the day it starts on (SCRUM-1154)."),
      description: z.string().nullable(),
      amenities: z.array(z.string()).describe("Names from the shared amenity vocabulary (`venue_amenities`), in display order. `[]` until given."),
      upcoming: z
        .array(
          z.object({
            id: z.string().uuid(),
            title: z.string(),
            slug: z.string(),
            coverImageUrl: z.string().nullable(),
            startTime: z.string().datetime(),
            endTime: z.string().datetime(),
            timezone: z.string().describe("The event's IANA zone (`events.timezone`, as `GET /events/{eventId}` sends it). Format `startTime`/`endTime` in it. Additive: absent from an older server."),
          })
        )
        .describe("Its next public events, soonest first (id as tiebreak), at most 5: published, public, not ended, link not disputed by the venue, within your age; never its own live rooms."),
      upcomingTotal: z.number().int().optional().describe("How many events `upcoming` is the first five of: every one coming, whatever you were sent."),
      upcomingNextCursor: z
        .string()
        .nullable()
        .optional()
        .describe("Send as `?cursor=` to `GET /venues/{venueId}/upcoming` for the rest. Null when `upcoming` is the whole list."),
    }),
    live: z.object({
      open: z.boolean().describe("Whether `POST .../live` would be accepted here now (the fence aside)."),
      closedReason: z
        .enum(["event_live_here", "no_check_in_area"])
        .nullable()
        .describe("`event_live_here`: a real event has the venue — check in to `eventId` instead."),
      eventId: z.string().uuid().nullable(),
      liveNow: LiveCountBucketSchema,
      youAreLive: z.boolean(),
      expiresAt: z
        .string()
        .datetime()
        .nullable()
        .describe("When your window here ends. Count down from this, not from the tap."),
      stay: z.boolean(),
      stayUntil: z.string().datetime().nullable().describe("The furthest \"stay\" can carry your window (four hours from the first stay today); null until you chose stay."),
      venueDayId: z.string().uuid().nullable().describe("Today's room here, when you are live in it."),
      chatGroupId: z.string().uuid().nullable(),
    }),
    tonight: z
      .object({
        id: z.string().uuid(),
        title: z.string(),
        slug: z.string(),
        coverImageUrl: z.string().nullable(),
        startTime: z.string().datetime(),
        endTime: z.string().datetime(),
        timezone: z.string().describe("The event's IANA zone (`events.timezone`, as `GET /events/{eventId}` sends it). Format `startTime`/`endTime` in it. Additive: absent from an older server."),
      })
      .nullable()
      .describe("The next public event here before the venue's day resets, age-filtered for you."),
    claim: z
      .object({ url: z.string().url() })
      .nullable()
      .describe(
        "The public claim page (`/claim/venue/{venueId}`) on the dashboard host, for an unclaimed venue; null once " +
          "claimed. Open it as given: it is built for the environment the app is talking to."
      ),
  })
  .openapi("VenueDetail")

registry.registerPath({
  method: "get",
  path: "/api/mobile/venues/{venueId}",
  tags: ["Mobile Venues"],
  summary: "One venue, for Go Live",
  description:
    PARTICIPATION_GATE +
    "404 for an unknown, archived or deleted venue. Whether you could go live here now, how many " +
    "are live (a bucket), your own window, and tonight's event. Never the check-in area, and never " +
    "who is live: that is the venue day's roster, which only somebody live here may read.",
  security: bearerAuth,
  request: { params: z.object({ venueId: z.string().uuid() }) },
  responses: {
    200: { description: "The venue", content: { "application/json": { schema: wrap(VenueDetailSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/venues/{venueId}/upcoming",
  tags: ["Mobile Venues"],
  summary: "Every coming event at a venue, a page at a time",
  description:
    PARTICIPATION_GATE +
    "Where \"See all\" goes: the venue page lists the first five with `upcomingTotal` and " +
    "`upcomingNextCursor`. The same filter, order (soonest first) and age rule. `?limit=` (1-100, default 20), " +
    "`?cursor=`; a cursor that is not ours is 400. 404 for an unknown, archived or deleted venue.",
  security: bearerAuth,
  request: { params: z.object({ venueId: z.string().uuid() }), query: ListQuerySchema },
  responses: {
    200: {
      description: "A page of upcoming events",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              events: z.array(
                z.object({
                  id: z.string().uuid(),
                  title: z.string(),
                  slug: z.string(),
                  coverImageUrl: z.string().nullable(),
                  startTime: z.string().datetime(),
                  endTime: z.string().datetime(),
                  timezone: z.string().describe("The event's IANA zone (`events.timezone`, as `GET /events/{eventId}` sends it). Format `startTime`/`endTime` in it. Additive: absent from an older server."),
                })
              ),
              pagination: ListPaginationSchema,
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

const GoLiveRequestSchema = z
  .union([
    CheckinRequestSchema.extend({ minutes: z.union([z.literal(20), z.literal(45), z.literal(60)]) }),
    CheckinRequestSchema.extend({ stay: z.literal(true) }),
  ])
  .openapi("GoLiveRequest")

const GoLiveResponseSchema = z
  .object({
    venueDayId: z.string().uuid().describe("Today's room at this venue: its roster, grid and presence pings use this id."),
    chatGroupId: z.string().uuid(),
    expiresAt: z.string().datetime().describe("When this window ends. Never past the venue's daily reset."),
    stay: z.boolean(),
    stayUntil: z
      .string()
      .datetime()
      .nullable()
      .describe("For `stay`: the furthest in-fence pings may carry `expiresAt` (four hours, or the reset)."),
    checkIn: z.object({ id: z.string().uuid(), status: z.string(), checkInTime: z.string().datetime() }),
    revealSuggestion: z.boolean(),
    intentNeeded: z.boolean(),
    left: z.array(LeftRoomSchema).describe("The rooms this took you out of: \"You left {name}.\" Empty when extending."),
  })
  .openapi("GoLiveResponse")

const EventLiveHereSchema = z
  .object({
    success: z.literal(false),
    error: z.string(),
    errorCode: z.literal("EVENT_LIVE_HERE"),
    eventId: z.string().uuid().describe("The event to check in to instead."),
  })
  .openapi("EventLiveHere")

registry.registerPath({
  method: "post",
  path: "/api/mobile/venues/{venueId}/live",
  tags: ["Mobile Venues"],
  summary: "Go Live at a venue",
  description:
    "Be visible at this venue for a window you choose: `minutes` 20, 45 or 60, or `stay: true` " +
    "(60 minutes, then carried on by each presence ping inside the area, up to four hours). No window " +
    "runs past the venue's daily reset (06:00 local by default). Going live again while live extends " +
    "the window, never shortens it; going live elsewhere, or checking in to an event, ends it as a " +
    "switch. When it ends you are checked out (`expired`) and the venue's room closes to you.\n\n" +
    "Refusals, in order: 404 unknown, archived or deleted venue; " +
    "(403 `AGE_RESTRICTED` carries `reasonCode` `AGE_UNKNOWN` when no age is on file, same sentence); " +
    PARTICIPATION_GATE +
    "409 `EVENT_LIVE_HERE` with `eventId` when a public event linked to this venue is on or starts " +
    "within the hour — check in to it instead; 400 `GPS_TOO_VAGUE` for a fix worse than 150 m, " +
    "`NO_CHECK_IN_AREA` for a venue with no check-in area, `OUT_OF_RANGE` for a position outside it; " +
    "last, 403 `PLUS_REQUIRED` for `stay` where Blendn+ is gated in the venue's city and the caller " +
    "holds neither Plus nor a live Night Pass (open the paywall). In a city's launch season `stay` is " +
    "everyone's. While a stay runs, a ping no longer carries it once Plus lapses in a gated city: it " +
    "ends at most 20 minutes after the last ping that did.",
  security: bearerAuth,
  request: {
    params: z.object({ venueId: z.string().uuid() }),
    body: { content: { "application/json": { schema: GoLiveRequestSchema } } },
  },
  responses: {
    200: { description: "Live", content: { "application/json": { schema: wrap(GoLiveResponseSchema) } } },
    409: { description: "A real event has the venue", content: { "application/json": { schema: EventLiveHereSchema } } },
    ...standardErrors,
  },
})

// === Work fields ===

registry.registerPath({
  method: "get",
  path: "/api/mobile/work-fields",
  tags: ["Mobile Categories"],
  summary: "List the coarse fields of work",
  description:
    "The eighteen buckets `profiles.work_field` accepts, as `{ slug, label }`. Served rather " +
    "than hardcoded in the client: a hardcoded copy cannot show a bucket added after the build " +
    "shipped, and free text is the mistake `profiles.interests` made — 'Software' and 'software " +
    "engineering' never match. Identical for every caller and safe to cache for an hour. " +
    "Also carries `expertiseByField` — the specialisms inside each bucket, keyed by the same " +
    "slugs — because the picker is one question in two steps and a client with only the first " +
    "would have to fetch between two taps of the same screen. `other` is present with an empty " +
    "array on purpose: a missing key and a knowingly empty one must not look the same.",
  security: bearerAuth,
  responses: {
    200: {
      description: "Work fields",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              workFields: z.array(z.object({ slug: z.string(), label: z.string() })),
              expertiseByField: z.record(
                z.string(),
                z.array(z.object({ slug: z.string(), label: z.string() }))
              ),
              maxExpertise: z.number().int(),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

// GET /api/mobile/profile-options
registry.registerPath({
  method: "get",
  path: "/api/mobile/profile-options",
  tags: ["Mobile Categories"],
  summary: "The matching v2 profile vocabulary",
  description:
    "What the profile editor picks from (plan v2 §8): `languages` besides English (at most `maxLanguages`), `homeStates` " +
    "(states, union territories and `abroad`), the twelve `signs` with their Western and rashi names, and the twelve " +
    "`thisOrThat` questions (answer `a` or `b` through PUT /me/this-or-that). Every one is display only — printed as a " +
    "shared line, never used to rank. Identical for every caller of one URL, cached for an hour. " +
    "Per country (SCRUM-711): `?country=` (a market code, `IN` or `CA`, either case) answers with that country's lists " +
    "(Canada: English and French first, provinces and territories, no India-only questions) plus `country` and `regionWord`; " +
    "any other value, or an empty one, is the neutral view (every language by name, no `homeStates`, only the questions asked " +
    "everywhere) with both null — never India's. With no `?country=` the answer is India's, byte for byte as installed builds read it.",
  security: bearerAuth,
  request: { query: z.object({ country: z.string().optional().describe("A market code (`IN`, `CA`); anything else is the neutral view.") }) },
  responses: {
    200: {
      description: "The vocabulary",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              languages: z.array(z.object({ slug: z.string(), label: z.string() })),
              maxLanguages: z.number().int(),
              homeStates: z.array(z.object({ slug: z.string(), label: z.string() })),
              signs: z.array(z.object({ slug: z.string(), western: z.string(), rashi: z.string(), symbol: z.string() })),
              thisOrThat: z.array(z.object({ slug: z.string(), a: z.string(), b: z.string() })),
              country: z.enum(["IN", "CA"]).nullable().optional().describe("Sent only with `?country=`: whose lists these are; null for the neutral view."),
              regionWord: z
                .enum(["state", "province"])
                .nullable()
                .optional()
                .describe("Sent only with `?country=`: what this country calls a `homeStates` entry; null where there are none."),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

const ThisOrThatAnswers = z
  .record(z.string(), z.enum(["a", "b"]))
  .describe("Question slug → `a` or `b`, for the questions still asked")

// GET /api/mobile/me/this-or-that
registry.registerPath({
  method: "get",
  path: "/api/mobile/me/this-or-that",
  tags: ["Mobile Profiles"],
  summary: "Your this-or-that answers",
  description: "Yours only — `/me`, no id. Display only: \"you both picked filter coffee over chai\" on a card when shared.",
  security: bearerAuth,
  responses: {
    200: { description: "Your answers", content: { "application/json": { schema: wrap(z.object({ answers: ThisOrThatAnswers })) } } },
    ...standardErrors,
  },
})

// PUT /api/mobile/me/this-or-that
registry.registerPath({
  method: "put",
  path: "/api/mobile/me/this-or-that",
  tags: ["Mobile Profiles"],
  summary: "Answer, change or take back this-or-that answers",
  description:
    "`{ answers: { [question]: \"a\" | \"b\" | null } }`: a choice sets it, `null` takes it back, a question not sent is " +
    "left alone. An unknown question or choice refuses the whole request (400) — nothing is half saved. 409 " +
    "`PROFILE_REQUIRED` before the account has a profile. Rate limited per user. Answers with every answer you now hold.",
  security: bearerAuth,
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({ answers: z.record(z.string(), z.enum(["a", "b"]).nullable()) }),
        },
      },
    },
  },
  responses: {
    200: { description: "Saved", content: { "application/json": { schema: wrap(z.object({ answers: ThisOrThatAnswers })) } } },
    409: { description: "No profile yet", content: { "application/json": { schema: ErrorResponseSchema } } },
    ...standardErrors,
  },
})

// === Users ===

registry.registerPath({
  method: "get",
  path: "/api/mobile/users/{userId}",
  tags: ["Mobile Users"],
  summary: "Get user public profile",
  description: ROOM_BAN_GATE +
    "What a room card opens. `userId` may be a room handle, and `id` echoes it as sent (SCRUM-371). A handle is answered in that room's terms — revealed there, or a friend with `friends_see_me_in_rooms` on — never from a reveal, like or conversation elsewhere. For somebody the room keeps anonymous only `id`, `name` (their pseudonym there), `age` and `location` (both null), `ageBand`, `tenure`, `isOwnProfile` and `identityVisible` come back (D-030, SCRUM-1384): no exact age, city, join date or counts. A raw id that does not name them also sends `age`/`location` null, `ageBand`/`tenure` null and no `memberSince` or `stats`. `connection` is present only when `identityVisible` is true. A friend's raw id (a friendship, no block either way, no open pseudonymous conversation) is named like `GET /friends/{userId}` does (SCRUM-863). A crew's, Mix's or Lobby post's handle is that room's card for somebody it admits now — a crew's first name, a Mix's or post's pseudonym, the same fields with `ageBand` null (no event to count a band over) — and 404 for anyone else (SCRUM-864).",
  security: bearerAuth,
  request: { params: z.object({ userId: UserRefParamSchema }) },
  responses: {
    200: { description: "User profile", content: { "application/json": { schema: wrap(UserPublicProfileSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/users/{userId}/shared-events",
  tags: ["Mobile Users"],
  summary: "Past events you have both been to",
  description: ROOM_BAN_GATE +
    "\"You've both been to\" on the person page (SCRUM-1042): ended events (not venue days) you and this person were both checked in to, newest first (`startTime` desc, id breaking ties). " +
    "Only events where they were not a pseudonym to you: they revealed there, they revealed to you in the conversation that event's mutual like opened, or they let friends recognise them in rooms and you are friends. " +
    "Never an event the caller's organisation ran or whose venue it owns. `userId` may be a room handle, gated as `GET /users/{userId}` gates the name: a ref that does not name them to you (or names them only by their pending request) answers an empty list, never an error. " +
    "A block either way is a 404; a closed conversation, yourself, an account nobody can reach (deleted, suspended or locked as under 18) or an id nobody has, an empty list; a cursor that is not one of ours, a 400. `pagination.totalCount` is the whole list on every page. Default `limit` 20, at most 100.",
  security: bearerAuth,
  request: { params: z.object({ userId: UserRefParamSchema }), query: ListQuerySchema },
  responses: {
    200: {
      description: "Shared events",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              events: z.array(
                z.object({
                  id: z.string().uuid(),
                  title: z.string(),
                  startTime: z.string().datetime(),
                  timezone: z.string().describe("The event's IANA zone, for its date."),
                  venueName: z.string().nullable(),
                  coverImageUrl: z.string().nullable(),
                })
              ),
              pagination: ListPaginationSchema,
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/users/{userId}/favorites",
  tags: ["Mobile Users"],
  summary: "Get user's favorite events",
  description: "Each event carries `visibility` (`public`, `unlisted` or `private`), so a saved card can say an event is unlisted, and `changedAt`/`changedFields` (`GET /events/:id`'s), so it can say \"New time\", and `organizer` as `GET /events/:id` sends it (`{ id, name, image, kind }`: the org's id or null, never a user's). Page by `?page=` or by `?cursor=` (newest saved first, the id breaking ties); `pagination.nextCursor` is on both.",
  security: bearerAuth,
  request: {
    params: z.object({ userId: z.string().uuid() }),
    query: PageOrCursorQuerySchema.extend({
      timeFilter: z.enum(["upcoming", "past"]).optional(),
      lat: z.number().optional(),
      lon: z.number().optional(),
    }),
  },
  responses: {
    200: { description: "Favorites", content: { "application/json": { schema: wrap(UserFavoritesResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/users/{userId}/block",
  tags: ["Mobile Users"],
  summary: "Block user",
  security: bearerAuth,
  request: { params: z.object({ userId: UserRefParamSchema }) },
  responses: {
    200: { description: "Blocked", content: { "application/json": { schema: wrap(z.object({ blocked: z.literal(true) })) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/users/{userId}/block",
  tags: ["Mobile Users"],
  summary: "Unblock user",
  description:
    "`userId` is the `blocked_id` from `GET /users/blocked` (an opaque `bk_…` ref to one of your " +
    "blocks), a room handle, or — for older clients — a raw id. Only a block you made is removed; " +
    "anything else is a 200 that changes nothing.",
  security: bearerAuth,
  request: { params: z.object({ userId: UserRefParamSchema }) },
  responses: {
    200: { description: "Unblocked", content: { "application/json": { schema: wrap(z.object({ blocked: z.literal(false) })) } } },
    ...standardErrors,
  },
})

// === Message Requests ===

registry.registerPath({
  method: "post",
  path: "/api/mobile/message-requests",
  tags: ["Mobile Message Requests"],
  summary: "Send message request",
  description: ROOM_BAN_GATE +
    PARTICIPATION_GATE +
    "Both of you must have attended the same event, or it is the same 404 as an id nobody has (it was 400). " +
    "A Lobby room's handle (`board_post`) is taken back only while that room seats you both (its author or an accepted asker, the post standing, the room not over); then the room stands in for the shared event, and the recipient's list says `metIn.kind: \"board_post\"`. Otherwise it is the same 404. " +
    "429 `RATE_LIMITED` with `retryAfter`: 20 a day, 3 a day for an account under 24 hours old, and at most 10 unanswered at once " +
    "(not accepted, from the last 7 days; a decline, a block and a silent 201 below each hold a slot), all checked before the recipient is read. " +
    "409 if a request is pending or accepted in either direction, if you already sent one that was declined — a rejection is not an invitation to try again — or if you already have a conversation; the person who declined may ask you. **Those 409s are said only when `identityVisible` would be true for the recipient** (SCRUM-371): to anyone else they answer 201 with this same shape and a fresh id, write nothing and notify nobody, so a room handle cannot be probed for a friend DM or an earlier request. A pair that left each other (an unmatch) is one of these: the silent 201 to anyone else, and to a caller who can see who this is 404 `User not found`, never the 409 (SCRUM-1476). A request to somebody who reported you is an ordinary 201 and is kept as already declined; the recipient is not notified (SCRUM-1630). `recipientId` may be a room handle and is echoed as sent. The response names the recipient by that ref only: their name and photo are what accepting discloses, not asking.",
  security: bearerAuth,
  request: {
    body: { content: { "application/json": { schema: MessageRequestCreateSchema } } },
  },
  responses: {
    201: { description: "Request sent", content: { "application/json": { schema: wrap(z.object({ request: MessageRequestSchema })) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/message-requests",
  tags: ["Mobile Message Requests"],
  summary: "List received message requests",
  security: bearerAuth,
  request: {
    query: z.object({
      status: z.enum(["pending", "accepted", "declined", "blocked"]).optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
    }),
  },
  responses: {
    200: { description: "Requests", content: { "application/json": { schema: wrap(MessageRequestListResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/message-requests/{requestId}/respond",
  tags: ["Mobile Message Requests"],
  summary: "Respond to message request",
  description:
    "Recipient only. A request that is not yours to answer is 404, the same as one that does not exist, so a sender cannot check which request ids are real (SCRUM-371). **Only `accept` notifies the sender** (a push and a bell row, naming nobody). `decline` and `block` send nothing: the product has no declined state, and a no is silent (SCRUM-621). " +
    "`accept` from an account known to be under 18 is 403 `AGE_RESTRICTED` with `reasonCode` `AGE_RESTRICTED` and the participation sentence (SCRUM-1169); `decline` and `block` are open to everyone. " +
    "From a sender who is deleted, suspended or locked as known to be under 18, `accept` and `decline` are the same 404 as a request that does not exist; `block` is unchanged. " +
    "An `accept` or a `decline` of a request already declined is that 404 too (SCRUM-1630). `block` is 200 and stored whatever became of the request: one that still waits becomes `blocked`, an answered one keeps its status.",
  security: bearerAuth,
  request: {
    params: z.object({ requestId: z.string().uuid() }),
    body: { content: { "application/json": { schema: MessageRequestRespondSchema } } },
  },
  responses: {
    200: { description: "Response recorded", content: { "application/json": { schema: wrap(MessageRequestRespondResponseSchema) } } },
    ...standardErrors,
  },
})

// === Uploads ===

registry.registerPath({
  method: "post",
  path: "/api/mobile/uploads/presigned-url",
  tags: ["Mobile Uploads"],
  summary: "Get presigned upload URL",
  description: "Returns a presigned URL for direct file upload to S3/Tigris. URL expires in 15 minutes. `size` (the file's byte length) is required at every app version and signed into the URL as `content-length`: PUT exactly that many bytes. A missing `size`, or one above the folder's ceiling, is 400.",
  security: bearerAuth,
  request: {
    body: { content: { "application/json": { schema: PresignedUrlRequestSchema } } },
  },
  responses: {
    200: { description: "Presigned URL", content: { "application/json": { schema: wrap(PresignedUrlResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/uploads/delete",
  tags: ["Mobile Uploads"],
  summary: "Delete uploaded file",
  description:
    "Only your own profile photo (`profile/<yourId>/…` on our bucket); any other URL, a chat upload included, is 403. Always `deleted: true`: a photo moderation has not judged yet is kept until its verdict (deleted then if clean), and one it pulled is held, not deleted.",
  security: bearerAuth,
  request: {
    body: { content: { "application/json": { schema: DeleteUploadRequestSchema } } },
  },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: wrap(z.object({ deleted: z.literal(true) })) } } },
    ...standardErrors,
  },
})

// === Notifications ===

registry.registerPath({
  method: "post",
  path: "/api/mobile/notifications/token",
  tags: ["Mobile Notifications"],
  summary: "Register push notification token",
  description:
    "`channelSet: 2` says this build has the Android channels `matches`, `crew` and `after-the-night`; a push to it is filed under one channel per kind, and `event_changed` is sent as itself. Without it the push is exactly what it always was (`event_changed` goes as `event_update`).",
  security: bearerAuth,
  request: {
    body: { content: { "application/json": { schema: NotificationTokenRequestSchema } } },
  },
  responses: {
    200: { description: "Token registered", content: { "application/json": { schema: wrap(MessageResponseSchema) } } },
    ...standardErrors,
  },
})

const NotificationPreferencesSchema = z
  .object({
    matches: z.boolean().describe("Matches and friends: match, reveal and its request, friend request and accepted, Lobby ask and its answer."),
    crew: z.boolean().describe("Your crew: invite, \"We're here\", a Mix."),
    night: z.boolean().describe("After the night: \"How was it?\"."),
    waves: z.boolean().describe("Somebody in the room waved at you. Off sends nothing, not even a bell row; the room's wave list still has them."),
  })
  .openapi("NotificationPreferences")

registry.registerPath({
  method: "get",
  path: "/api/mobile/me/muted-rooms",
  tags: ["Mobile Notifications"],
  summary: "The rooms you silenced",
  description:
    "Settings › Notifications › Muted rooms, newest mute first. Each row is a `GET /chat/groups` row (`kind` is `event`, `crew` or `blend`; `mute` says until when), built by the same code. Listed: a mute in force now (not lapsed) in a room that list would show: live, through its owner's door (a dissolved crew, a closed Mix, a Mix across a block, a ban or a leave are not). Keyset-paged on when you muted the room (reading it does not move it) then the room id; `limit` 1-100 (default 50), and a `cursor` an earlier answer did not give is a 400. A page may be shorter than `limit` with a `nextCursor` when many rooms in a row are not listed. Rate-limited as a read.",
  security: bearerAuth,
  request: { query: z.object({ limit: z.coerce.number().int().min(1).max(100).optional(), cursor: z.string().optional() }) },
  responses: {
    200: { description: "A page of muted rooms", content: { "application/json": { schema: wrap(MutedRoomsResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/me/notification-preferences",
  tags: ["Mobile Notifications"],
  summary: "Which kinds of push you want",
  description:
    "All four default to true. `matches`, `crew` and `night` stop the push only; the bell still fills. `waves` off sends nothing, bell row included. Offers keep `GET/PUT /me/offers`. The GET also says `mutedRooms`: how many rooms you have silenced, the ones `GET /me/muted-rooms` lists, counted up to 1000 (show \"999+\" at 1000). PUT does not send it.",
  security: bearerAuth,
  responses: {
    200: { description: "The switches", content: { "application/json": { schema: wrap(NotificationPreferencesSchema.extend({ mutedRooms: z.number().int().min(0).max(1000) })) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "put",
  path: "/api/mobile/me/notification-preferences",
  tags: ["Mobile Notifications"],
  summary: "Change which kinds of push you want",
  description: "Any non-empty subset of real booleans; a missing one is left as it is; an unknown key is a 400. Answers all four.",
  security: bearerAuth,
  request: {
    body: { content: { "application/json": { schema: NotificationPreferencesSchema.partial().strict() } } },
  },
  responses: {
    200: { description: "The switches now", content: { "application/json": { schema: wrap(NotificationPreferencesSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/notifications/token",
  tags: ["Mobile Notifications"],
  summary: "Unregister push notification token",
  security: bearerAuth,
  request: {
    query: z.object({ token: z.string() }),
  },
  responses: {
    200: { description: "Token removed", content: { "application/json": { schema: wrap(MessageResponseSchema) } } },
    ...standardErrors,
  },
})

/*
 * The notifications centre — the bell in The Pulse's top bar.
 *
 * Every row is written by `sendPushNotification`, *before* the token lookup, so
 * the feed holds what was sent rather than what was delivered. The three ways a
 * push does not arrive — notifications off, no device registered, expired token
 * — are all reasons to look at the bell, not reasons for it to be empty.
 *
 * Messages are not here: DMs and room messages live in their own inbox, and the
 * feed never returns `private_message`, `group_message` or `event_checkin`
 * (`NOT_IN_THE_BELL` in `lib/push-notifications.ts`).
 */
const NotificationSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum([
    "event_update",
    "announcement",
    "message_request",
    "message_request_response",
    "waitlist_promoted",
    "match",
    "reveal_request",
    "reveal",
    "board_request",
    "board_request_accepted",
    "friend_request",
    "friend_accepted",
    "rating_request",
    "crew_invite",
    "crew_here",
    "blend",
    "venue_offer",
    "event_changed",
    "report_actioned",
    "event_cancelled",
    "board_post_removed",
    "wave",
  ]),
  title: z.string(),
  body: z.string(),
  /**
   * The same payload the push carried, so the app has one deep-link switch. An `event_changed` row written since
   * SCRUM-1091 also carries `field` (`time` | `venue`), `from` and `to` (two ISO instants with `timeZone`, the event's
   * IANA zone; or two venue names, `from` absent when there was none), so the row can say "New time: 9:30 PM, was 8:00 PM".
   */
  data: z.record(z.string(), z.unknown()).nullable(),
  readAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  display: z
    .object({
      title: z
        .string()
        .optional()
        .describe(
          "The row's own words, in place of the stored title: \"{full name} wants to be friends\" and \"{full name} wants to message you\" while the ask waits; \"Crew invite: {crew}\" while the crew may be named; \"Someone from {crew} is here\" (\"{n} from {crew} are here\" when `data.count` > 1) for a member of a crew still standing; a crew's plan (`data.kind: \"crew_plan\"`) is not an arrival and gets none."
        ),
      context: z
        .string()
        .optional()
        .describe(
          "The counterpart, by the name the reader sees it by now, and only while they may: a match's pseudonym (conversation open, no block), the Mix room's name (the room's door admits the reader), the inviting crew (the Crews screen would list the invite: open, not lapsed, the inviter a member and a friend, no block with anyone in it; or a member; the crew neither dissolved nor hidden). Absent otherwise and on every other kind."
        ),
      visual: z
        .discriminatedUnion("type", [
          z
            .object({ type: z.literal("photo"), uri: z.string(), name: z.string() })
            .describe("A named person's photo. `name` is the one the row's title uses: draw their initial under the photo while it loads."),
          z.object({ type: z.literal("initial"), name: z.string() }).describe("A named person with no photo: draw their initial on their hue (`personFace`)."),
          z.object({ type: z.literal("creature"), pseudonym: z.string() }),
          z.object({ type: z.literal("emblem"), seed: z.string() }),
          z.object({
            type: z.literal("event"),
            cover: z.string().nullable(),
            badge: z.enum(["clock", "map-pin", "megaphone", "star"]),
            cancelled: z.boolean(),
          }),
        ])
        .optional(),
    })
    .optional()
    .describe(
      "What the row can say for the reader beyond the push's nameless words, only where they may already see it: a friend request's asker and a message request's sender (full name; photo, else `initial`) while it waits; a match's room pseudonym (also as `context`), of an account that can be reached; a crew's emblem seed, with `context` naming the Mix's room or the inviting crew while the reader may see them; an event's cover. Absent when it cannot be resolved: draw the kind's own tile. `stack` is not sent."
    ),
  open: z
    .boolean()
    .optional()
    .describe(
      "Sent for `friend_request`, `crew_invite`, `message_request`, `board_request` and `reveal_request`: whether it is still the reader's to answer. false once accepted, declined, dismissed, withdrawn, or gone, or once its sender cannot be reached."
    ),
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/notifications",
  tags: ["Mobile Notifications"],
  summary: "List the caller's notifications, newest first",
  description:
    "Cursor-paginated because the list grows at the head — offset pages would repeat rows as new ones arrive. Returns only the caller's own; `user_id` comes from the token and is never a parameter. `unreadCount` ships with the feed so the bell needs one request rather than two. A build that knows `event_changed` says so with `X-Channel-Set: 2` (the number it posts with its push token); without it, or with a value below 2, an `event_changed` row is served as `kind` and `data.type` `event_update` so the tap opens the event, and the stored row is untouched. `unreadCount` leaves out talk-asks (message requests, Lobby asks, reveal asks: plain lines here, answered in Banter); `talkAsks` and `badgeCount` count the waiting ones. A fixed number of statements however long the page (`bell-cost.itest.ts`).",
  security: bearerAuth,
  request: {
    headers: z.object({
      "X-Channel-Set": z.coerce
        .number()
        .int()
        .min(1)
        .optional()
        .describe("The channel set this build has (`2` for Flow 9 and its kinds). Absent on every build before it."),
    }),
    query: z.object({
      cursor: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      unread: z.enum(["true", "false"]).optional(),
    }),
  },
  responses: {
    200: {
      description: "Notifications",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              notifications: z.array(NotificationSchema),
              unreadCount: z
                .number()
                .int()
                .max(1000)
                .describe("The bell's number: unseen rows that are not talk-asks (`message_request`, `board_request`, `reveal_request` are never counted). Capped at 1000: at 1000 there may be more (show \"999+\")."),
              talkAsks: z
                .object({
                  messageRequests: z.number().int().describe("Message requests waiting on you, as `GET /message-requests?status=pending` counts them."),
                  lobbyAsks: z.number().int().describe("Lobby asks waiting on you, as `GET /board/requests` lists its live incoming ones."),
                })
                .describe("The asks the Banter dot carries (requests placement A)."),
              badgeCount: z
                .number()
                .int()
                .describe("The app icon's number: the bell plus the Banter dot, i.e. `unreadCount` + live conversations with something unread from the other person (a thread, not a message) + `talkAsks.messageRequests` + `talkAsks.lobbyAsks`. The Banter dot is `badgeCount - unreadCount`. Every push carries this same number as its `badge`."),
              pagination: z.object({
                limit: z.number().int(),
                hasMore: z.boolean(),
                nextCursor: z.string().uuid().optional(),
              }),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/notifications",
  tags: ["Mobile Notifications"],
  summary: "Clear the caller's notifications",
  description:
    "Deletes rather than marks read — a 'clear all' that leaves every row in place is a lie the retention query trips over. It clears every row, waiting requests included, so the feed never sends `clearKeepsRequests`.",
  security: bearerAuth,
  responses: {
    200: {
      description: "Cleared",
      content: { "application/json": { schema: wrap(z.object({ deleted: z.number().int() })) } },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/notifications/read",
  tags: ["Mobile Notifications"],
  summary: "Mark notifications read",
  description:
    "Omit `ids` to mark all of the caller's. The caller's `user_id` stays in the filter even when ids are named, so a uuid alone cannot reach somebody else's row. Already-read rows are skipped rather than re-stamped — `read_at` answers 'when did they see this', and a bell tapped twice must not move the answer.",
  security: bearerAuth,
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({ ids: z.array(z.string().uuid()).max(200).optional() }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Marked",
      content: {
        "application/json": {
          schema: wrap(z.object({ marked: z.number().int(), unreadCount: z.number().int().max(1000).describe("The bell's number, as on the feed: talk-asks left out, capped at 1000.") })),
        },
      },
    },
    ...standardErrors,
  },
})

/*
 * The amenity vocabulary — what an event can say it offers.
 *
 * Public, like `/categories`: a fixed vocabulary carrying nothing about any
 * person or event. Requiring a token would only mean the organiser's picker
 * cannot be drawn until after sign-in, for no gain.
 */
registry.registerPath({
  method: "get",
  path: "/api/mobile/amenities",
  tags: ["Mobile Events"],
  summary: "List the amenity vocabulary",
  description:
    "Active amenities only, in the vocabulary's own `sort_order` — alphabetical would put \"Accessible Entrance\" at the top of every picker and card. A retired amenity (`is_active = false`) still resolves on events that reference it; it simply stops being offered for new ones, because deleting one would rewrite what past events said they offered.",
  responses: {
    200: {
      description: "Amenities",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              amenities: z.array(
                z.object({
                  id: z.string().uuid(),
                  name: z.string(),
                  slug: z.string(),
                  subtitle: z.string().nullable(),
                  icon: z.string().nullable(),
                })
              ),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

// === Active Checkins ===

const PlaceInsideSchema = z
  .object({
    kind: z.enum(["event", "venue"]),
    eventId: z.string().uuid().nullable().describe("The event; always null for a venue, whose door is Go Live by `venueId`."),
    venueId: z.string().uuid().nullable().describe("A venue's id (Go Live); null for an event."),
    name: z.string(),
    venueName: z.string().nullable(),
    startTime: z.string().datetime().nullable().describe("The event's day; null for a venue."),
    endTime: z.string().datetime().nullable(),
    going: z.boolean().describe("Your RSVP is `going`."),
    saved: z.boolean(),
    checkedIn: z.boolean().describe("You are checked in here now: at an event by its id, at a venue by the venue your live day is at."),
  })
  .openapi("PlaceInside")

registry.registerPath({
  method: "post",
  path: "/api/mobile/checkins/inside",
  tags: ["Mobile Checkins"],
  summary: "Which places am I inside",
  description:
    "Every place whose door would admit you at this position, judged as the doors judge (SCRUM-704): the event's " +
    "own fence or a venue's Go Live area, the accuracy allowance, the event's day (cancelled days and not-yet-open " +
    "ones are out), onboarding, the age rule, a private event's guest list, and a venue a linked event has taken " +
    "over (the event is listed instead). Light the disc and dock the pass from this alone. In the order the pass " +
    "docks: an event you are going to or saved; events before venues; the event whose day started first; the " +
    "nearest. At most 10, with `total`. No distance is returned: a venue's area is shown to nobody.\n\n" +
    "`current` is the room you are in now (or null), so with a place that is not `checkedIn` the pass can say " +
    "\"Checking in here takes you out of {current.name}.\" before the hold (SCRUM-635). A fix worse than 150 m " +
    "places you nowhere (`places: []`), as the doors refuse it. POST so the position never sits in a logged URL. " +
    "Rate limited per user (20 a minute).",
  security: bearerAuth,
  request: { body: { content: { "application/json": { schema: CheckinRequestSchema } } } },
  responses: {
    200: {
      description: "Places inside",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              places: z.array(PlaceInsideSchema),
              total: z.number().int(),
              current: z
                .object({
                  eventId: z.string().uuid(),
                  kind: z.enum(["event", "venue_day"]),
                  venueId: z.string().uuid().nullable(),
                  name: z.string(),
                })
                .nullable(),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/checkins/active",
  tags: ["Mobile Checkins"],
  summary: "Get active check-ins",
  description: "Returns all events the user is currently checked into.",
  security: bearerAuth,
  responses: {
    200: { description: "Active check-ins", content: { "application/json": { schema: wrap(z.object({ checkIns: z.array(ActiveCheckinSchema) })) } } },
    ...standardErrors,
  },
})

/*
 * === Trust & safety, account, Apple sign-in ===
 *
 * These five endpoints shipped without spec entries — found by
 * __tests__/openapi-coverage.test.ts rather than by anyone noticing. Three of
 * them are the safety surface (report a message, report a user, list who you
 * have blocked), which is precisely the part a client developer must not have
 * to reverse-engineer from the source.
 */

registry.registerPath({
  method: "post",
  path: "/api/mobile/auth/apple",
  tags: ["Mobile Auth"],
  summary: "Sign in with Apple",
  description:
    "Exchanges an Apple identity token for Blend'n access and refresh tokens. `fullName` is only supplied by Apple on the very first authorisation, so persist it then — it is not sent again.",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            identityToken: z.string().min(1),
            fullName: z
              .object({
                givenName: z.string().nullable().optional(),
                familyName: z.string().nullable().optional(),
              })
              .optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Authenticated",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              accessToken: z.string(),
              refreshToken: z.string(),
              user: z.object({
                id: z.string(),
                email: z.string(),
                name: z.string().nullable(),
              }),
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/messages/{messageId}/report",
  tags: ["Mobile Safety"],
  summary: "Report a message",
  description:
    "Reports a group or private message. `messageType` is required because the two live in different tables and the id alone is ambiguous. `reason` is at most 200 characters, `description` 2000. 429 after 30 reports of any of these kinds in a day (message, user, event, room).",
  security: bearerAuth,
  request: {
    params: z.object({ messageId: z.string().uuid() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            messageType: z.enum(["group", "private"]),
            reason: ReportReasonSchema,
            description: z.string().max(2000).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Report filed", content: { "application/json": { schema: wrap(MessageResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/users/{userId}/report",
  tags: ["Mobile Safety"],
  summary: "Report a user",
  description: "`reason` is at most 200 characters, `description` 2000. 429 once you have filed 30 reports in a day.",
  security: bearerAuth,
  request: {
    params: z.object({ userId: UserRefParamSchema }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            reason: ReportReasonSchema,
            description: z.string().max(2000).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Report filed", content: { "application/json": { schema: wrap(MessageResponseSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/report",
  tags: ["Mobile Safety"],
  summary: "Report an event",
  description:
    "An unsafe venue, a misleading listing, a dangerous organizer. No check-in " +
    "required: two of those three are visible from the listing, and the value is " +
    "catching them before somebody travels to the venue. `reason` is at most 200 characters. 429 once you have filed 30 reports in a day.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            reason: ReportReasonSchema,
            description: z.string().max(2000).optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: "Report filed",
      content: { "application/json": { schema: wrap(z.object({ reported: z.boolean() })) } },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/users/blocked",
  tags: ["Mobile Safety"],
  summary: "List blocked users",
  description:
    "`blocked_id` is an opaque ref to the block (`bk_…`), not the person's account id: somebody " +
    "blocked by their Lobby post or room handle was never shown an id, and this list must not be " +
    "where it arrives. Send it back to `DELETE /users/{userId}/block` to unblock. A name and photo " +
    "appear only where the identity rules allow. Newest first, a page at a time (`?limit=`, `?cursor=`: without `limit` or `cursor` up to 200, " +
    "otherwise default 100, 1-100) with `pagination.totalCount` the whole list. " +
    "`?q=` (1-100 characters, trimmed; longer is 400) searches on the server, case-insensitively, over `seen_as`, `seen_in`, a match's pseudonym " +
    "and a real name only where the list would show it, so a name the identity rules hide finds nobody; `totalCount` is then the matches. " +
    "60 a minute per person.",
  security: bearerAuth,
  request: { query: ListQuerySchema.extend({ q: z.string().max(100).optional().describe("Search: a substring of the pseudonym, the place or a name the list may show.") }) },
  responses: {
    200: {
      description: "Blocked users",
      content: {
        "application/json": {
          schema: wrap(
            z.object({
              users: z.array(
                z.object({
                  /** An opaque ref to this block (`bk_…`), never an account id. */
                  blocked_id: z.string(),
                  blocked_user_name: z.string().nullable(),
                  blocked_user_photo: z.null().describe("Always null: the blocked list draws a creature, never a face (SCRUM-834). The key stays for installed builds."),
                  reason: z.string().nullable(),
                  blocked_at: z.string().datetime(),
                  seen_as: z
                    .string()
                    .nullable()
                    .describe("The pseudonym you were shown for them when you blocked (a room's, the Lobby's, a match's): draw its creature and use it as the row's name when `blocked_user_name` is null. Never a real name. Null when none was shown or not recorded (blocks before 2026-11-20 outside a match). Additive."),
                  seen_in: z
                    .string()
                    .nullable()
                    .describe("Where you blocked them from: the event's title, a venue day's venue, or a crew's, a Mix's or a post's room name (a message request sent from a Lobby room keeps that room's name). Null when blocked from no place (a profile, Friends) or not recorded. Additive."),
                  account_deleted: z.boolean().describe("Their account has been deleted since; the block stays, and can still be removed. Additive."),
                })
              ),
              pagination: ListPaginationSchema,
            })
          ),
        },
      },
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/account",
  tags: ["Mobile Profile"],
  summary: "Delete your own account",
  description:
    "Anonymises the account rather than hard-deleting the row. Events, chat messages and check-ins cascade from User, so a real delete would destroy other people's event history and conversations along with yours. An Apple-linked account's Sign in with Apple grant is revoked after the erasure when the app sends `appleAuthorizationCode` (only if the code's Apple ID is the one linked); best effort, and never a reason the deletion fails. Who is deleting: the body carries `password`, `googleIdToken` or `appleIdentityToken`; with none, 403 REAUTH_REQUIRED at every app version (SCRUM-1242), audited, and nothing is erased.",
  security: bearerAuth,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            appleAuthorizationCode: z
              .string()
              .min(1)
              .max(2048)
              .optional()
              .describe("A fresh `authorizationCode` from Sign in with Apple (valid 5 minutes). Send it when the account signed in with Apple; it is exchanged and revoked, never stored or logged. Omitted: the revoke is skipped and audited."),
            password: z.string().min(1).max(200).optional().describe("Who is deleting (SCRUM-944 (3)): a password account's password. Wrong → 403 PASSWORD_INCORRECT."),
            googleIdToken: z.string().min(1).max(4096).optional().describe("An SSO account's Google ID token, issued within 15 minutes and linked to it. Otherwise 403 REAUTH_REQUIRED."),
            appleIdentityToken: z.string().min(1).max(4096).optional().describe("An SSO account's Apple identity token, issued within 15 minutes and linked to it. Otherwise 403 REAUTH_REQUIRED."),
          }).strict().describe("Strict: an unknown key or a wrong type is a 400 and erases nothing."),
        },
      },
    },
  },
  responses: {
    200: { description: "Account deleted", content: { "application/json": { schema: wrap(MessageResponseSchema) } } },
    ...standardErrors,
  },
})

/*
 * Blendn+ (step 11). The paywall's two calls. Plus itself is granted only by
 * the stores' webhook (`/api/webhooks/revenuecat`, not part of this API).
 */
const PlusStatusSchema = z
  .object({
    active: z.boolean().describe("Blendn+ is unlocked now: a subscription, a live Night Pass, the trial or a referral month."),
    gated: z
      .boolean()
      .describe(
        "Blendn+ is for sale to this person: gated in the city of their latest night (an open check-in is the latest). False in a launch season — sell nothing, say Plus is free there."
      ),
    product: z.enum(["plus", "night_pass"]).nullable(),
    source: z
      .enum(["apple", "google", "grant"])
      .nullable()
      .describe("`grant`: the trial or a referral month. Manage a store subscription in that store."),
    expiresAt: z.string().datetime().nullable().describe("When the row that lasts longest ends; null never ends."),
    changedAt: z
      .string()
      .datetime()
      .nullable()
      .describe("The latest `updated_at` over every `plus` and `night_pass` row, including rows not yet started (a stacked Night Pass). Null with none. Additive."),
    plan: z
      .enum(["monthly", "quarterly", "yearly"])
      .nullable()
      .describe(
        "The store plan of the described subscription, from the product its newest delivery names (a PRODUCT_CHANGE is skipped: the new plan counts from the renewal that bills it). Null when not known: a grant, a Night Pass, no purchase, a store row with no delivery, a product we do not sell. Kept for a cancelled or expired subscription. Additive."
      ),
    state: z
      .enum(["active", "cancelled", "grace", "hold", "paused", "expired", "refunded"])
      .optional()
      .describe(
        "Where a store subscription or Night Pass stands, from the newest RevenueCat delivery about it. Omitted when not known (a grant, no purchase, a delivery that says nothing). `cancelled`: auto-renew is off and access runs to `expiresAt`. `grace`: a billing issue, still in the store's grace period. `hold`: Google's account hold. `refunded`: a store refund ended it. Present for someone with nothing live too (`expired`, `refunded`)."
      ),
    grant: z
      .enum(["trial", "referral"])
      .optional()
      .describe("Which free month the live access is. Omitted for a store purchase and for nobody."),
  })
  .openapi("PlusStatus")

registry.registerPath({
  method: "get",
  path: "/api/mobile/me/plus",
  tags: ["Mobile Profiles"],
  summary: "Do I have Blendn+, and until when",
  description:
    "Read after a purchase or restore and polled until `active`: the app saying \"bought\" unlocks " +
    "nothing — the store's webhook grants it, usually within seconds. Not cached (`no-store`). " +
    "Not a gate: every Plus feature is checked on the server.",
  security: bearerAuth,
  responses: {
    200: { description: "Blendn+ status", content: { "application/json": { schema: wrap(PlusStatusSchema) } } },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/me/plus/paywall-events",
  tags: ["Mobile Profiles"],
  summary: "Record what the Blendn+ paywall did",
  description:
    "Measurement only (`product_events`, one row per person, day, step and trigger). The app keeps " +
    "the cooldowns. `purchased` here grants nothing.",
  security: bearerAuth,
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            event: z.enum(["shown", "dismissed", "purchase_started", "purchased", "restored"]),
            trigger: z.enum(["go_live_expiry", "second_event", "first_match", "recap", "perk", "profile"]),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Recorded",
      content: { "application/json": { schema: wrap(z.object({ recorded: z.literal(true) })) } },
    },
    ...standardErrors,
  },
})
