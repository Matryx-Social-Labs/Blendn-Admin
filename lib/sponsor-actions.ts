"use server"

import { Refusal } from "./refusal"
import { revalidatePath } from "next/cache"
import { z } from "zod"

import { auditLog } from "@/lib/audit-log"
import { getAuth } from "@/lib/auth"
import { requireAdmin } from "@/lib/current-user"
import { db } from "@/lib/db"
import { httpsUrl } from "@/lib/https-url"
import { actorFor } from "@/lib/org-membership"
import { homeOrgForWrite, STAFF_MAY_NOT_WRITE } from "@/lib/event-ownership"
import { violatedConstraint } from "@/lib/prisma-errors"
import { eventPermissionSelect, eventPermissions } from "@/lib/rbac"
import { refuseMixedScript } from "@/lib/name-script"
import { normaliseSponsorName, SPONSOR_NAME_MAX } from "@/lib/sponsor-name"
import { SPONSORSHIP } from "@/lib/constants"
import { placementPhase, type PlacementPhase } from "@/lib/placement-phase"
import { placementReach, reachKey } from "@/lib/sponsor-reach"
import type { placement_status } from "@prisma/client"

/**
 * Brands, claims, placements and merges.
 *
 * The shape mirrors `lib/venue-claim-actions.ts` on purpose: a sponsor is the
 * same problem as a venue. An organiser names one free-hand, the real company
 * claims it later, an admin decides, and every placement already attached comes
 * with it.
 */

/* -------------------------------------------------------------------------- */
/* Brands                                                                     */
/* -------------------------------------------------------------------------- */

const brandSchema = z.object({
  name: z.string().trim().min(2).max(SPONSOR_NAME_MAX),
  website: httpsUrl(500).optional().or(z.literal("")),
  logo_url: httpsUrl(500).optional().or(z.literal("")),
})

export interface SponsorMatch {
  id: string
  name: string
  website: string | null
  logo_url: string | null
  /** Null means nobody has claimed this brand yet. */
  ownerName: string | null
  placementCount: number
  /** True when the normalised names are identical, not merely similar. */
  exact: boolean
}

/**
 * Brands that look like what the organiser is typing.
 *
 * The picker's whole job. `contains` matches the substring the way the venue
 * picker does (`lib/venue-actions.ts`), and the normalised key catches the
 * spacing and punctuation variants a substring search misses — "RedBull" does
 * not contain "Red Bull".
 *
 * Claimed status and placement count come back with the row because the picker
 * has to show them: picking the wrong "Red Bull" attaches an event to the wrong
 * company's report, and the only way a human can tell them apart is the website
 * and who owns it.
 */
export async function findSponsors(query: string): Promise<SponsorMatch[]> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const q = query.trim()
  if (q.length < 2) return []
  const key = normaliseSponsorName(q)

  const rows = await db.sponsors.findMany({
    where: {
      deleted_at: null,
      merged_into: null,
      status: "active",
      OR: [
        { name: { contains: q, mode: "insensitive" } },
        ...(key.length >= 2 ? [{ name_key: { startsWith: key } }] : []),
      ],
    },
    select: {
      id: true,
      name: true,
      name_key: true,
      website: true,
      logo_url: true,
      org: { select: { display_name: true } },
      _count: { select: { placements: true } },
    },
    take: 10,
    orderBy: { name: "asc" },
  })

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    website: r.website,
    logo_url: r.logo_url,
    ownerName: r.org?.display_name ?? null,
    placementCount: r._count.placements,
    exact: r.name_key === key,
  }))
}

/**
 * Create a brand nobody has claimed.
 *
 * Unclaimed by construction: `org_id` stays null until a claim is approved.
 * That is the whole Path-2 flow — an organiser names a sponsor that has no
 * account, and the company inherits the row later.
 *
 * Refuses an exact normalised duplicate rather than creating a second row,
 * because the picker offered the existing one and the organiser typed past it.
 * Near-matches are NOT refused: "AT&T" and "ATT" collapse to the same key, and
 * blocking on that would make a real second brand uncreatable.
 */
export async function createUnclaimedSponsor(eventId: string, input: unknown) {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  /*
   * Authorised against the EVENT this is being created for, not by role.
   *
   * This checked authentication and nothing else, so any signed-in dashboard
   * user could mint a `sponsors` row — and because the name check below is
   * global, one account could take a brand name and every other organisation
   * would be told to "pick it from the list instead" for a row they do not own.
   *
   * Organisation-shaped rather than role-shaped, per CLAUDE.md: `canEdit` is
   * exactly the grant `attachSponsorToEvent` requires, and creating the brand
   * is a step inside attaching one. A role check would have let an organiser
   * with no claim on this event create brands against it.
   */
  const event = await db.events.findUnique({
    where: { id: eventId, deleted_at: null },
    select: { id: true, ...eventPermissionSelect },
  })
  if (!event) throw new Refusal("Event not found")

  const actor = await actorFor(session.user)
  if (!eventPermissions(actor, event).canEdit) throw new Refusal("Forbidden")

  const parsed = brandSchema.safeParse(input)
  if (!parsed.success) throw new Refusal(parsed.error.issues[0]?.message ?? "Invalid brand")

  const { name, website, logo_url } = parsed.data
  const name_key = normaliseSponsorName(name)
  if (!name_key) throw new Refusal("That name has no letters or digits in it")
  refuseMixedScript(name)

  const clash = await db.sponsors.findFirst({
    where: { name_key, deleted_at: null, merged_into: null },
    select: { id: true, name: true },
  })
  if (clash) {
    throw new Refusal(`“${clash.name}” already exists — pick it from the list instead`)
  }

  const sponsor = await db.sponsors
    .create({
      data: {
        name,
        name_key,
        website: website || null,
        logo_url: logo_url || null,
        created_by: session.user.id,
      },
      select: { id: true, name: true },
    })
    .catch((e: unknown) => refuseIfBrandNameTaken(e, `“${name}” already exists — pick it from the list instead`))

  auditLog({
    userId: session.user.id,
    action: "sponsor.create_unclaimed",
    resource: "sponsors",
    resourceId: sponsor.id,
    details: { name: sponsor.name },
  })

  return sponsor
}

/* -------------------------------------------------------------------------- */
/* Placements                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Attach a brand to an event.
 *
 * An UNCLAIMED brand goes straight to `approved` on the host's own authority.
 * Requiring acceptance from a brand with no account made this path decorative:
 * the placement could never reach `approved`, so it could never carry a
 * message, so naming a sponsor achieved nothing.
 *
 * A CLAIMED brand goes to `proposed` and waits. Somebody is there to answer,
 * and attaching their name to an event without asking is not ours to do.
 */
export async function attachSponsorToEvent(eventId: string, sponsorId: string) {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const event = await db.events.findUnique({
    where: { id: eventId, deleted_at: null },
    select: { id: true, ...eventPermissionSelect },
  })
  if (!event) throw new Refusal("Event not found")

  const actor = await actorFor(session.user)
  if (!eventPermissions(actor, event).canEdit) throw new Refusal("Forbidden")

  const sponsor = await db.sponsors.findFirst({
    where: { id: sponsorId, deleted_at: null, merged_into: null, status: "active" },
    select: { id: true, name: true, org_id: true },
  })
  if (!sponsor) throw new Refusal("Brand not found")

  /*
   * A room people joined to talk to strangers is not an ad break.
   *
   * Counted over approved placements only — a draft nobody published, or a
   * cancelled one, is not occupying a slot.
   */
  const live = await db.event_sponsors.count({
    where: { event_id: eventId, status: { in: ["proposed", "approved"] } },
  })
  if (live >= SPONSORSHIP.MAX_PLACEMENTS_PER_EVENT) {
    throw new Refusal(
      `An event may carry ${SPONSORSHIP.MAX_PLACEMENTS_PER_EVENT} sponsors at most`
    )
  }

  const status = sponsor.org_id ? "proposed" : "approved"

  /*
   * `upsert`, because `cancelled` was a trap with no way out.
   *
   * `@@unique([event_id, sponsor_id])` means a cancelled placement still
   * occupies the pair, and this was a bare `create` — so removing a sponsor
   * from an event and then changing your mind threw a raw P2002 at whoever
   * tried, with a message about a constraint rather than about the brand. The
   * only escape was an admin deleting the row by hand.
   *
   * Reviving the existing row rather than deleting and recreating keeps the
   * history: `created_by` still records who first brought this brand to this
   * event, and the audit trail does not gain a second creation that did not
   * happen.
   */
  const decided =
    status === "approved" ? { decided_by: session.user.id, decided_at: new Date() } : {}

  /*
   * Only a finished placement may be revived.
   *
   * Without this the upsert would silently reset a LIVE one: re-attaching an
   * already-approved brand would push it back to `proposed`, undoing a decision
   * nobody asked to undo. `draft` is included because it has no writer — the
   * column defaults to it and every path sets a status explicitly — so any row
   * in that state predates this code and is safe to move on.
   */
  const prior = await db.event_sponsors.findUnique({
    where: { event_id_sponsor_id: { event_id: eventId, sponsor_id: sponsorId } },
    select: { status: true },
  })
  if (prior && prior.status !== "cancelled" && prior.status !== "draft") {
    throw new Refusal(`“${sponsor.name}” is already on this event`)
  }

  const placement = await db.event_sponsors.upsert({
    where: { event_id_sponsor_id: { event_id: eventId, sponsor_id: sponsorId } },
    create: {
      event_id: eventId,
      sponsor_id: sponsorId,
      status,
      created_by: session.user.id,
      // An unclaimed brand is approved by the host in the same act, so the
      // decision is recorded rather than left looking unattributed.
      ...decided,
    },
    update: {
      status,
      /*
       * Cleared unless this revival is itself a decision. A proposed placement
       * carrying the previous cancellation's `decided_by` would read as though
       * somebody had already approved it.
       */
      decided_by: null,
      decided_at: null,
      ...decided,
    },
    select: { id: true, status: true },
  })

  auditLog({
    userId: session.user.id,
    action: "placement.create",
    resource: "event_sponsors",
    resourceId: placement.id,
    details: { eventId, sponsorId, sponsorName: sponsor.name, status: placement.status },
  })

  revalidatePath(`/dashboard/events/${eventId}`)
  return placement
}

/* -------------------------------------------------------------------------- */
/* Merge                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Fold one brand into another.
 *
 * Claimed brands ARE mergeable. Refusing them would block the cases that
 * actually happen — acquisition, rebrand, a mistaken approval — and leave the
 * duplicate permanent.
 *
 * Every relation to `sponsors` is repointed, not just placements. A campaign
 * left pointing at a merged-away brand fails the `sponsored_active_needs_sponsor`
 * check the moment the loser is soft-deleted, or worse, keeps sending under a
 * brand that no longer exists. The test asserts this list equals the set of
 * relations declared on the model, so a future foreign key cannot be forgotten.
 */
export async function mergeSponsors(loserId: string, winnerId: string, note: string) {
  const admin = await requireAdmin()
  if (loserId === winnerId) throw new Refusal("A brand cannot be merged into itself")

  const [loser, winner] = await Promise.all([
    db.sponsors.findUnique({ where: { id: loserId }, select: { id: true, name: true, org_id: true } }),
    db.sponsors.findUnique({ where: { id: winnerId }, select: { id: true, name: true, org_id: true } }),
  ])
  if (!loser || !winner) throw new Refusal("Brand not found")

  await db.$transaction(async (tx) => {
    // Placements first. A unique on (event_id, sponsor_id) means the loser may
    // already collide with the winner at the same event; those are dropped
    // rather than repointed, since the winner is already there.
    const winnerEvents = await tx.event_sponsors.findMany({
      where: { sponsor_id: winnerId },
      select: { event_id: true },
    })
    const taken = new Set(winnerEvents.map((e) => e.event_id))

    const loserPlacements = await tx.event_sponsors.findMany({
      where: { sponsor_id: loserId },
      select: { id: true, event_id: true },
    })
    const collide = loserPlacements.filter((p) => taken.has(p.event_id)).map((p) => p.id)
    const move = loserPlacements.filter((p) => !taken.has(p.event_id)).map((p) => p.id)

    if (collide.length) {
      await tx.event_sponsors.deleteMany({ where: { id: { in: collide } } })
    }
    if (move.length) {
      await tx.event_sponsors.updateMany({
        where: { id: { in: move } },
        data: { sponsor_id: winnerId },
      })
    }

    // Campaigns. Missing this is what leaves a live campaign pointing at a
    // brand that no longer exists.
    await tx.event_sponsored_messages.updateMany({
      where: { sponsor_id: loserId },
      data: { sponsor_id: winnerId },
    })

    // Claims. A pending claim against the loser is a claim against the winner.
    await tx.sponsor_claims.updateMany({
      where: { sponsor_id: loserId },
      data: { sponsor_id: winnerId },
    })

    await tx.sponsors.update({
      where: { id: loserId },
      data: { merged_into: winnerId, deleted_at: new Date() },
    })

    // The kept brand may carry a key written under an older rule. Left stale,
    // the next exact-name check misses it and a third copy gets created
    // (SCRUM-456).
    await tx.sponsors.update({
      where: { id: winnerId },
      data: { name_key: normaliseSponsorName(winner.name) },
    })
  })

  auditLog({
    userId: admin.id,
    action: "sponsor.merge",
    resource: "sponsors",
    resourceId: winnerId,
    details: {
      loserId,
      loserName: loser.name,
      loserOrgId: loser.org_id,
      winnerName: winner.name,
      winnerOrgId: winner.org_id,
      note,
    },
  })

  revalidatePath("/dashboard/sponsors")
}

/**
 * The brands that would be affected by a merge, for the confirmation screen.
 *
 * An admin deciding from two normalised strings is exactly what
 * `normaliseSponsorName` warns against, so the UI shows what actually moves.
 */
export async function mergePreview(loserId: string) {
  await requireAdmin()

  const [placements, campaigns, claims] = await Promise.all([
    db.event_sponsors.count({ where: { sponsor_id: loserId } }),
    db.event_sponsored_messages.count({ where: { sponsor_id: loserId } }),
    db.sponsor_claims.count({ where: { sponsor_id: loserId } }),
  ])
  return { placements, campaigns, claims }
}


/* -------------------------------------------------------------------------- */
/* The sponsor's own screens                                                  */
/* -------------------------------------------------------------------------- */

export interface SponsorPlacementRow {
  id: string
  eventId: string
  eventTitle: string
  startTime: Date
  endTime: Date
  /** The event's own zone: the page tells its times on that clock (SCRUM-496). */
  timezone: string
  status: placement_status
  phase: PlacementPhase
  /** Null until at least one send has happened. */
  sends: number | null
  /** Distinct people reached (lib/sponsor-reach.ts); null before any send, or held back under 5. */
  reach: number | null
  reachSuppressed: boolean
  /** An agreed charge with a payment link still to pay (step 17). */
  due: { amountMinor: number; currency: string; payUrl: string } | null
  /** What is stopping this from running, if anything. */
  blocker: string | null
}

export interface SponsorOverview {
  brandName: string | null
  /** The hero: what is going live next, and whether it is ready. */
  next: {
    eventTitle: string
    startTime: Date
    timezone: string
    ready: boolean
    blocker: string | null
  } | null
  liveNow: number
  awaitingYou: number
  /**
   * People reached over the last 30 days, night by night: the sum of each
   * placement's distinct reach. A person at two nights counts twice (each
   * campaign hashes people apart, lib/sponsor-reach.ts). Nights held back are
   * left out of the sum, so it never gives one back by subtraction.
   */
  reach30d: number | null
  /** Some night in the 30 days was held back, and is not in `reach30d`. */
  reach30dSuppressed: boolean
  /** What the next placement's approved creative says, as the room will see it. */
  nextCreative: string | null
  placements: SponsorPlacementRow[]
}

/** A sponsor screen with nothing on it yet; a fresh object per call. */
const noOverview = (): SponsorOverview => ({
  brandName: null,
  next: null,
  liveNow: 0,
  awaitingYou: 0,
  reach30d: null,
  reach30dSuppressed: false,
  nextCreative: null,
  placements: [],
})

/**
 * Everything the sponsor overview renders, in one call.
 *
 * ## Why the hero is readiness and not reach
 *
 * `docs/DESIGN_SYSTEM.md` says each role leads with its forward-looking
 * question. A sponsor's question at 8pm is not "how did last month go" — it is
 * *"is my ad going to run tonight, and is anything blocking it."* Reach answers
 * a Monday question and sits in a tile.
 *
 * Both outside reviewers reached that independently, against an earlier draft
 * that led with a reach number.
 *
 * ## Scoped by organisation, never by user id
 *
 * A colleague at the sponsor org sees the same placements as whoever created
 * them. That is the whole point of `actorFor` and the reason
 * `app/dashboard/actions.ts:eventScope` was wrong for venue owners.
 */
export async function getSponsorOverview(): Promise<SponsorOverview> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const actor = await actorFor(session.user)
  if (actor.orgIds.length === 0) {
    return noOverview()
  }

  const brand = await db.sponsors.findFirst({
    where: { org_id: { in: actor.orgIds }, deleted_at: null, merged_into: null },
    /*
     * Ordered, because this decides EVERY number on the screen.
     *
     * `findFirst` with no order returns whichever row Postgres reaches first,
     * so a two-brand org's entire dashboard could change between refreshes —
     * with nothing on the screen saying which brand it was showing. Oldest
     * first is arbitrary but stable, which is the property that matters.
     */
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
    select: { id: true, name: true },
  })
  if (!brand) {
    // No brand yet. Everything else is blocked on it, so the screen shows one
    // empty state rather than four.
    return noOverview()
  }

  const rows = await db.event_sponsors.findMany({
    where: { sponsor_id: brand.id },
    select: {
      id: true,
      status: true,
      event: {
        select: {
          id: true,
          title: true,
          start_time: true,
          end_time: true,
          timezone: true,
          chat_group: { select: { id: true } },
          sponsored_messages: {
            where: { sponsor_id: brand.id },
            select: {
              is_active: true,
              moderation_status: true,
              _count: { select: { sends: true } },
            },
          },
        },
      },
      // An agreed price with a link still to pay: the "Pay" on the row.
      charges: {
        where: { status: "agreed" },
        select: {
          amount_minor: true,
          currency: true,
          payment_links: {
            where: { status: { in: ["created", "issued", "partially_paid"] } },
            orderBy: { created_at: "desc" },
            take: 1,
            select: { pay_url: true },
          },
        },
      },
    },
    orderBy: { event: { start_time: "asc" } },
  })

  const now = new Date()
  const reaches = await placementReach(rows.map((r) => ({ eventId: r.event.id, sponsorId: brand.id })))

  const placements: SponsorPlacementRow[] = rows.map((r) => {
    const phase = placementPhase({ status: r.status }, r.event, now)
    const campaigns = r.event.sponsored_messages
    const sends = campaigns.reduce((n, c) => n + c._count.sends, 0)

    /*
     * The blocker, in the order the sponsor can act on it. Naming the first
     * thing that is wrong beats listing everything: they fix one, reload, and
     * see the next.
     */
    let blocker: string | null = null
    if (r.status === "proposed") blocker = "Waiting for you to accept"
    else if (r.status === "draft") blocker = "The organizer has not published this yet"
    else if (r.status === "cancelled") blocker = null
    // Nothing to act on once the event is over: the scheduler switches a
    // campaign off itself at the end, and "Not switched on" beside "Ended · 5
    // sends" read as something the sponsor had forgotten to do.
    else if (phase === "ended") blocker = null
    else if (!r.event.chat_group) blocker = "The event has no chatroom yet"
    else if (campaigns.length === 0) blocker = "Waiting for the organizer to add a creative"
    else if (campaigns.every((c) => c.moderation_status === "pending"))
      blocker = "Creative is in review"
    else if (campaigns.every((c) => c.moderation_status === "rejected"))
      blocker = "Creative was not approved"
    else if (campaigns.every((c) => !c.is_active)) blocker = "Not switched on"

    return {
      id: r.id,
      eventId: r.event.id,
      eventTitle: r.event.title,
      startTime: r.event.start_time,
      endTime: r.event.end_time,
      timezone: r.event.timezone,
      status: r.status,
      phase,
      // `null`, not `0`: an ad that has not run yet has no reach, and rendering
      // zero reads as failure. `MetricTile` already distinguishes the two.
      sends: sends > 0 ? sends : null,
      reach: reaches.get(reachKey(r.event.id, brand.id))?.reach ?? null,
      reachSuppressed: reaches.get(reachKey(r.event.id, brand.id))?.suppressed ?? false,
      due: (() => {
        const charge = r.charges[0]
        const link = charge?.payment_links[0]
        return charge && link?.pay_url ? { amountMinor: charge.amount_minor, currency: charge.currency, payUrl: link.pay_url } : null
      })(),
      blocker,
    }
  })

  const upcoming = placements.filter(
    (p) => p.status === "approved" && (p.phase === "upcoming" || p.phase === "live")
  )
  const next = upcoming[0]
    ? {
        eventTitle: upcoming[0].eventTitle,
        startTime: upcoming[0].startTime,
        timezone: upcoming[0].timezone,
        ready: upcoming[0].blocker === null,
        blocker: upcoming[0].blocker,
      }
    : null

  // The last 30 days: placements running or ended since then.
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
  const recent = placements.filter((p) => p.endTime >= since && p.startTime <= now && (p.reach !== null || p.reachSuppressed))
  const shown = recent.filter((p) => p.reach !== null)
  const nextCreative = upcoming[0]
    ? ((
        await db.sponsored_creatives.findFirst({
          where: { moderation_status: "approved", message: { event_id: upcoming[0].eventId, sponsor_id: brand.id } },
          orderBy: { created_at: "desc" },
          select: { content: true },
        })
      )?.content ?? null)
    : null

  return {
    brandName: brand.name,
    next,
    liveNow: placements.filter((p) => p.phase === "live").length,
    awaitingYou: placements.filter((p) => p.status === "proposed").length,
    reach30d: shown.length ? shown.reduce((n, p) => n + (p.reach ?? 0), 0) : null,
    reach30dSuppressed: recent.some((p) => p.reachSuppressed),
    nextCreative,
    placements,
  }
}

/** Accept or decline a placement somebody proposed to this sponsor. */
export async function decidePlacement(placementId: string, accept: boolean) {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const actor = await actorFor(session.user)
  if (actor.orgIds.length === 0) throw new Refusal("Forbidden")
  // The brand's owners and admins decide; its staff do not (SCRUM-1428).
  if (actor.editOrgIds.length === 0) throw new Refusal(STAFF_MAY_NOT_WRITE)

  /*
   * Scoped in the WHERE, not checked after the read.
   *
   * `findFirst` by id then compare would work, but folding the ownership into
   * the query means there is no version of this function that reads a row it is
   * not allowed to touch.
   */
  const placement = await db.event_sponsors.findFirst({
    where: {
      id: placementId,
      status: "proposed",
      sponsor: { org_id: { in: actor.editOrgIds }, deleted_at: null, merged_into: null },
    },
    select: { id: true, event_id: true, sponsor_id: true },
  })
  if (!placement) throw new Refusal("Placement not found")

  await db.event_sponsors.update({
    where: { id: placement.id },
    data: {
      status: accept ? "approved" : "cancelled",
      decided_by: session.user.id,
      decided_at: new Date(),
    },
  })

  auditLog({
    userId: session.user.id,
    action: accept ? "placement.accept" : "placement.decline",
    resource: "event_sponsors",
    resourceId: placement.id,
    details: { eventId: placement.event_id, sponsorId: placement.sponsor_id },
  })

  revalidatePath("/dashboard/placements")
}

export interface MyBrand {
  id: string
  name: string
  website: string | null
  logo_url: string | null
  claimed_at: Date | null
  placementCount: number
}

/** This organisation's brand, if it has one. */
export async function getMyBrand(): Promise<MyBrand | null> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const actor = await actorFor(session.user)
  if (actor.orgIds.length === 0) return null

  const brand = await db.sponsors.findFirst({
    where: { org_id: { in: actor.orgIds }, deleted_at: null, merged_into: null },
    select: {
      id: true,
      name: true,
      website: true,
      logo_url: true,
      claimed_at: true,
      _count: { select: { placements: true } },
    },
  })
  if (!brand) return null

  return {
    id: brand.id,
    name: brand.name,
    website: brand.website,
    logo_url: brand.logo_url,
    claimed_at: brand.claimed_at,
    placementCount: brand._count.placements,
  }
}

/**
 * Create or update this organisation's brand.
 *
 * `name_key` is recomputed on every write, because it is derived and a stale key
 * silently stops the duplicate check working — the picker would offer to create
 * a second "Red Bull" beside an existing one whose key no longer matches its
 * name.
 *
 * A rename is checked against the per-org uniqueness rule the same way a
 * creation is. Two brands in one org that normalise identically is the duplicate
 * the constraint exists to prevent, and arriving there by rename is no better
 * than arriving by creation.
 */
const BRAND_NAME_TAKEN = "That brand name is already on Blend’n. If it is yours, claim it instead."

/** A lost race on the unique indexes (SCRUM-956) gets the answer the check gives. */
function refuseIfBrandNameTaken(error: unknown, message: string): never {
  if (["sponsors_name_key_active_uniq", "sponsor_org_name_key_idx"].some((n) => violatedConstraint(error, n))) {
    throw new Refusal(message)
  }
  throw error
}

export async function saveMyBrand(input: unknown) {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  /*
   * A role check, which this had none of.
   *
   * A server action is a POST endpoint dispatched by action id — the page's
   * redirect guards the view, not this. So any dashboard user could mint a
   * `sponsors` row for their organisation without ever seeing the screen, and
   * the brand-name uniqueness check made that worse: one account could squat a
   * name globally and block every other org from creating a colliding one.
   */
  if (session.user.role !== "sponsor") throw new Refusal("Only sponsors can edit a brand")

  const parsed = brandSchema.safeParse(input)
  if (!parsed.success) throw new Refusal(parsed.error.issues[0]?.message ?? "Invalid brand")

  const actor = await actorFor(session.user)
  /*
   * The home organisation, the one that makes them a sponsor (SCRUM-1247).
   * Since a brand makes its organisation a sponsor's for everyone in it, the
   * lowest of their org ids was a way for a sponsor who is also staff of an
   * events org to turn that org into a brand's, taking its event creation.
   * Refused when that membership is staff (SCRUM-1428).
   */
  const orgId = await homeOrgForWrite(session.user)
  if (!orgId) throw new Refusal("You are not a member of an organisation")

  const { name, website, logo_url } = parsed.data
  const name_key = normaliseSponsorName(name)
  if (!name_key) throw new Refusal("That name has no letters or digits in it")

  const existing = await db.sponsors.findFirst({
    where: { org_id: { in: actor.editOrgIds }, deleted_at: null, merged_into: null },
    select: { id: true, name_key: true },
  })
  // Only a new or changing name: a brand that predates the rule keeps saving its logo.
  if (existing?.name_key !== name_key) refuseMixedScript(name)

  /*
   * Across organisations, not only within this one (SCRUM-956): taking another
   * organisation's brand name is impersonation, and a sponsored message carries
   * the name. An unclaimed brand counts too: that name is for its owner to
   * claim, not for anybody to register beside it. The key already ignores case
   * and punctuation, so "ACME" and "Acme-" are one name. Only when the name is
   * new or changing: a brand that predates the rule keeps saving its logo. The
   * unique index is what holds this under a race; this is the polite answer.
   */
  const clash =
    existing?.name_key === name_key
      ? null
      : await db.sponsors.findFirst({
          where: {
            name_key,
            deleted_at: null,
            merged_into: null,
            ...(existing ? { id: { not: existing.id } } : {}),
          },
          select: { org_id: true },
        })
  if (clash) {
    throw new Refusal(
      clash.org_id === orgId
        ? "Your organisation already has a brand with that name"
        : BRAND_NAME_TAKEN
    )
  }

  const data = {
    name,
    name_key,
    website: website || null,
    logo_url: logo_url || null,
  }

  const written = existing
    ? db.sponsors.update({
        where: { id: existing.id },
        data,
        select: { id: true, name: true },
      })
    : db.sponsors.create({
        data: {
          ...data,
          org_id: orgId,
          // Created BY its owner, so it is claimed from the start — there is
          // nobody to file a claim against.
          claimed_at: new Date(),
          created_by: session.user.id,
        },
        select: { id: true, name: true },
      })
  const brand = await written.catch((e: unknown) => refuseIfBrandNameTaken(e, BRAND_NAME_TAKEN))

  auditLog({
    userId: session.user.id,
    action: existing ? "sponsor.update" : "sponsor.create_owned",
    resource: "sponsors",
    resourceId: brand.id,
    details: { name: brand.name, orgId },
  })

  revalidatePath("/dashboard/brand")
  revalidatePath("/dashboard/placements")
  return brand
}

export interface EventSponsorRow {
  id: string
  sponsorId: string
  name: string
  logo_url: string | null
  ownerName: string | null
  status: placement_status
  phase: PlacementPhase
}

/** Brands attached to one event, for the organiser's panel. */
export async function getEventSponsors(eventId: string): Promise<EventSponsorRow[]> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const event = await db.events.findUnique({
    where: { id: eventId, deleted_at: null },
    select: { end_time: true, ...eventPermissionSelect },
  })
  if (!event) throw new Refusal("Event not found")

  const actor = await actorFor(session.user)
  if (!eventPermissions(actor, event).canOperate) throw new Refusal("Forbidden")

  const rows = await db.event_sponsors.findMany({
    where: { event_id: eventId },
    select: {
      id: true,
      status: true,
      sponsor: {
        select: {
          id: true,
          name: true,
          logo_url: true,
          org: { select: { display_name: true } },
        },
      },
    },
    orderBy: { created_at: "asc" },
  })

  const now = new Date()
  return rows.map((r) => ({
    id: r.id,
    sponsorId: r.sponsor.id,
    name: r.sponsor.name,
    logo_url: r.sponsor.logo_url,
    ownerName: r.sponsor.org?.display_name ?? null,
    status: r.status,
    phase: placementPhase({ status: r.status }, event, now),
  }))
}

/**
 * Remove a placement from an event.
 *
 * Cancels rather than deletes when anything has run under it: a deleted
 * placement takes its send history with it via cascade, and a sponsor's report
 * for last week should not disappear because an organiser tidied up.
 *
 * A placement with no campaigns and no sends has no history to protect, so that
 * one is a real delete — leaving `cancelled` rows nobody ever used just clutters
 * the list and eats one of the three slots.
 */
export async function removePlacement(placementId: string) {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const placement = await db.event_sponsors.findUnique({
    where: { id: placementId },
    select: {
      id: true,
      event_id: true,
      sponsor_id: true,
      event: { select: { ...eventPermissionSelect } },
    },
  })
  if (!placement) throw new Refusal("Placement not found")

  const actor = await actorFor(session.user)
  if (!eventPermissions(actor, placement.event).canEdit) throw new Refusal("Forbidden")

  /*
   * Charges count as history too, and this only counted campaigns.
   *
   * `placement_charges.placement` is `onDelete: Restrict` — deliberately, so an
   * orphan charge pointing at nothing is impossible. So a placement that was
   * PRICED but never had a campaign written took the delete branch below and
   * died on the foreign key: a raw Prisma error in an admin's face, on the
   * ordinary case the charge ledger exists to surface. Agreeing a fee before
   * anybody writes the copy is the normal order of events.
   */
  const [campaigns, charges] = await Promise.all([
    db.event_sponsored_messages.count({
      where: { event_id: placement.event_id, sponsor_id: placement.sponsor_id },
    }),
    db.placement_charges.count({ where: { placement_id: placementId } }),
  ])

  if (campaigns > 0 || charges > 0) {
    await db.event_sponsors.update({
      where: { id: placementId },
      data: { status: "cancelled", decided_by: session.user.id, decided_at: new Date() },
    })
  } else {
    await db.event_sponsors.delete({ where: { id: placementId } })
  }

  auditLog({
    userId: session.user.id,
    action: campaigns > 0 || charges > 0 ? "placement.cancel" : "placement.delete",
    resource: "event_sponsors",
    resourceId: placementId,
    details: { eventId: placement.event_id, sponsorId: placement.sponsor_id, campaigns, charges },
  })

  revalidatePath(`/dashboard/events/${placement.event_id}/messaging`)
}

/* -------------------------------------------------------------------------- */
/* Admin: the brand register                                                  */
/* -------------------------------------------------------------------------- */

export interface AdminSponsorRow {
  id: string
  name: string
  name_key: string
  website: string | null
  ownerName: string | null
  claimed: boolean
  placements: number
  campaigns: number
  pendingClaims: number
  createdAt: Date
}

export interface SponsorRegister {
  /** Rows sharing a `name_key`, which is the whole reason this screen exists. */
  duplicates: AdminSponsorRow[][]
  rest: AdminSponsorRow[]
}

/**
 * Every brand, with the duplicate clusters pulled to the top.
 *
 * `name_key` is a search key and never an identity — "AT&T" and "ATT" collapse
 * together, and so would two unrelated brands. So this groups by it and asks a
 * person, rather than merging anything on its own.
 */
export async function getSponsorRegister(): Promise<SponsorRegister> {
  await requireAdmin()

  const rows = await db.sponsors.findMany({
    where: { deleted_at: null, merged_into: null },
    select: {
      id: true,
      name: true,
      name_key: true,
      website: true,
      claimed_at: true,
      created_at: true,
      org: { select: { display_name: true } },
      _count: { select: { placements: true, campaigns: true } },
      claims: { where: { status: "pending" }, select: { id: true } },
    },
    orderBy: [{ name_key: "asc" }, { created_at: "asc" }],
  })

  const mapped: AdminSponsorRow[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    // The key of the name as it is now, not the stored one: a row keyed by an
    // older rule (a seed's `toLowerCase()`) hid a duplicate from this screen,
    // and with it the only merge that repairs it (SCRUM-456).
    name_key: normaliseSponsorName(r.name),
    website: r.website,
    ownerName: r.org?.display_name ?? null,
    claimed: r.claimed_at !== null,
    placements: r._count.placements,
    campaigns: r._count.campaigns,
    pendingClaims: r.claims.length,
    createdAt: r.created_at,
  }))

  const byKey = new Map<string, AdminSponsorRow[]>()
  for (const row of mapped) {
    const bucket = byKey.get(row.name_key)
    if (bucket) bucket.push(row)
    else byKey.set(row.name_key, [row])
  }

  const duplicates: AdminSponsorRow[][] = []
  const rest: AdminSponsorRow[] = []
  for (const bucket of byKey.values()) {
    if (bucket.length > 1) duplicates.push(bucket)
    else rest.push(bucket[0])
  }

  // Most-used first: a cluster where both sides carry history is the one worth
  // an admin's attention, because merging it loses the least.
  duplicates.sort((a, b) => clusterWeight(b) - clusterWeight(a))
  rest.sort((a, b) => a.name.localeCompare(b.name))

  return { duplicates, rest }
}

function clusterWeight(bucket: AdminSponsorRow[]): number {
  return bucket.reduce((n, r) => n + r.placements + r.campaigns, 0)
}
