import { z } from "zod"
import { ACCOUNT_MAX_AGE } from "@/lib/age"
import { registry } from "@/lib/openapi/registry"
import { FriendOfferSchema, PagedPaginationSchema, RoomLensSchema, RoomPersonFactsFields, UserRefParamSchema, StoredLocationSchema } from "./common"

/**
 * These mirror `lib/validations/profile.ts`, and a test holds them to it.
 *
 * They drifted silently once: the spec was six fields behind the route --
 * `goals`, `looking_for` and the four preference booleans -- so the client
 * coding against `/api-docs` sent key names the route ignores and every
 * settings toggle persisted nothing. `openapi-coverage.test.ts` verified that
 * every *path* was documented, which is exactly why a missing *field* got
 * through; it now compares this body against the validator's own keys.
 *
 * Importing the validator directly would be better and does not survive the
 * build: `zod-to-openapi` patches the zod instance it is handed, Next gives the
 * two modules separate copies, and `.openapi()` is then missing from anything
 * built in `lib/validations`. Jest resolves modules differently and passes,
 * which is the worst version of this -- green locally, broken in CI. So the
 * duplication stays and the test is what makes it safe.
 */
export const UpdateProfileRequestSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    phone: z.string().max(20).optional().nullable(),
    // Under 18 locks the account (D-027; see the PUT's description).
    age: z.number().int().min(0).max(ACCOUNT_MAX_AGE).optional().nullable(),

    // Write-only, and it supersedes `age` above wherever both exist. A stored
    // age is a snapshot that starts decaying the day it is taken; a birth date
    // is not. No response carries this back — not even to its owner — because
    // it is materially more identifying than the number derived from it.
    // Rejected outright if it does not parse, is in the future, or implies an
    // age over 100; a date under 18 locks the account (see the PUT's description).
    dateOfBirth: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .openapi({ example: "1998-04-17", description: "YYYY-MM-DD. Write-only." }),

    location: z.string().max(200).optional().nullable().openapi({
      description:
        "A city, or `lat,lon`, which is turned into the city on save (one lookup). If that lookup fails the stored location is kept and the rest of the update is saved. `null` or empty clears it.",
    }),
    homeCitySlug: z.string().min(1).max(64).optional().nullable().openapi({
      description:
        "Where the person goes out normally: a `slug` from GET /events/cities. A preview city is accepted; an unknown or hidden one is 400. `null` clears it. Your own, never shown to anybody else; read it back as `profile.homeCitySlug` on GET and PUT of your own profile.",
    }),
    bio: z.string().max(500).optional().nullable(),
    occupation: z.string().max(100).optional().nullable(),
    education: z.string().max(100).optional().nullable(),
    interests: z.array(z.string()).optional(),
    photos: z.array(z.string().url()).max(6).optional(),
    blur_photo: z
      .string()
      .url()
      .optional()
      .nullable()
      .openapi({
        description:
          "A 40px derivative of the primary photo, made on the device (`createBlurDerivative`) and uploaded like a photo: the `publicUrl` of your own upload, stored as a sealed copy, 4 KB at most (`too_large` above — the app's 40px JPEG is 1–2 KB), moderated after the response. Cleared when a save changes `photos[0]` without a new one or leaves no photos, and when moderation pulls the primary; refused (`no_photo`) on a profile with no photo. `null` clears it. Served ONLY to viewers who have not earned the real photos — the matched-but-unrevealed state. Never send the real URL with a blur applied in the app: the original then sits in the payload and the device cache, where the blur is undone in one step.",
      }),
    goals: z.array(z.string()).optional(),
    looking_for: z.array(z.string()).optional(),
    onboarded: z.boolean().optional(),

    /*
     * How you would like to enter a room: named, or as a pseudonym. Defaults
     * false, and it is a *suggestion* — check-in returns it as
     * `revealSuggestion` and still creates the row with `revealed: false`, so
     * being named remains a tap in the room rather than a setting that acts at
     * a distance.
     */
    reveal_by_default: z.boolean().optional(),

    // What this person is generally open to. The per-event override lives on
    // PUT /events/:eventId/matches/preferences; this is the default under it.
    intent_default: z
      .array(z.enum(["dating", "networking", "friendship", "just_here"]))
      .max(4)
      .optional(),

    // Matching inputs, never card content: these are returned to the owner and
    // to nobody else.
    gender: z.enum(["woman", "man", "non_binary", "prefer_not_to_say"]).optional().nullable(),
    interested_in: z
      .array(z.enum(["woman", "man", "non_binary", "prefer_not_to_say"]))
      .max(4)
      .optional(),

    /*
     * Show `orientation` to people who can already see who you are — matches,
     * open conversations, rooms you revealed yourself in. Not to everyone.
     *
     * Defaults false and stays false unless deliberately set: orientation is
     * special-category data under GDPR Article 9, so silence is not consent.
     * The second gate is `maySeeIdentity`, because a field more sensitive than
     * a name cannot be less protected than one.
     */
    show_orientation: z.boolean().optional(),

    /*
     * The labels they hold. `interested_in` is what matching reads; these are
     * only *sometimes* enough to derive it, so both are stored. Send
     * `interested_in` explicitly and it wins over derivation. Returned to its
     * owner always, and to others only under the two gates above.
     *
     * Up to three, distinct, and "prefer not to say" cannot be combined with
     * anything — declining to answer is not a fourth thing you are.
     * `interested_in` derives from the **union**, so adding a label never
     * narrows who you are shown.
     */
    orientations: z
      .array(
        z.enum([
          "straight",
          "gay",
          "lesbian",
          "bisexual",
          "pansexual",
          "queer",
          "asexual",
          "prefer_not_to_say",
        ])
      )
      .max(3)
      .optional(),

    // Deprecated, still accepted: writes a single label into `orientations`.
    // Kept because dropping it would make an old client's save succeed while
    // silently storing nothing. Send `orientations`.
    orientation: z
      .enum([
        "straight",
        "gay",
        "lesbian",
        "bisexual",
        "pansexual",
        "queer",
        "asexual",
        "prefer_not_to_say",
      ])
      .optional()
      .nullable(),

    // A slug from GET /work-fields, never free text — "Software" and
    // "software engineering" as two buckets is the mistake `interests` made.
    // Unlike the fields above this one is public: a coarse bucket is an
    // attribute, an employer is an address.
    work_field: z.string().optional().nullable(),
    expertise: z
      .array(z.string())
      .optional()
      .describe(
        "Up to three specialism SLUGS from `expertiseByField[work_field]` on GET /work-fields. Silently pruned to the ones the resulting work_field owns — including when this request changes only the field, which is how a Design → Finance move drops 'UX Psychology' rather than leaving it under a contradicting heading."
      ),

    // Top level, snake_case, no `preferences` wrapper and no camelCase alias.
    // The app was sending twelve variants of these four and matching none.
    push_enabled: z.boolean().optional(),
    show_online: z.boolean().optional(),
    read_receipts: z.boolean().optional(),
    share_location: z.boolean().optional(),
    // Off by default: friends are pseudonyms in a room unless this is on.
    friends_see_me_in_rooms: z.boolean().optional(),

    // Matching v2 (plan v2 §8), display only — slugs from GET /profile-options.
    languages: z
      .array(z.string())
      .max(5)
      .optional()
      .describe("Languages besides English, at most five distinct slugs. An unknown slug refuses the request."),
    home_state: z.string().optional().nullable().describe("A state or union territory slug, or `abroad`. Null clears it."),
    sun_sign: z
      .string()
      .optional()
      .nullable()
      .describe("Opt-in. A sign slug (`leo`), sent with `sign_system`; both null takes the sign off. One without the other is 400."),
    sign_system: z.enum(["western", "rashi"]).optional().nullable().describe("Which calendar the sign is in: `western` or `rashi`."),
    shows_up_badge: z.boolean().optional().describe("Show \"Shows up\" on your card. Off unless turned on."),
    show_badges: z.boolean().optional().describe("Show the badges your check-ins earned on your card. On unless turned off."),
    source: z
      .string()
      .optional()
      .describe(
        "Where the account came from: `door`, `link`, `invite`, `web` or `share` (SCRUM-1273). The first one sent is kept; later ones " +
          "are ignored, as are unknown values (never refused). Never read back in a response."
      ),
  })
  .openapi("UpdateProfileRequest")

export const InterestCategoryIdsSchema = z
  .object({
    categoryIds: z.array(z.string().uuid()).min(1),
  })
  .openapi("InterestCategoryIds")

// Response schemas
const InterestSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable(),
  addedAt: z.string().datetime().optional(),
})

export const ProfileResponseSchema = z
  .object({
    id: z.string(),
    email: z.string().email().optional().describe("Your own profile only."),
    name: z
      .string()
      .nullable()
      .describe("`Attendee` when you cannot see who they are; their pseudonym there through a room handle that keeps them anonymous."),
    pseudonym: z
      .string()
      .optional()
      .describe(
        "SCRUM-1046: the same name as `name`, present exactly when it IS a room pseudonym (a room handle that keeps them anonymous, a Mix's or a Lobby post's card). Never a real name; absent for a raw id, a named card, a crew's card and anybody with no pseudonym in that room."
      ),
    image: z.string().nullable().optional().describe("Absent when you cannot see who they are."),
    createdAt: z
      .string()
      .datetime()
      .optional()
      .describe("Only when you may see who this is: absent for a room card and for a raw id that does not name them (D-030)."),
    friend: FriendOfferSchema.optional().describe(
      "Only on somebody else's profile you may see, never your own or a stranger's or a room-anonymous card."
    ),
    profile: z.object({
      id: z.string().uuid(),
      phone: z.string().nullable(),
      name: z.string().nullable(),
      age: z.number().nullable().describe("Null for somebody you may not see who this is (a room card, or a raw id that does not name them; D-030). The key stays."),
      location: StoredLocationSchema.openapi({ description: "Null for somebody you may not see who this is (D-030). The key stays. Otherwise the city as stored: null while it is still coordinates, and a read never looks it up (SCRUM-1229)." }),
      ageBand: RoomPersonFactsFields.ageBand.optional().describe("Only for somebody you may not see who this is: a room card's band (`GET /users/{userId}` has the rule), null for a raw id."),
      tenure: RoomPersonFactsFields.tenure.optional().describe("Only for somebody you may not see who this is: new / regular on a room card, null for a raw id."),
      bio: z.string().nullable(),
      occupation: z.string().nullable(),
      education: z.string().nullable(),
      photos: z.array(z.string()),
      /*
       * The blurred still, under two names: `blur_photo` on your own profile
       * (the row), `blurPhoto` on somebody who cannot yet be identified — sent
       * there instead of `photos`.
       */
      blur_photo: z.string().nullable(),
      blurPhoto: z.string().nullable().optional(),
      interests: z.array(z.string()).describe("The profile row's own strings. Category interests are the top-level `interests`."),
      goals: z.array(z.string()),
      looking_for: z.array(z.string()),
      intent_default: z.array(z.enum(["dating", "networking", "friendship", "just_here"])),
      reveal_by_default: z.boolean(),
      gender: z.string().nullable(),
      interested_in: z.array(z.string()),
      work_field: z.string().nullable(),
      expertise: z
        .array(z.string())
        .describe(
          "On your own profile the stored slugs (`design_ux_research`), which PUT takes back. On anybody else's, LABELS — 'UX Research'. Outside the identity gate for the same reason work_field is: a subject, not a person. Empty for anyone who has not picked."
        ),
      onboarded: z.boolean(),
      created_at: z.string().datetime(),
      updated_at: z.string().datetime(),

      /*
       * Present for the owner, so the settings switch can render in the state
       * they left it. Present for others only when `show_orientation` is true
       * *and* the caller passes `maySeeIdentity` — absent, not null, so a
       * client cannot tell "withheld" from "not answered".
       */
      show_orientation: z.boolean().optional(),
      orientations: z.array(z.string()).optional(),

      // Read these back under `profile`, with these names. The client had been
      // looking for `shareReadReceipts` and falling back to `true`, so every
      // switch showed ON whatever the user had chosen.
      push_enabled: z.boolean(),
      show_online: z.boolean(),
      read_receipts: z.boolean(),
      share_location: z.boolean(),
      friends_see_me_in_rooms: z.boolean(),

      /*
       * Matching v2. Your own profile: the stored slugs, plus
       * `suggested_sun_sign` (the Western sign of your birth date, for the
       * editor's prefill — never stored until you pick it). Anybody else's:
       * LABELS, and only when you can see who they are (`languages`,
       * `home_state`, `sign`); before that they are Tier B (§8.5).
       */
      languages: z.array(z.string()).optional(),
      home_state: z.string().nullable().optional(),
      sun_sign: z.string().nullable().optional(),
      sign_system: z.enum(["western", "rashi"]).nullable().optional(),
      shows_up_badge: z.boolean().optional(),
      show_badges: z.boolean().optional(),
      homeCitySlug: z.string().nullable().optional().describe("Your own profile only: where you go out normally, a `slug` from GET /events/cities."),
      tier_b_changed_at: z
        .string()
        .datetime()
        .nullable()
        .optional()
        .describe("Your own profile: when languages, home state, sign or work field last changed. A change after you check in is not used for that room's lines."),
      suggested_sun_sign: z.string().nullable().optional(),
      sign: z.string().nullable().optional().describe("Their sign as a label, \"Leo ♌\" — others' profiles, when identified."),
      badges: z
        .array(z.object({ kind: z.enum(["shows_up", "nights_out"]), label: z.string() }))
        .optional()
        .describe(
          "What check-ins earned: \"5+ nights this month\" and, if they turned it on, \"Shows up\". Derived on read. Present (possibly empty) when `show_badges` is not off, for you and for anybody who can see who they are; absent otherwise. \"Regular here\" is never here: it belongs to a card in that venue's room."
        ),
      earned_badges: z
        .array(z.object({ kind: z.enum(["shows_up", "nights_out"]), label: z.string() }))
        .optional()
        .describe("Your own profile only: what your check-ins earned, whether or not `show_badges` is on, so Me can keep the card. Additive."),
      photo_states: z
        .array(
          z.object({
            url: z.string().nullable().describe("Null for a pulled photo: its object is withdrawn and a CDN may still hold the old URL."),
            pulled: z.boolean().describe("Moderation took this photo down. Its object is withdrawn: draw a tile that says so, not the image."),
            pulled_at: z.string().datetime().nullable(),
            was_main: z.boolean().describe("It was the main photo, so the next one is now."),
          })
        )
        .optional()
        .describe(
          "Your own profile only. `photos` in order with `pulled: false`, then the photos moderation pulled in the last 7 days, newest first, with `pulled: true` (a pulled photo is gone from `photos`)."
        ),
    }).nullable().describe(
      "Your own profile: every column but `date_of_birth`, with `age` derived. Anybody else's is a subset: " +
        "`id, age, onboarded, location, interests, work_field, expertise`, plus `bio, occupation, education, photos` " +
        "(and `orientations` when shown) if you can see who they are, else `blurPhoto`, with `age` and `location` null and " +
        "`ageBand`/`tenure` null (D-030). A room card is `id, age: null, onboarded, location: null, ageBand, tenure`."
    ),
    interests: z
      .array(InterestSchema)
      .optional()
      .describe("Absent through a room handle for somebody that room keeps anonymous."),
  })
  .openapi("ProfileResponse")

export const InterestsResponseSchema = z
  .object({
    interests: z.array(InterestSchema),
  })
  .openapi("InterestsResponse")

export const UserPublicProfileSchema = z
  .object({
    id: z.string().openapi({
      description:
        "The `userId` path segment as sent — a room handle in, the same handle out — so the real id behind a handle is never echoed. Your own profile answers with your own id.",
    }),
    name: z.string(),
    pseudonym: z
      .string()
      .optional()
      .describe(
        "SCRUM-1046: the same name as `name`, present exactly when it IS a room pseudonym (a room handle that keeps them anonymous, a Mix's or a Lobby post's card). Never a real name; absent for a raw id, a named card, a crew's card and anybody with no pseudonym in that room (whose `name` is then \"Attendee\")."
      ),
    friend: FriendOfferSchema.optional().describe(
      "Only on somebody else you may see (`identityVisible`), under the same rule as `GET /profiles/{userId}`; never your own or a card a room keeps anonymous."
    ),
    badges: z
      .array(z.object({ kind: z.enum(["shows_up", "nights_out"]), label: z.string() }))
      .optional()
      .describe(
        "What check-ins earned, on the flat card: the same badges, under the same rule, as `profile.badges` on `GET /profiles/{userId}` — present (possibly empty) when the person has not turned `show_badges` off and you may see who they are (`identityVisible`); absent otherwise."
      ),
    image: z.string().nullable().optional(),
    photos: z.array(z.string()).optional(),
    age: z.number().nullable().describe("Null when `identityVisible` is false (D-030). The key stays for installed builds."),
    location: StoredLocationSchema.openapi({ description: "Null when `identityVisible` is false (D-030). The key stays. Otherwise the city as stored: null while it is still coordinates, and a read never looks it up (SCRUM-1229)." }),
    ageBand: RoomPersonFactsFields.ageBand.optional().describe("Only when `identityVisible` is false. " + (RoomPersonFactsFields.ageBand.description ?? "")),
    tenure: RoomPersonFactsFields.tenure.optional().describe("Only when `identityVisible` is false. " + (RoomPersonFactsFields.tenure.description ?? "")),
    bio: z.string().nullable().optional(),
    occupation: z.string().nullable().optional(),
    education: z.string().nullable().optional(),
    work_field: z
      .string()
      .nullable()
      .optional()
      .describe("The coarse work bucket, outside the identity gate (SCRUM-458). Absent through a room handle for somebody that room keeps anonymous."),
    blurPhoto: z
      .string()
      .nullable()
      .optional()
      .describe("A stored blurred derivative, present only when `identityVisible` is false and the ref is not a room handle (SCRUM-458). Never the real photo."),
    languages: z.array(z.string()).optional().describe("Language labels. Present only when `identityVisible` is true (Tier B, plan v2 §8.5)."),
    homeState: z.string().nullable().optional().describe("Home state label. Present only when `identityVisible` is true."),
    sign: z.string().nullable().optional().describe("\"Leo ♌\" when they chose to show a sign. Present only when `identityVisible` is true."),
    interests: z
      .array(InterestSchema)
      .optional()
      .describe("Empty unless `identityVisible` is true (the key stays); absent through a room handle for somebody that room keeps anonymous."),
    memberSince: z
      .string()
      .datetime()
      .optional()
      .describe("Only when `identityVisible` is true: absent for a room card and for a raw id that does not name them (D-030)."),
    stats: z
      .object({
        eventsAttended: z.number(),
        eventsFavorited: z.number(),
        eventsOrganized: z.number(),
        savedCount: z
          .number()
          .optional()
          .describe("Your own profile only: how many events your default (upcoming) saved list holds. Additive."),
      })
      .optional()
      .describe("Only when `identityVisible` is true: absent for a room card and for a raw id that does not name them (D-030)."),
    sharedInterests: z
      .array(z.string())
      .optional()
      .describe("The names of the interests you and this person both picked. Only for somebody else you may see (`identityVisible`). Additive."),
    isOwnProfile: z.boolean(),
    tonight: z
      .object({
        lens: RoomLensSchema,
        answer: z.string().nullable(),
        workIntent: z.enum(["hire", "find_work", "build", "learn"]).nullable().describe("Why they are here (\"Here to hire\"): the `work` lens only, else null."),
      })
      .optional()
      .describe("Tonight's question and their answer (null: none yet), and at a work-lens event why they are here. Only through an event room handle, only to somebody checked in to that room now, never to anyone who runs or hosts the event, and only when the room asks a question; absent otherwise. The same whether or not `identityVisible`."),
    wave: z
      .object({ conversationId: z.string().uuid() })
      .optional()
      .describe("The conversation a mutual wave in that room opened between you (SCRUM-1042): Say hi opens it, after a restart too. Only through an event room handle, only when a wave went either way and the match conversation came from that room and is still open; never a conversation from anywhere else, never to anyone who runs or hosts the event; absent otherwise. The same whether or not `identityVisible`."),
    identityVisible: z
      .boolean()
      .describe(
        "Whether the caller may see who this is. A room handle is answered in that room's terms: revealed there, or a friend with `friends_see_me_in_rooms` on. When false, image, photos, bio, occupation and education are absent; `name` is \"Attendee\" by raw id, or their pseudonym in that room by handle; `age` and `location` are null and memberSince and stats absent (D-030)."
      ),
    connection: z
      .object({
        conversationId: z
          .string()
          .uuid()
          .nullable()
          .describe("The caller's open conversation with this person, if any. A closed one reads as null."),
        request: z
          .enum(["sent", "received"])
          .nullable()
          .describe("The message request between you, from the caller's side. `sent`: the caller's own, until it is accepted, so a declined or blocked one still reads `sent` (a no is not told). `received`: the other person's, while it waits for the caller's answer; it comes first if there are both. Null otherwise."),
        youRevealed: z.boolean().describe("Whether you revealed in your open conversation, as `GET /conversations/{id}` sends it. False with none. Additive."),
        theyRevealed: z
          .boolean()
          .describe("Whether they revealed (or the conversation was never pseudonymous), as `GET /conversations/{id}` sends it. False with none. Additive."),
      })
      .optional()
      .describe(
        "Present only when `identityVisible` is true. Absent otherwise — a friend's card in a room, with their `friends_see_me_in_rooms` off, must not say a friend DM exists (SCRUM-371)."
      ),
  })
  .openapi("UserPublicProfile")

export const UserFavoritesResponseSchema = z
  .object({
    events: z.array(z.unknown()),
    timeFilter: z.string(),
    pagination: PagedPaginationSchema,
  })
  .openapi("UserFavoritesResponse")

// Message request schemas
export const MessageRequestCreateSchema = z
  .object({
    recipientId: UserRefParamSchema,
    message: z.string().max(500).optional(),
  })
  .openapi("MessageRequestCreate")

export const MessageRequestRespondSchema = z
  .object({
    action: z.enum(["accept", "decline", "block"]),
  })
  .openapi("MessageRequestRespond")

export const MessageRequestSchema = z
  .object({
    id: z.string().uuid(),
    senderId: z.string().optional(),
    recipientId: z
      .string()
      .optional()
      .describe("On a create: the `recipientId` as sent — a room handle stays a handle (SCRUM-371)."),
    sender: z.object({ id: z.string(), name: z.string(), avatar: z.string().nullable() }).optional(),
    /** The id only — the recipient's name and photo are the accept's to give, not the ask's (SCRUM-182). */
    recipient: z.object({ id: z.string() }).optional(),
    message: z.string().nullable(),
    status: z.string(),
    createdAt: z.string().datetime(),
    metIn: z
      .union([
        z.object({ kind: z.enum(["event", "venue_day"]), name: z.string() }),
        z
          .object({
            kind: z.literal("board_post"),
            name: z.string(),
            subKind: z.enum(["ride", "spots", "ticket", "buddy"]).nullable(),
            yours: z.boolean().describe("The reader wrote the post: \"Your ride\"."),
          })
          .describe("Sent from a Lobby room's handle while it seated both (Flow 5 C5): \"Met in the Lobby · Your ride\". `name` is the night's."),
      ])
      .nullable()
      .optional()
      .describe(
        "On the list only: where the two met, for \"Met in the room at …\" — the room of the handle the request was sent by, when the two shared it. `name` is the event's title, or a venue day's venue. Never an id, a handle or a pseudonym. Null for a raw id, an older request, or a room that is gone or hidden."
      ),
  })
  .openapi("MessageRequest")

export const MessageRequestListResponseSchema = z
  .object({
    requests: z.array(MessageRequestSchema),
    totalCount: z.number(),
  })
  .openapi("MessageRequestListResponse")

export const MessageRequestRespondResponseSchema = z
  .object({
    success: z.literal(true),
    status: z.string(),
    conversationId: z.string().uuid().optional(),
    sender: z.object({ id: z.string(), name: z.string(), avatar: z.string().nullable() }),
  })
  .openapi("MessageRequestRespondResponse")

// Upload schemas
export const PresignedUrlRequestSchema = z
  .object({
    filename: z.string().max(255),
    contentType: z.string().openapi({
      description: "`profile` and `chat` take image/jpeg, image/png or image/webp only, up to 10 MB (SCRUM-626).",
    }),
    folder: z.enum(["profile", "chat"]).default("profile").openapi({
      description: "Event media is uploaded from the dashboard (`POST /api/uploads/presigned-url`), never from the app.",
    }),
    size: z.number().int().min(1).openapi({
      description: "Required, whatever the app version (SCRUM-1242). Byte length of the file you will PUT. Signed into the URL as `content-length` (PUT exactly this many bytes); missing or above the folder's ceiling is 400.",
    }),
  })
  .openapi("PresignedUrlRequest")

export const PresignedUrlResponseSchema = z
  .object({
    uploadUrl: z.string().url().openapi({
      description:
        "PUT the file here with exactly the requested Content-Type; any other is refused (403). Attaching the upload stores a copy under a new URL (SCRUM-425).",
    }),
    publicUrl: z.string().url(),
    key: z.string(),
    maxSize: z.number(),
    expiresIn: z.number(),
  })
  .openapi("PresignedUrlResponse")

export const DeleteUploadRequestSchema = z
  .object({
    url: z.string().url(),
  })
  .openapi("DeleteUploadRequest")

// Notification schemas
export const NotificationTokenRequestSchema = z
  .object({
    token: z.string(),
    platform: z.enum(["ios", "android"]),
    channelSet: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Which Android channels this install created. Omit it (every build before Flow 9) and the push keeps the channel and payload it always had; 2 also has `matches`, `crew` and `after-the-night` and knows the `event_changed` and `report_actioned` kinds."
      ),
  })
  .openapi("NotificationTokenRequest")

// Category schema
export const CategorySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    slug: z.string(),
    description: z.string().nullable(),
    icon: z.string().nullable(),
    parent_id: z.string().uuid().nullable(),
    children: z.array(z.unknown()).optional(),
    _count: z.object({
      events: z.number(),
      user_interests: z.number(),
    }).optional(),
  })
  .openapi("Category")

// Active checkins
export const ActiveCheckinSchema = z
  .object({
    id: z.string().uuid(),
    eventId: z.string().uuid(),
    checkInTime: z.string().datetime(),
    kind: z
      .enum(["event", "venue_day"])
      .describe("`venue_day`: a Go Live at a venue. Label it by `event.venueName`; its title is bookkeeping."),
    expiresAt: z
      .string()
      .datetime()
      .nullable()
      .describe("When a Go Live ends; null at an event. A Go Live past its end is never listed, swept or not."),
    stay: z.boolean().describe("A Go Live on \"stay\": in-fence pings carry `expiresAt` on."),
    venueId: z
      .string()
      .uuid()
      .nullable()
      .describe("The venue a Go Live is at (`venue_day` only; null at an event): extend or go again there."),
    /**
     * Whether **you** are named in this room. Never anyone else's state — this
     * endpoint is scoped to the caller. Drives the status chip.
     */
    revealed: z.boolean(),
    event: z.object({
      id: z.string().uuid(),
      title: z.string(),
      slug: z.string(),
      coverImageUrl: z.string().nullable(),
      startTime: z.string().datetime(),
      endTime: z.string().datetime(),
      venueName: z.string().nullable(),
      address: z.string().nullable(),
      city: z.string().nullable(),
      status: z.string(),
    }),
  })
  .openapi("ActiveCheckin")

// Register all
const schemas = {
  UpdateProfileRequest: UpdateProfileRequestSchema,
  InterestCategoryIds: InterestCategoryIdsSchema,
  ProfileResponse: ProfileResponseSchema,
  InterestsResponse: InterestsResponseSchema,
  UserPublicProfile: UserPublicProfileSchema,
  UserFavoritesResponse: UserFavoritesResponseSchema,
  MessageRequestCreate: MessageRequestCreateSchema,
  MessageRequestRespond: MessageRequestRespondSchema,
  MessageRequest: MessageRequestSchema,
  MessageRequestListResponse: MessageRequestListResponseSchema,
  MessageRequestRespondResponse: MessageRequestRespondResponseSchema,
  PresignedUrlRequest: PresignedUrlRequestSchema,
  PresignedUrlResponse: PresignedUrlResponseSchema,
  DeleteUploadRequest: DeleteUploadRequestSchema,
  NotificationTokenRequest: NotificationTokenRequestSchema,
  Category: CategorySchema,
  ActiveCheckin: ActiveCheckinSchema,
}

for (const [name, schema] of Object.entries(schemas)) {
  registry.register(name, schema)
}
