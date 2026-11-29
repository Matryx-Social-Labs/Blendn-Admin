import { refundAllOnCancel } from "@/lib/ticket-refunds"
import { mayOpenCity } from "@/lib/browse-scope"
import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { db } from "@/lib/db"
import { attendeeEventAccess, eventAccessResponse } from "@/lib/event-access"
import { distinctAttendeeCounts, hereNowFor } from "@/lib/attendee-counts"
import { hostPayload } from "@/lib/event-host"
import { eventTallies } from "@/lib/event-tallies"
import { offersClaim } from "@/lib/curation"
import { dashboardUrl } from "@/lib/email"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { PRODUCT_EVENTS, acquisitionSource, record } from "@/lib/product-events"
import { cancelEventCheckIns, eventWriteAction, isCancellingEvent } from "@/lib/event-cancellation"
import { auditLog } from "@/lib/audit-log"
import { notifyEventCancelled } from "@/lib/services/event-notifications.service"
import { actorFor } from "@/lib/org-membership"
import { checkInCount, eventRoomAdmits } from "@/lib/chat-window"
import { eventPermissions, eventPermissionSelect } from "@/lib/rbac"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import { mobileEventPatchSchema } from "@/lib/validations/event"
import { canPublish } from "@/lib/geofence-input"
import { leavesDraft, statusMoveRefusalFor } from "@/lib/event-status-move"
import { reviewOrgRefusal } from "@/lib/review-demo-org"
import { phoneCheckInRadius } from "@/lib/geofence"
import { haversineDistance } from "@/lib/geo"
import { storedCity } from "@/lib/location"
import { eventArea } from "@/lib/venue-visibility"
import { getInsideCount } from "@/lib/occupancy"
import { dayOccurrencesSelect, eventDays, eventSession } from "@/lib/occurrences"
import { entryCodeAvailable } from "@/lib/entry-code"
import { changeForResponse, EventStatusMovedError, updateEventTracked } from "@/lib/event-change"
import {
  successResponse,
  errorResponse,
  unauthorizedResponse,
  forbiddenResponse,
  notFoundResponse,
  serverErrorResponse,
  validationErrorResponse,
} from "@/lib/api-response"
import { readJson, isUuid } from "@/lib/api-input"
import { eventTicketing } from "@/lib/ticket-views"
import { myCrewPlansAt } from "@/lib/crews/plans"

interface RouteParams {
  params: Promise<{ eventId: string }>
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { eventId } = await params
    if (!isUuid(eventId)) return errorResponse("Invalid event ID format", 400)

    // Get authenticated user
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    // Drafts and strangers' private events read as not found; an under-age
    // viewer is told why. See lib/event-access.ts.
    const denied = await attendeeEventAccess(authUser.userId, eventId, "view")
    if (denied) return eventAccessResponse(denied)

    const searchParams = request.nextUrl.searchParams
    /*
     * Per person per event per day, so the count answers "how many people
     * looked at this event" rather than "how many times was it rendered" — the
     * second is a measure of the client's re-fetching, not of interest. Below
     * the access check: a refused view is not a view (SCRUM-1273). `?s=` is
     * where the person came from (door QR, link, ...); an unknown one is none.
     */
    const source = acquisitionSource(searchParams.get("s"))
    record({
      name: PRODUCT_EVENTS.event_viewed,
      userId: authUser.userId,
      entityKind: "event",
      entityId: eventId,
      ...(source && { props: { source } }),
    })

    // Parse optional coordinates from query
    const userLat = searchParams.get("lat")
      ? parseFloat(searchParams.get("lat")!)
      : undefined
    const userLon = searchParams.get("lon")
      ? parseFloat(searchParams.get("lon")!)
      : undefined
    const includeSet = new Set(
      (searchParams.get("include") || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    )

    // Fetch event with all related data. Not awaited yet: nothing below needs
    // its row, so the reads after it start with it (one wave instead of three).
    const eventRead = db.events.findUnique({
      where: { id: eventId, deleted_at: null },
      include: {
        // What `hostPayload` reads besides the row's own columns: never the creating user's id or picture.
        organizer: { select: { name: true } },
        // Your check-in as the room reads it (`checkInCount`), for `chatGroup.checkInRequired`.
        ...checkInCount(authUser.userId),
        organizer_org: { select: { display_name: true } },
        details: true,
        // `eventArea` reads the venue's area, and `eventVenue` its link test.
        // `owner_org_id`/`claimed_at`: who operates it (`eventPermissionSelect`), for `chatGroup.checkInRequired`.
        venue: { select: { id: true, name: true, status: true, deleted_at: true, geofence: true, area: true, city: true, owner_org_id: true, claimed_at: true } },
        // What `session` below is computed from. See `eventSession`.
        occurrences: dayOccurrencesSelect,
        categories: {
          include: {
            category: {
              select: {
                id: true,
                name: true,
                slug: true,
                description: true,
                icon: true,
              },
            },
          },
        },
        media: {
          orderBy: { order: "asc" },
        },
        /*
         * Detail endpoint only, deliberately.
         *
         * The cards on the Pulse draw no amenity, and `/events` is the hottest
         * endpoint in the product — adding a join to it would cost every list
         * request for something nothing renders. `docs/AMENITIES.md` D11.
         *
         * Ordered by the vocabulary's own `sort_order` so two events with the
         * same amenities list them the same way; alphabetical would put
         * "Accessible Entrance" first on every event in the app.
         */
        amenities: {
          include: {
            amenity: {
              select: {
                id: true,
                name: true,
                slug: true,
                subtitle: true,
                icon: true,
                sort_order: true,
              },
            },
          },
          orderBy: { amenity: { sort_order: "asc" } },
        },
        chat_group: {
          select: {
            id: true,
            name: true,
            status: true,
          },
        },
      },
    })

    const [found, inside, attendedCounts, here, tallies, userFavorite, userRating, userCheckIn, userRsvp, ticketing, myCrewPlans] =
      await Promise.all([
        eventRead,
        // Counted from check-in rows rather than a stored column. Just the
        // headcount: `getOccupancy`'s capacity and unique-attendance reads are
        // not on this page.
        getInsideCount(eventId),
        /*
         * `checkInCount` was `_count.check_ins` filtered to `checked_in`, which
         * counted rows on a table holding one per person **per day** — and
         * dropped anyone who had checked out, so the headline number fell as
         * the night went on.
         */
        distinctAttendeeCounts([eventId]),
        // Here now, the Room's number: `checkInCount` above keeps who has left.
        hereNowFor(eventId),
        // Not `_count`: that aggregates each whole table per call. See `eventTallies`.
        eventTallies([eventId]),
        db.event_favorites.findUnique({
          where: {
            event_id_user_id: {
              event_id: eventId,
              user_id: authUser.userId,
            },
          },
        }),
        db.event_ratings.findUnique({
          where: {
            event_id_user_id: {
              event_id: eventId,
              user_id: authUser.userId,
            },
          },
        }),
        db.event_check_ins.findFirst({
          // Event-level: "have you been to this?" for the detail screen. A
          // multi-day run has one row per day attended, and the most recent is
          // the one whose status the client cares about.
          where: { event_id: eventId, user_id: authUser.userId },
          orderBy: { check_in_time: "desc" },
        }),
        db.event_rsvps.findUnique({
          where: {
            event_id_user_id: {
              event_id: eventId,
              user_id: authUser.userId,
            },
          },
        }),
        // Null while TICKETING is off or the event sells nothing (contract §1).
        eventTicketing(eventId, authUser.userId),
        // "Going together" (crews 4-A1): your own crews that planned a night of this. Members only.
        myCrewPlansAt(authUser.userId, eventId),
      ])

    if (!found) {
      return notFoundResponse("Event not found")
    }
    // An open event is not one link from a closed venue: it just names none.
    const event = found.venue && !(await mayOpenCity(authUser.userId, found.venue.city)) ? { ...found, venue: null } : found

    // Calculate distance if coordinates provided
    let distance: number | null = null
    if (
      userLat !== undefined &&
      userLon !== undefined &&
      event.latitude &&
      event.longitude
    ) {
      distance = haversineDistance(
        userLat,
        userLon,
        event.latitude,
        event.longitude
      )
    }

    // The stored city, or none: a read never geocodes (SCRUM-1229).
    const resolvedCity = storedCity(event.city)

    /*
     * Whether the room would let you in (D-064), so the page offers no room the
     * next call refuses: a check-in at the event, or running it. Who runs it is
     * asked only of somebody with a room to ask about and no check-in.
     */
    const checkedIn = event._count.check_ins > 0
    const checkInRequired =
      !!event.chat_group &&
      !eventRoomAdmits(event, { checkedIn, operates: false }) &&
      // Who runs it, from the event read above: only the actor is read. A failed read is a hint lost, not a page
      // lost: the room's own door still answers for a host.
      !(await actorFor({ id: authUser.userId, role: "attendee" }).then(
        (actor) => eventPermissions(actor, found).canOperate,
        (error: unknown) => {
          logger.warn("Event detail: could not ask who runs the event", { eventId, error: error instanceof Error ? error.message : String(error) })
          return false
        }
      ))

    return successResponse({
      id: event.id,
      slug: event.slug,
      title: event.title,
      description: event.description,
      shortDescription: event.short_description,
      coverImageUrl: event.cover_image_url,
      startTime: event.start_time,
      endTime: event.end_time,
      // Today's day of a multi-day run, the next, or null when every day is
      // cancelled — what the app judges "live" and "ended" by. Same field as
      // the list.
      session: eventSession(event),
      /*
       * The run's days and where today is in it (Flow 3 · 3.2): "Day 2 of 3" and
       * the day strip, a cancelled day struck through. One entry for a one-day event.
       */
      ...eventDays(event),
      /*
       * "Changed while you're going" (Flow 3 · 3.1): when the time, the venue or
       * the status last moved, which, and what the time and venue were before.
       * null, [] and null for the event that has not changed, which is almost all.
       */
      ...changeForResponse(event),
      timezone: event.timezone,
      status: event.status,
      visibility: event.visibility,
      venueName: event.venue_name,
      address: event.address,
      city: resolvedCity,
      // The area: the confirmed venue's area, else the city (what an unlisted event's page shows).
      area: eventArea(event, resolvedCity),
      state: event.state,
      country: event.country,
      postalCode: event.postal_code,
      latitude: event.latitude,
      longitude: event.longitude,
      maxCapacity: event.max_capacity,
      // Null for almost every event. Returned so the app can say "18+" on the
      // detail screen rather than letting someone find out at check-in — the
      // listing hides these events from anyone whose age is known and too low,
      // but a shared link reaches this screen either way.
      minAge: event.min_age,
      // "GUEST LIST ONLY" and the like — the organiser's description of the
      // door, not a gate this API keeps. `open` for almost every event, and
      // the client draws nothing for it, falling back to remaining capacity.
      doorPolicy: event.door_policy,
      // Counted, not stored. The field name stays so no client breaks.
      currentCapacity: inside,
      // Covers the whole area, outline or circle, from the pin (SCRUM-350) —
      // the app judges "near enough" and "has left" by this circle alone.
      checkInRadius: phoneCheckInRadius(event),
      // Whether the host's door code is live now (gate 13): the app offers "Enter door code" on its own weak-fix tray. Never the code.
      doorCode: { available: entryCodeAvailable(event, new Date()) },
      isFeatured: event.is_featured,
      isRecurring: event.is_recurring,
      externalLink: event.external_link,
      createdAt: event.created_at,
      // The org, never the creating user (`hostPayload`, SCRUM-1146).
      organizer: hostPayload(event),
      /*
       * "Running this event? Claim it" — null unless this is a curated event
       * nobody has claimed (`offersClaim`). The URL is built here, on the
       * dashboard host, so the app never hard-codes an environment and never
       * links the API host. It names the event and nothing about the viewer.
       */
      claim: offersClaim(event) ? { url: `${dashboardUrl()}/claim/${event.id}` } : null,
      details: event.details
        ? {
            fullDescription: event.details.full_description,
            houseRules: event.details.house_rules,
            cancellationPolicy: event.details.cancellation_policy,
            additionalInfo: event.details.additional_info,
            faq: event.details.faq,
            accessibilityInfo: event.details.accessibility_info,
            covidGuidelines: event.details.covid_guidelines,
          }
        : null,
      categories: event.categories.map((c) => c.category),
      /*
       * Flattened to the amenity itself — the join row carries only a
       * timestamp, and a client that has to reach through `{ amenity: {...} }`
       * for every tile is a client shaped by our schema rather than by what it
       * draws. `sort_order` is dropped: the array is already in it.
       */
      amenities: event.amenities.map((a) => ({
        id: a.amenity.id,
        name: a.amenity.name,
        slug: a.amenity.slug,
        subtitle: a.amenity.subtitle,
        icon: a.amenity.icon,
      })),
      media: event.media.map((m) => ({
        id: m.id,
        type: m.type,
        url: m.url,
        thumbnailUrl: m.thumbnail_url,
        title: m.title,
        description: m.description,
        order: m.order,
        width: m.width,
        height: m.height,
        durationMs: m.duration_ms,
        focalX: m.focal_x,
        focalY: m.focal_y,
        renditions: m.renditions,
      })),
      /*
       * `member_count` is the Room's number, inside now, as every surface says
       * it. The column of that name only ever went up (one per membership,
       * nothing took one off on a leave, a checkout or an expiry), so it is
       * not read anywhere.
       */
      chatGroup: event.chat_group && { ...event.chat_group, member_count: here.hereCount, checkInRequired },
      stats: {
        checkInCount: attendedCounts.get(eventId) ?? 0,
        // Here now: checked in and seen within the last 30 minutes (D-065); `earlierCount` the rest still checked in.
        hereCount: here.hereCount,
        earlierCount: here.earlierCount,
        // Deprecated: equals `hereCount` (SCRUM-1573), kept for the installed apps.
        hereConfirmed: here.hereConfirmed,
        favoriteCount: tallies.favorites.get(eventId) ?? 0,
        /*
         * No average. Anyone who can open the event could poll it as people
         * rate and read each new score from the change, and the app promises
         * a rater the night's score is "only ever seen by us" (SCRUM-437).
         */
        ratingCount: tallies.ratings.get(eventId) ?? 0,
        rsvpCount: tallies.going.get(eventId) ?? 0,
      },
      userStatus: {
        isFavorited: !!userFavorite,
        isCheckedIn: userCheckIn?.status === "checked_in",
        checkInStatus: userCheckIn?.status || null,
        userRating: userRating?.rating || null,
        rsvpStatus: userRsvp?.status || null,
        myCrewPlans,
      },
      distance,
      ticketing,
      /*
       * The same disclosure the dedicated route already closed, reachable
       * through a different door.
       *
       * `?include=interestedUsers` returned `{ real id, real name, real photo }`
       * for everyone who had favourited an event, to any authenticated caller,
       * with no check-in gate of any kind. `GET .../interested-users` was cut
       * down to a bare count for exactly this reason, and its docstring makes
       * the argument in full: favouriting has no check-in, no pseudonym and no
       * reveal, so nobody who used it consented to being shown, and it is
       * harvestable by topic.
       *
       * Fixing one route and leaving the query parameter is fixing the screen,
       * not the leak. `favoriteCount` above is the social proof the frame asks
       * for -- it leads with "124+".
       *
       * The key stays, as an empty array, so a build in the field iterating it
       * gets a length of zero rather than a crash on undefined.
       */
      ...(includeSet.has("interestedUsers") && { interestedUsers: [] }),
    })
  } catch (error) {
    logger.error("Get event error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get event")
  }
}

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    const { eventId } = await params

    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Authentication required")
    }

    const limited = await rateLimit(request, userLimit("heavy", "event-mutate", authUser.userId))
    if (limited) return limited

    if (!isUuid(eventId)) {
      return errorResponse("Invalid event ID format", 400)
    }

    // The resolver's shape, not a hand-picked one. `eventPermissionSelect`
    // exists so a call site cannot fetch a shape the resolver silently reads
    // as "no organiser, no venue".
    const event = await db.events.findUnique({
      where: { id: eventId, deleted_at: null },
      // The location columns are here for the publish gate below, not for the
      // response: this route can flip an event to published too.
      select: {
        id: true,
        status: true,
        latitude: true,
        longitude: true,
        geofence: true,
        ...eventPermissionSelect,
      },
    })

    if (!event) {
      return notFoundResponse("Event not found")
    }

    /*
     * The resolver, not a comparison of two user ids.
     *
     * `organizer_id !== authUser.userId` was wrong in both directions at once.
     * Over-permissive: it is the row's CREATOR, so an ex-member of the
     * organising org whose dashboard access was correctly revoked could still
     * edit and delete the event from her phone. Under-permissive: an app_admin
     * was refused, and so was a colleague at the same org who did not happen to
     * create the row — which is exactly what moving authorization to
     * organisation membership was meant to end.
     *
     * The role comes from the database because the mobile JWT carries none:
     * a 30-day refresh cycle means a role baked into a token outlives the
     * decision that changed it.
     */
    const requester = await db.user.findUnique({
      where: { id: authUser.userId },
      select: { id: true, role: true },
    })
    if (!requester) return forbiddenResponse("You cannot manage this event")

    const actor = await actorFor({ id: requester.id, role: requester.role })
    if (!eventPermissions(actor, event).canEdit) {
      return forbiddenResponse("You cannot manage this event")
    }

    /*
     * A schema, not a cast. `body as { … }` asserted a shape nothing checked,
     * so `{"status":"canceled"}` reached Prisma as an invalid enum value and
     * returned a 500 where a 400 belongs.
     */
    const parsed = mobileEventPatchSchema.safeParse(await readJson(request))
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }
    const { title, description, shortDescription, status } = parsed.data

    // Which status moves a client may make (lib/event-status-move.ts).
    const moveRefusal = await statusMoveRefusalFor(event.id, status, event.status)
    if (moveRefusal) return errorResponse(moveRefusal, 400)
    // Razorpay's reviewer: never out of draft (lib/review-demo-org.ts).
    const reviewRefusal = await reviewOrgRefusal(event.organizer_org_id, { leaveDraft: leavesDraft(status, event.status) })
    if (reviewRefusal) return errorResponse(reviewRefusal, 403)

    /*
     * The same gate the dashboard PATCH runs, for the same reason and through
     * the other door: this route accepts `status: "published"` as well, and an
     * event published with no coordinates refuses every attendee at check-in
     * with OUT_OF_RANGE. The mobile body carries no location fields, so there
     * is nothing to merge — the event has a pin or it does not.
     */
    if (status === "published" && event.status !== "published") {
      const gate = canPublish(event)
      if (!gate.ok) {
        return errorResponse(gate.reason ?? "This event cannot be published yet", 400)
      }
    }

    const isCancelling = isCancellingEvent(status, event.status)

    // The edit and its change record in one transaction (lib/event-change.ts), for "changed while you're going".
    const updated = await updateEventTracked({
      where: { id: eventId },
      data: {
        ...(title !== undefined && { title }),
        ...(description !== undefined && { description }),
        ...(shortDescription !== undefined && {
          short_description: shortDescription,
        }),
        ...(status !== undefined && { status }),
        updated_at: new Date(),
      },
    }, { fromStatus: event.status }).catch((error: unknown) => {
      if (error instanceof EventStatusMovedError) return error
      throw error
    })
    if (updated instanceof EventStatusMovedError) return errorResponse(updated.message, 409)

    // The other door writes the same trail as the dashboard (SCRUM-89).
    auditLog({
      userId: authUser.userId,
      action: eventWriteAction(status, event.status),
      resource: "event",
      resourceId: updated.id,
      details: { title: updated.title, from: event.status, to: updated.status, via: "mobile" },
    })

    /*
     * The same cascade the dashboard route runs (Fix #35). Cancelling here used
     * to leave every pending and checked_in row live, so a cancelled event
     * still showed attendees inside and kept counting toward occupancy — the
     * exact state Fix #35 was written to prevent, reached through the other
     * door. Both routes now call one implementation.
     */
    if (isCancelling) {
      const { inside } = await cancelEventCheckIns(eventId)
      // Every ticket refunded in full, booking fee included (organizer terms 5.2).
      await refundAllOnCancel(eventId, requester)
      // And tell them. `notifyEventCancelled` never throws — the cancellation
      // has already committed and must not be undone by a failed push.
      //
      // No `notifyEventDetailsChanged` here: this route only accepts title,
      // description and status, and none of those is a fact anybody leaves the
      // house for. Time and venue are dashboard-only edits. The people who are
      // going are told with `event_changed`, the rest with `event_update`.
      await notifyEventCancelled(updated.id, updated.title, inside)
    }

    return successResponse({
      id: updated.id,
      title: updated.title,
      description: updated.description,
      shortDescription: updated.short_description,
      status: updated.status,
    })
  } catch (error) {
    logger.error("Update event error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to update event")
  }
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const { eventId } = await params

    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Authentication required")
    }

    const limited = await rateLimit(request, userLimit("heavy", "event-mutate", authUser.userId))
    if (limited) return limited

    if (!isUuid(eventId)) {
      return errorResponse("Invalid event ID format", 400)
    }

    // The resolver's shape, not a hand-picked one. `eventPermissionSelect`
    // exists so a call site cannot fetch a shape the resolver silently reads
    // as "no organiser, no venue".
    const event = await db.events.findUnique({
      where: { id: eventId, deleted_at: null },
      select: { id: true, status: true, ...eventPermissionSelect },
    })

    if (!event) {
      return notFoundResponse("Event not found")
    }

    /*
     * The resolver, not a comparison of two user ids.
     *
     * `organizer_id !== authUser.userId` was wrong in both directions at once.
     * Over-permissive: it is the row's CREATOR, so an ex-member of the
     * organising org whose dashboard access was correctly revoked could still
     * edit and delete the event from her phone. Under-permissive: an app_admin
     * was refused, and so was a colleague at the same org who did not happen to
     * create the row — which is exactly what moving authorization to
     * organisation membership was meant to end.
     *
     * The role comes from the database because the mobile JWT carries none:
     * a 30-day refresh cycle means a role baked into a token outlives the
     * decision that changed it.
     */
    const requester = await db.user.findUnique({
      where: { id: authUser.userId },
      select: { id: true, role: true },
    })
    if (!requester) return forbiddenResponse("You cannot manage this event")

    const actor = await actorFor({ id: requester.id, role: requester.role })
    if (!eventPermissions(actor, event).canEdit) {
      return forbiddenResponse("You cannot manage this event")
    }

    // Soft delete
    await db.events.update({
      where: { id: eventId },
      data: { deleted_at: new Date() },
    })

    // The dashboard DELETE has always been audited; this door was not (SCRUM-89).
    auditLog({ userId: authUser.userId, action: "delete", resource: "event", resourceId: eventId, details: { via: "mobile" } })

    return successResponse({ success: true })
  } catch (error) {
    logger.error("Delete event error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to delete event")
  }
}
