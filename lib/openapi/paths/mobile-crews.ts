import { z } from "zod"
import { CREW } from "@/lib/constants"
import { registry } from "@/lib/openapi/registry"
import { ShareHeaders } from "@/lib/openapi/paths/system"
import { BadgeSchema, ErrorResponseSchema, ListPaginationSchema, ListQuerySchema, OverlapSchema, standardErrors, UserRefParamSchema, wrap, ROOM_BAN_GATE, bearerAuth } from "@/lib/openapi/schemas/common"

/*
 * Crews (plan v2 §6; lib/crews). Friends who go out together: made from the
 * friend graph, 2–25 people, a crew chat (a room of kind `crew`), "We're here",
 * and crew cards at an event. Inside a crew people are named (first name and
 * photo); outside it a crew is an emblem, a name and counts — never a person.
 */

const tags = ["Mobile Crews"]
const json = (schema: z.ZodTypeAny) => ({ content: { "application/json": { schema } } })

const CREW_404 =
  "A crew you are not in — or that does not exist, or has dissolved — is the same 404, so nothing here says which crews exist. "
const ADULTS =
  "403 \"Crews are for people 18 and over who have finished setting up.\" for an account under 18, with no age, or not finished onboarding. "
const TEXT_CHECKS =
  "The name (2–32 characters, not unique) and bio (≤140) are folded first — compatibility forms (fullwidth, ligatures), any script's " +
  "digits to 0–9, look-alike Cyrillic and Greek letters to Latin — and stored folded; a name with an invisible character in it " +
  "(zero-width, bidi override; an emoji's own joiner aside) is 400, a bio has them stripped. Then the moderation pipeline and a strict contact-detail " +
  "check — phone numbers, handles, emails and web addresses, written out or spelled (\"nine eight…\", \"at gmail dot com\"). " +
  "A refusal is 400 with a sentence saying which, and nothing is written. " +
  "Name, bio and every tag go to OpenAI in one request (bounded at 2.5 s); if it times out or errors, nothing is written and the answer is " +
  "503 `MODERATION_UNAVAILABLE` (\"Couldn’t check that just now. Try again in a moment.\", `field` only when one text field was written): send it again. "

/** The 503 a crew write gets when OpenAI could not look at its text (SCRUM-1052): nothing written, try again. */
const CREW_TEXT_UNCHECKED = {
  description: "MODERATION_UNAVAILABLE: OpenAI could not check the name, bio or tags in time; nothing was written",
  ...json(ErrorResponseSchema),
}

const Intent = z.enum(["networking", "friendship", "just_here"])
const Tag = z
  .object({
    slug: z.string().describe("An old curated slug as stored (`quiz-team`), or a crew's own tag case-folded (`sundayrunclub`): the dedupe key"),
    label: z.string().describe("What to show after the #: the old slug's label (`Quiz team`), or the tag as the crew typed it (`SundayRunClub`)"),
  })
  .openapi("CrewTag")

const CrewMemberSchema = z
  .object({
    userId: z.string().describe("Yours is your own id; anyone else's is their handle in the crew's room"),
    isFriend: z.boolean().describe("One of your friends — an invite picker leaves them out. Never true for you"),
    name: z.string().describe("First name only"),
    photo: z.string().nullable(),
    role: z.enum(["owner", "member"]),
    joinedAt: z.string(),
  })
  .openapi("CrewMember")

const CrewSchema = z
  .object({
    crewId: z.string().uuid(),
    name: z.string(),
    bio: z.string().nullable(),
    intent: z.array(Intent),
    tags: z.array(Tag),
    emblemSeed: z.string().describe("Seeds the generated emblem"),
    openToSolo: z.boolean().describe("\"Room for one more tonight\""),
    createdAt: z.string(),
    hidden: z.boolean().describe("A moderator hid it: off every surface outside the crew, and it takes nobody new"),
    chatGroupId: z.string().uuid().nullable().describe("The crew chat: `/chat/groups/{chatGroupId}/…`"),
    size: z.number().int().describe("Its active members you are shown: one kept apart from you is neither listed nor counted"),
    badges: z.array(BadgeSchema).describe("\"Out together often\" once the crew has been out together on enough nights; empty before. Additive."),
    seatsLeft: z.number().int().describe("How many more people the crew can take, open invites counted: the number the invite door enforces. 0 when full. Additive."),
    apart: z.boolean().describe("Somebody in the crew is left out of `members` because YOU blocked them. Never set by them blocking you or by a closed conversation: that would say a crewmate is hiding from you"),
    you: z.object({ role: z.enum(["owner", "member"]), keepMeAnonymous: z.boolean() }).nullable(),
    members: z.array(CrewMemberSchema),
    plans: z
      .array(z.object({ eventId: z.string().uuid(), title: z.string(), occurrenceId: z.string().uuid(), startsAt: z.string() }))
      .optional()
      .describe("\"Going together\" (crews S4): the crew's planned nights not yet over, soonest first, at most 10, leaving out any event YOU cannot open (private, age line, closed city). On `GET /crews/{crewId}` (and PATCH), not the list."),
  })
  .openapi("Crew")

const CrewInviteSchema = z
  .object({
    crewId: z.string().uuid(),
    name: z.string(),
    bio: z.string().nullable(),
    emblemSeed: z.string(),
    tags: z.array(Tag),
    size: z.number().int().describe("Its active members"),
    invitedBy: z.string().describe("The friend who invited you, by first name"),
    invitedByPhoto: z.string().nullable().describe("Their first photo, shown to exactly who is shown their name (the invite is listed only while they are still your friend and in the crew); null without one"),
    invitedAt: z.string(),
    expiresAt: z.string().describe("When the invite lapses (14 days after it was sent): the invite card's \"Open for N more days\""),
  })
  .openapi("CrewInvite")

const CrewCardSchema = z
  .object({
    crewId: z.string().uuid(),
    name: z.string(),
    bio: z.string().nullable(),
    emblemSeed: z.string(),
    size: z.number().int().describe("\"Crew of N\": its active members"),
    presentCount: z.number().int().describe("\"Here now · N of size\" — always ≥ 2"),
    tags: z.array(Tag),
    intent: z.array(Intent),
    youLiked: z.boolean().describe("Whether your side liked or waved at this crew tonight. Never whether they liked you"),
    youWaved: z.boolean().describe("Whether your side waved at this crew tonight (\"✓ Waved\"). A like from an installed build is `youLiked` only"),
    wavedAtYou: z
      .boolean()
      .describe(
        "Whether this crew waved at your side tonight (crews 5-A). A wave may be shown to the crew it is for; a like never is. Cards that waved at you and you have not answered come first (\"Wave back\")"
      ),
    overlaps: z
      .array(OverlapSchema)
      .describe(
        "Matching v2: up to two lines of what this crew HOLDS (two members and a third of the crew) in common with your crew here, or with you alone — \"Both crews are into Techno\", \"Two RCB crews\", \"This crew picks chai over filter coffee, like you\". Never a member, never a count. Languages and home states only between crews of four or more here in a room of eight or more, one line at most."
      ),
    badges: z.array(BadgeSchema).describe("\"Out together often\" (a tier, never a count; `kind` is `nights_together`): from 2 occurrences two or more members checked in at"),
  })
  .describe(
    "Counts only: never a person's name, photo or pseudonym. Ranked from your side: crew-held interests and shared intent, damped when one crew is more than twice the other's size here; then most here, then id."
  )
  .openapi("CrewCard")

const CrewFields = {
  name: z.string().min(2).max(32),
  bio: z.string().max(140).nullable().optional(),
  intent: z.array(z.enum(["dating", ...Intent.options])).optional().describe("`dating` is accepted and not stored; the others are saved"),
  tags: z
    .array(z.string())
    .max(CREW.MAX_TAGS)
    .optional()
    .describe(
      `The crew's own hashtags, up to ${CREW.MAX_TAGS}. Each is folded, trimmed, its leading # stripped and its spaces closed up, then must be ` +
        `1–${CREW.TAG_MAX} characters (an emoji is one) of letters or digits in any script, _ or emoji — no links, @ or contact details (400). ` +
        "Deduped case-folded, the first spelling kept. Moderated each on its own and all together (the crew-name keyword list, the contact-detail " +
        "check, OpenAI): a refusal is 400 with `field: \"tags\"`, `tag` when one tag is to blame, and `reasonCode: TEXT_NOT_ALLOWED` when the text itself was objectionable. " +
        "The ten old slugs (quiz-team, run-club, …) are still taken as they are."
    ),
  openToSolo: z.boolean().optional(),
}
const Consent = z
  .literal(true)
  .describe("Required. The app shows: \"Anyone in this crew can reveal the crew — your name and photos — to people you match with.\"")
const crewParams = z.object({ crewId: z.string().uuid() })

registry.registerPath({
  method: "get",
  path: "/api/mobile/crews",
  tags,
  summary: "My crews, and invites waiting for me",
  description:
    "`invites` are the newest 200 open invites an accept would take, a page at a time: `?limit=` (default 50, 1-100) and `?cursor=` " +
    "(`invitesPagination.nextCursor`), newest first with the invite id breaking ties; neither is an installed build, answered with up to 200. " +
    "`invitesPagination.totalCount` is the invites in that cap. `crews` is not paged.",
  security: bearerAuth,
  request: { query: ListQuerySchema },
  responses: {
    200: {
      description: "Crews",
      ...json(
        wrap(
          z.object({
            crews: z.array(CrewSchema),
            tagIdeas: z.array(z.string()).describe("Hashtag ideas for \"Add your own\", without the #: tapped, each is sent as a tag like a typed one"),
            invites: z.array(CrewInviteSchema),
            invitesPagination: ListPaginationSchema,
          })
        )
      ),
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews",
  tags,
  summary: "Make a crew",
  description:
    ADULTS +
    TEXT_CHECKS +
    "You are its owner. `inviteUserIds` must all be your friends (a non-friend is the same 404 whoever they are, and nothing is written); " +
    "each gets a push that names nobody (one per inviter and invitee a day). `invited` is how many you asked for — a friend kept apart from you " +
    "(a block or a closed conversation) is left out without a word. The crew chat is made with the crew. " +
    "Caps: 409 when you already own 3 standing crews or are in 10; 429 after 3 new crews in 24 hours.",
  security: bearerAuth,
  request: {
    body: json(
      z.object({
        ...CrewFields,
        inviteUserIds: z.array(z.string()).max(CREW.MAX_MEMBERS - 1).optional(),
        revealConsent: Consent,
        keepMeAnonymous: z.boolean().optional().describe("\"Keep me anonymous even when my crew reveals\""),
        emblemSeed: z
          .string()
          .regex(/^[0-9a-f]{16}$/)
          .optional()
          .describe("The emblem's look as Shuffle left it: 16 lowercase hex characters, or 400. Omitted, the server draws one. Fixed once made: no edit changes it"),
      })
    ),
  },
  responses: {
    201: {
      description: "Made",
      ...json(wrap(z.object({ crewId: z.string().uuid(), chatGroupId: z.string().uuid(), invited: z.number().int() }))),
    },
    ...standardErrors,
    503: CREW_TEXT_UNCHECKED,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/crews/{crewId}",
  tags,
  summary: "One of my crews",
  description: CREW_404,
  security: bearerAuth,
  request: { params: crewParams },
  responses: { 200: { description: "Crew", ...json(wrap(CrewSchema)) }, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/report",
  tags,
  summary: "Report a crew's card",
  description:
    "Its name or bio. Reaches the admin queue with the name and bio as they read now; a moderator can hide the crew (no card, likes or " +
    "Mixes; its members keep it) or dissolve it. Nobody in the crew is told. A second report from you while the first waits is the same " +
    "report (201 either way). 404 for a crew that is not there. Capped per minute and per day.",
  security: bearerAuth,
  request: {
    params: crewParams,
    body: json(
      z.object({
        reason: z.enum(["spam", "offensive", "contact_details", "impersonation", "other"]),
        description: z.string().max(500).optional(),
      })
    ),
  },
  responses: { 201: { description: "Reported", ...json(wrap(z.object({ reported: z.literal(true) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "patch",
  path: "/api/mobile/crews/{crewId}",
  tags,
  summary: "Edit a crew (its owner)",
  description: CREW_404 + TEXT_CHECKS,
  security: bearerAuth,
  request: { params: crewParams, body: json(z.object({ ...CrewFields, name: CrewFields.name.optional() })) },
  responses: { 200: { description: "Crew", ...json(wrap(CrewSchema)) }, ...standardErrors, 503: CREW_TEXT_UNCHECKED },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/crews/{crewId}",
  tags,
  summary: "End the crew for everyone (its owner)",
  description:
    CREW_404 +
    "The owner ends the crew (crews 5A), whatever its size, exactly as a moderator's dissolve: the crew is dissolved for good, every " +
    "member and invite row goes (an open invite is void), its chat gets one last line (\"{crew} has ended\", metadata `{ kind: \"crew_ended\" }`) " +
    "and is archived with every socket taken out, and its open Mixes close. Friendships stay. No push. A member, a stranger, or a second " +
    "call: the same 404.",
  security: bearerAuth,
  request: { params: crewParams },
  responses: { 200: { description: "Ended", ...json(wrap(z.object({ ended: z.literal(true) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/plans",
  tags,
  summary: "\"Going together\": the crew marks a night",
  description:
    CREW_404 +
    "Any active member marks the event's next night not yet over (`{ eventId }`). Once per crew per night: one crew-chat line (type `system`, " +
    "metadata `{ kind: \"crew_plan\", eventId, occurrenceId }`) and one push (kind `crew_here` with `data.kind: \"crew_plan\"`, never titled as an arrival on the bell; \"{first name} wants to go together. Open the crew " +
    "to see the night.\" — never the place) to every other member who has not muted the crew chat or blocked the planner. A second mark: " +
    "`repeated: true`, nobody told. 404 for an event you may not take part in (the RSVP door: private and not let in, under its age " +
    "line, a closed city), a draft or a venue day; 403 crews off; 400 no night left; 429 after " +
    "3 nights told by the crew in 24 hours (counted on the crew-chat lines: taking a plan back refunds nothing, and a night planned " +
    "again is stored without a second line or push).",
  security: bearerAuth,
  request: { params: crewParams, body: json(z.object({ eventId: z.string().uuid() })) },
  responses: {
    200: { description: "Planned", ...json(wrap(z.object({ planned: z.literal(true), repeated: z.boolean(), occurrenceId: z.string().uuid() }))) },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/crews/{crewId}/plans",
  tags,
  summary: "Take a crew's plan back",
  description: CREW_404 + "The member who marked it, or the owner; anybody else's call changes nothing. Nobody is told. `{ eventId }`.",
  security: bearerAuth,
  request: { params: crewParams, body: json(z.object({ eventId: z.string().uuid() })) },
  responses: { 200: { description: "Not planned", ...json(wrap(z.object({ planned: z.literal(false) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/invites",
  tags,
  summary: "Invite friends into a crew",
  description:
    CREW_404 +
    "Any member, their own friends only (the same 404 for anyone else, and nothing is written). Each friend is then invited, or skipped " +
    "without a word: already in, or invited and the invite still open; declined in the last 30 days; removed by the owner (only an owner's " +
    "invite brings them back); kept apart from anybody in the crew (a block, a closed conversation, or otherwise). `invited` is how many you asked for " +
    "either way, so it says nothing about anybody. An invite lapses after 14 days and can be sent again. One push per inviter and invitee a day. " +
    `409 when members plus open invites would pass ${CREW.MAX_MEMBERS}.`,
  security: bearerAuth,
  request: { params: crewParams, body: json(z.object({ userIds: z.array(z.string()).min(1).max(CREW.MAX_MEMBERS - 1) })) },
  responses: { 200: { description: "Invited", ...json(wrap(z.object({ invited: z.number().int() }))) }, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/join",
  tags,
  summary: "Accept my invite",
  description:
    ADULTS +
    "404 without an open invite — and the same 404 when whoever invited you has left the crew or is no longer your friend, or you are kept " +
    "apart (a block or a closed conversation, either way, or otherwise) from anybody in it. " +
    `409 when the crew already has ${CREW.MAX_MEMBERS} — counted under a lock, so ` +
    "two accepts at once cannot both take the last seat — or when you are already in 10 crews. " +
    "Joining is the reveal consent; `keepMeAnonymous` is the personal override.",
  security: bearerAuth,
  request: { params: crewParams, body: json(z.object({ revealConsent: Consent, keepMeAnonymous: z.boolean().optional() })) },
  responses: { 200: { description: "Joined", ...json(wrap(z.object({ chatGroupId: z.string().uuid() }))) }, ...standardErrors },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/crews/{crewId}/join",
  tags,
  summary: "Decline my invite",
  description: "Nobody is told. The invite stops showing, and for 30 days inviting you again neither re-invites nor re-notifies you.",
  security: bearerAuth,
  request: { params: crewParams },
  responses: { 200: { description: "Declined", ...json(wrap(z.object({ declined: z.literal(true) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "patch",
  path: "/api/mobile/crews/{crewId}/members/{userId}",
  tags,
  summary: "My settings in a crew",
  description:
    "`userId` is your own id. \"Keep me anonymous even when my crew reveals\" — from now on: a crew reveal already made is not undone (D-10).",
  security: bearerAuth,
  request: {
    params: z.object({ crewId: z.string().uuid(), userId: UserRefParamSchema }),
    body: json(z.object({ keepMeAnonymous: z.boolean() })),
  },
  responses: { 200: { description: "Saved", ...json(wrap(z.object({ keepMeAnonymous: z.boolean() }))) }, ...standardErrors },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/crews/{crewId}/members/{userId}",
  tags,
  summary: "Leave a crew, or remove a member (its owner)",
  description:
    CREW_404 +
    "Your own id leaves. The owner removes somebody by their handle in the crew's room (from `GET /crews/{crewId}`); a raw id or " +
    "another room's handle names nobody. A removal sticks: only an owner's invite brings them back. An owner who leaves hands the crew " +
    "to the active member who has been in it longest. A crew left with fewer than two active members (suspended and erased people do " +
    "not count) dissolves (`dissolved: true`): its chat archives and closes.",
  security: bearerAuth,
  request: { params: z.object({ crewId: z.string().uuid(), userId: UserRefParamSchema }) },
  responses: { 200: { description: "Out", ...json(wrap(z.object({ dissolved: z.boolean() }))) }, ...standardErrors },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/here",
  tags,
  summary: "\"We're here\"",
  description:
    CREW_404 +
    "You must be checked in at the event now (403 otherwise); nobody else is checked in by this — each member checks in by their own GPS. " +
    "Writes a line in the crew chat (type `system`, metadata `{ kind: \"crew_here\", eventId, occurrenceId }`) and pushes every other " +
    "member who has not muted the crew chat or blocked you — once per person per crew per occurrence (`repeated: true` after that; the " +
    "line itself is the record, so it holds across restarts). Somebody who turned notifications off gets the bell line, not a push. " +
    "The push (`data`: `crewId`, `chatGroupId`, `occurrenceId`, `count` — how many it names) names who is in with the crew by first name (\"Priya and Arjun are in. Hold to Blend’n when you get there.\"; a member " +
    "already in gets the names only), never who is not, never a place, and never anybody kept apart from that recipient. " +
    "`POST /events/{eventId}/checkin` with `withCrewId` runs this same write. 403 when the host turned crews off.",
  security: bearerAuth,
  request: { params: crewParams, body: json(z.object({ eventId: z.string().uuid() })) },
  responses: {
    200: { description: "Told", ...json(wrap(z.object({ notified: z.number().int(), repeated: z.boolean() }))) },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/events/{eventId}/crews",
  tags,
  summary: "Crews here now",
  description: ROOM_BAN_GATE +
    "For somebody checked in here now (403 `NOT_CHECKED_IN` otherwise). A crew is here when two or more of its active members are checked in " +
    "at this occurrence — derived, never stored. Never your own crews (those are `myCrews`), never a hidden crew, never a crew with any member " +
    "kept apart (a block or a closed conversation, either way) from you or any member of your crews here, never one with somebody you reported in it. Without a crew of your own here " +
    "you see crews only after opting in (\"Open to joining a crew tonight\", for the night you said it), and only crews with room for one more " +
    "and no bigger than 6. Cards carry counts, never people. Most here first, a page at a time. `crewsEnabled: false` when the host turned crews off.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid() }),
    query: z.object({
      limit: z.number().int().min(1).max(50).optional().describe("Default 30"),
      offset: z.number().int().min(0).optional(),
    }),
  },
  responses: {
    200: {
      description: "Crews",
      ...json(
        wrap(
          z.object({
            crewsEnabled: z.boolean(),
            crews: z.array(CrewCardSchema),
            myCrews: z.array(
              z.object({
                crewId: z.string().uuid(),
                name: z.string(),
                presentCount: z.number().int().describe("Every member checked in now (installed builds' count)"),
                here: z
                  .array(
                    z.object({
                      userId: z.string().describe("Their handle in the crew's room; yours is your own id"),
                      name: z.string().describe("First name"),
                      photo: z.string().nullable().describe("The crew room's photo for them: null for a member who keeps themselves anonymous"),
                      you: z.boolean(),
                    })
                  )
                  .describe(
                    "The strip (crews S2): members checked in now who told the crew (\"With {crew}\" or \"We're here\"), first in first. " +
                      "Not somebody who came in on their own, not anybody kept apart from you. Members only: never on a card."
                  ),
              })
            ),
            total: z.number().int().describe("Every crew you may see here now, across pages"),
            hasMore: z.boolean(),
          })
        )
      ),
    },
    ...standardErrors,
  },
})

const BlendRef = z.object({ blendId: z.string().uuid(), chatGroupId: z.string().uuid() })

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/crews/{crewId}/like",
  tags,
  summary: "Like a crew here now",
  description:
    "You must be checked in here now (403). With `asCrewId` (one of your crews here — two of you checked in, 403 otherwise) it is crew → crew, " +
    "on your crew's behalf: no vote, and your crew chat says \"liked <crew> for the crew\". Without it, it is you → crew: you must have opted in " +
    "to crews tonight (403), and the crew must have room for one more and be 6 or fewer active members. " +
    "403 when the host turned crews off. A crew not here (or hidden), anybody on one side kept apart from anybody on the other (a block or a " +
    "closed conversation — asked again inside the transaction that would write the like, so nothing is stored), two crews sharing a member, " +
    "or a guardrail about the other side is the same 404. If they liked you back, `blend` is the one Mix room it made — two likes at the " +
    "same instant still make one; a Mix between you that has closed answers `blend: null`, and a like may stay without a Mix for good, one liked back included, answered like any other. Liking twice is liking once. Nothing anywhere " +
    "says who liked first. The Mix's room is the people checked in on either side at that moment (and the person): somebody who arrives " +
    "later is not in it. 30 crew likes a day per person, this door and a like of a person with `asCrewId` together: 429 " +
    "`RATE_LIMITED` with `retryAfter`, before anything is looked at.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid(), crewId: z.string().uuid() }),
    body: json(z.object({ asCrewId: z.string().uuid().optional() })),
  },
  responses: {
    200: { description: "Liked", ...json(wrap(z.object({ liked: z.literal(true), blend: BlendRef.nullable() }))) },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/events/{eventId}/crews/{crewId}/wave",
  tags,
  summary: "Wave for {crew}: wave at a crew here now",
  description:
    "The like above, shown to the crew it is for (crews 5-A): the same body, guardrails, refusals, Mix and limits — likes and waves share " +
    "the 30 a day. Their crew chat gets a system line, \"Nebula waved at your crew\" (`metadata: { kind: \"crew_waved\", eventId, occurrenceId, fromCrewId }`), " +
    "or for a person's wave \"<their pseudonym here> waved at the crew\" (`fromUserId`: their handle in this room, which Wave back sends " +
    "to `POST /events/:id/matches/likes` with `asCrewId`). Their card has `wavedAtYou`, pinned first. Your own crew chat says \"waved at " +
    "<crew> for the crew\" (`kind: crew_wave`). No push for a single wave. A wave or a like back opens the one Mix, and a wave that makes " +
    "it pushes \"<A> and <B> both waved. Say hi in the Mix.\" instead of the line. Waving twice is waving once; a wave over your side's " +
    "own earlier like tells them once. A wave might not be shown to the crew it is for: to yours it is a wave like any other. A crew you hid is the same 404 as one not here. In the crew chat's history the line carries " +
    "`answered` (this crew has waved or liked back at a crew, or has a Mix with the one person who waved), and a line from a crew the reader hid is left out of their history, chat list and socket.",
  security: bearerAuth,
  request: {
    params: z.object({ eventId: z.string().uuid(), crewId: z.string().uuid() }),
    body: json(z.object({ asCrewId: z.string().uuid().optional() })),
  },
  responses: {
    200: {
      description: "Waved",
      ...json(wrap(z.object({ liked: z.literal(true), waved: z.literal(true), blend: BlendRef.nullable() }))),
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/hide",
  tags,
  summary: "Block a crew: hide it from you for good",
  description:
    "Owner 2026-11-13: a crew's Block hides that crew from you, never a block of its members. Only you: the crew is not told, your " +
    "crewmates still see it, and a Mix it makes with your crew opens for you as for everyone. Its card is gone from every room for you, " +
    "and your like or wave at it is the 404 of a crew not here. Hiding twice is hiding once. 404 for a crew that is not there, has " +
    "ended, or is yours. \"Hide this crew tonight\" is the app's alone.",
  security: bearerAuth,
  request: { params: z.object({ crewId: z.string().uuid() }) },
  responses: { 200: { description: "Hidden", ...json(wrap(z.object({ hidden: z.literal(true) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/crews/{crewId}/hide",
  tags,
  summary: "Show a hidden crew again",
  description: "From Settings → Blocked. `{ hidden: false }` whether or not it was hidden.",
  security: bearerAuth,
  request: { params: z.object({ crewId: z.string().uuid() }) },
  responses: { 200: { description: "Shown", ...json(wrap(z.object({ hidden: z.literal(false) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/crews/hidden",
  tags,
  summary: "The crews you hid (Settings → Blocked)",
  description: "Newest first, `page`/`limit` paged. A crew that has ended is not listed.",
  security: bearerAuth,
  request: { query: z.object({ page: z.coerce.number().int().optional(), limit: z.coerce.number().int().optional() }) },
  responses: {
    200: {
      description: "Hidden crews",
      ...json(
        wrap(
          z.object({
            crews: z.array(z.object({ crewId: z.string().uuid(), name: z.string(), emblemSeed: z.string(), hiddenAt: z.string().datetime() })),
            pagination: z.object({ page: z.number().int(), limit: z.number().int(), totalCount: z.number().int(), totalPages: z.number().int(), hasMore: z.boolean() }),
          })
        )
      ),
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/blends/{blendId}/reveal",
  tags,
  summary: "Reveal my crew in this Mix",
  description:
    "One tap, in an open Mix I am in: each member of my crew who is checked in now and in this Mix's room, except anybody who has " +
    "switched on \"keep me anonymous\" (read again as it is written) — consent was taken when they joined. The matched person in a crew ↔ " +
    "person Mix reveals only themselves. Shown to this Mix's people, by first name and one photo, and to nobody else: not the event's " +
    "room or its deck, not a DM, not another Mix. Never un-revealed by anything later (D-10). 404 for a Mix that is not open or not mine. " +
    "No count comes back: who of your crew revealed and who kept private is never told to your own crew.",
  security: bearerAuth,
  request: { params: z.object({ blendId: z.string().uuid() }) },
  responses: {
    200: {
      description: "Revealed",
      ...json(wrap(z.object({ revealed: z.literal(true) }))),
    },
    ...standardErrors,
  },
})

const BlendPersonSchema = z
  .object({
    userId: z.string().describe("Yours is your own id; anyone else's is their handle in the Mix's room"),
    pseudonym: z.string().describe("Tonight's pseudonym"),
    name: z.string().nullable().describe("First name, only when revealed in this Mix, or recognised in the event's room"),
    photo: z.string().nullable(),
  })
  .openapi("BlendPerson")

registry.registerPath({
  method: "get",
  path: "/api/mobile/blends",
  tags,
  summary: "My open Mixes",
  description:
    "Each Mix I am let into now: its room (`chatGroupId`, a room of kind `blend`), when it closes (the occurrence's end + 12 h, or earlier " +
    "when a side's crew dissolves or is hidden), and its two sides — the people who were here when it matched, by tonight's pseudonym, " +
    "named only when revealed in this Mix (or recognised in the event's room), with \"N revealed · M keep it private\" for THEIR crew. " +
    "My own side is a count and me (`mine: true`, `people` = me alone, `revealed`/`keptPrivate` null): which crewmate revealed and " +
    "which kept private is never told to the crew. A reveal may stay unshown to somebody in the Mix: to them that person reads as one who keeps it private. Never " +
    "somebody kept apart from me (a block or a closed conversation), nor anybody who turned \"show online\" off. A block across the " +
    "sides takes that pair out of the Mix; it goes on for everyone else. Anyone may leave it on their own " +
    "(`POST /chat/groups/{chatGroupId}/leave`).",
  security: bearerAuth,
  responses: {
    200: {
      description: "Mixes",
      ...json(
        wrap(
          z.object({
            blends: z.array(
              z.object({
                blendId: z.string().uuid(),
                chatGroupId: z.string().uuid(),
                eventId: z.string().uuid(),
                closesAt: z.string(),
                sides: z.array(
                  z.object({
                    kind: z.enum(["crew", "person"]),
                    crewId: z.string().uuid().nullable(),
                    name: z.string().nullable(),
                    emblemSeed: z.string().nullable(),
                    mine: z.boolean().describe("My own side"),
                    count: z.number().int().describe("How many on this side are shown to me (me included, on mine)"),
                    revealed: z.number().int().nullable().describe("Their side only; null on mine"),
                    keptPrivate: z.number().int().nullable().describe("Their side only; null on mine"),
                    revealedCount: z.number().int().nullable().describe("Same number as `revealed`, under the name the reveal toast reads. Their side only; null on mine"),
                    privateCount: z.number().int().nullable().describe("Same number as `keptPrivate`. Their side only; null on mine"),
                    crewRevealed: z.boolean().nullable().describe("Mine only (null on theirs): whether anybody on my side has tapped reveal in this Mix. Stored per side at the tap, whoever consented: never which member"),
                    people: z.array(BlendPersonSchema).describe("Their side: each person. Mine: me alone"),
                  })
                ),
              })
            ),
          })
        )
      ),
    },
    ...standardErrors,
  },
})

// Crew invite links (crews 3-B, S7)
const LinkToken = z.object({ token: z.string().describe("22 characters of base64url, from the link's `/c/<token>`.") })
const LinkPreview = z.object({
  name: z.string(),
  emblemSeed: z.string(),
  size: z.number().int().describe("Its active members."),
  invitedBy: z.object({ name: z.string().describe("The sharer's first name."), photoUrl: z.string().nullable() }),
})
const LINK_404 =
  "Every way a link cannot be used — malformed, unknown, used, revoked, past its 7 days, its sharer no longer in the crew, the crew ended or hidden, " +
  "or you are kept apart from somebody in it — is the one 404 (`errorCode: NOT_FOUND`, `reasonCode: INVITE_UNAVAILABLE`, " +
  "\"This invite link doesn’t work any more\"), the friend link's word for word."

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/{crewId}/links",
  tags,
  summary: "Make a crew invite link",
  description:
    "Any active member. `{ token, url: https://www.blendn.app/c/<token>, expiresAt }`: single use, 7 days, and good only while you stay in the crew. " +
    "Up to 10 a day per person, every crew (429 past it). An open link holds no seat: the 25 are counted when somebody joins. 404 if you are not in it.",
  security: bearerAuth,
  request: { params: z.object({ crewId: z.string().uuid() }) },
  responses: {
    201: { description: "Made", ...json(wrap(z.object({ token: z.string(), url: z.string().url(), expiresAt: z.string().datetime() }))) },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "delete",
  path: "/api/mobile/crews/{crewId}/links/{token}",
  tags,
  summary: "Revoke a crew invite link",
  description: "Its sharer or the crew's owner, while it is unused. `{ revoked: true }`; 404 otherwise.",
  security: bearerAuth,
  request: { params: z.object({ crewId: z.string().uuid() }).merge(LinkToken) },
  responses: { 200: { description: "Revoked", ...json(wrap(z.object({ revoked: z.literal(true) }))) }, ...standardErrors },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/crews/links/{token}",
  tags,
  summary: "Open a crew invite link (the invite card)",
  description: "The card for a signed-in holder: the preview, the crew's line and tags, when the link lapses, and whether you are in already. " + LINK_404,
  security: bearerAuth,
  request: { params: LinkToken },
  responses: {
    200: {
      description: "The invite card",
      ...json(
        wrap(
          LinkPreview.extend({
            crewId: z.string().uuid(),
            bio: z.string().nullable(),
            tags: z.array(z.object({ slug: z.string(), label: z.string() })),
            expiresAt: z.string().datetime(),
            member: z.boolean(),
          })
        )
      ),
    },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "post",
  path: "/api/mobile/crews/links/{token}",
  tags,
  summary: "Join a crew by its invite link",
  description:
    "`{ revealConsent: true, keepMeAnonymous? }`, as the invite's join. You join and become the sharer's friend in one transaction, and the link is spent. " +
    "Already in: your crew's room back, nothing spent. 409 when the crew is full or you are in 10 crews (nothing spent); 403 under 18 or not set up. " +
    LINK_404,
  security: bearerAuth,
  request: { params: LinkToken, body: json(z.object({ revealConsent: z.literal(true), keepMeAnonymous: z.boolean().optional() })) },
  responses: {
    200: { description: "Joined", ...json(wrap(z.object({ crewId: z.string().uuid(), chatGroupId: z.string().uuid() }))) },
    ...standardErrors,
  },
})

registry.registerPath({
  method: "get",
  path: "/api/mobile/crews/links/{token}/preview",
  tags,
  summary: "A crew invite link, before sign-in",
  description:
    "No account needed (20 a minute per visitor, key `crew-link-preview:<network>`: the landing's forwarded `x-share-client` when it sends the `x-share-proxy` secret, otherwise the caller's own network). The crew's name, emblem and size and the sharer's first name and photo: no members, line or tags. " +
    "A signed-in caller kept apart from anybody in the crew gets the 404 too. " +
    LINK_404,
  request: { params: LinkToken, headers: ShareHeaders },
  responses: { 200: { description: "The preview", ...json(wrap(LinkPreview)) }, ...standardErrors },
})
