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
import { actorFor } from "@/lib/org-membership"
import { checkInCount, eventRoomAdmits } from "@/lib/chat-window"
import { eventPermissions } from "@/lib/rbac"
import { phoneCheckInRadius } from "@/lib/geofence"
import { haversineDistance } from "@/lib/geo"
import { storedCity } from "@/lib/location"
import { eventArea } from "@/lib/venue-visibility"
import { getInsideCount } from "@/lib/occupancy"
import { dayOccurrencesSelect, eventDays, eventSession } from "@/lib/occurrences"
import { entryCodeAvailable } from "@/lib/entry-code"
import { changeForResponse } from "@/lib/event-change"
import {
  successResponse,
  errorResponse,
  unauthorizedResponse,
  notFoundResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { isUuid } from "@/lib/api-input"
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
       * `?include=interestedUsers` returned `{ real id, real name, real photo }`
       * for everyone who had favourited an event, to any authenticated caller,
       * with no check-in gate of any kind. Favouriting has no check-in, no
       * pseudonym and no reveal, so nobody who used it consented to being
       * shown, and it is harvestable by topic. `favoriteCount` above is the
       * social proof the frame asks for -- it leads with "124+".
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
