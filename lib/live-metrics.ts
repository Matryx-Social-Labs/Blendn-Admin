/**
 * Live event metrics — types and alert rules.
 *
 * Deliberately free of any database import. `LiveTab` is a client component
 * and imports from here; when this module also imported `db`,
 * Turbopack followed it into `pg` and the browser build failed on `dns`. The
 * query that produces a snapshot lives in `lib/live-snapshot.ts`, which is
 * server-only.
 */

import { countText, liveCountBucket, midpoint, plus, raisedCategories, type CountRange, type DisclosedCategory, type DisclosedTopic, type FewCount, type HeldTotal, type LiveCountBucket } from "./disclosure"

export type { FewCount, HeldTotal }

/** How often a watched event's snapshot is sent: the server's loop, and the Live tab's measure of a quiet socket. */
export const OPS_INTERVAL_MS = 5000

/** The exact figures, and what the alert rules read. Never sent to a venue. */
export interface LiveFigures {
  eventId: string
  at: string
  /** Currently inside — staff included, because fire safety counts bodies. */
  inside: number
  /** Of those inside, the ones who are not working the event. */
  guestsInside: number
  staffInside: number
  checkedInTotal: number
  checkedOutTotal: number
  /**
   * Of those inside, how many have not reported a position within
   * `CONFIRMED_WINDOW_MINUTES` (30): the host's counterpart of the phone's `earlierCount` (D-065), on presence sessions, staff included.
   *
   * Not subtracted from `inside`: silence is not evidence of leaving, because
   * the client polls in the foreground only and a pocketed phone goes quiet
   * within minutes. The host reads `inside − unconfirmed` to `inside` as a
   * range (`hereRange`, SCRUM-1328); capacity and every alert read `inside`.
   */
  unconfirmed: number
  capacity: number | null
  /**
   * Guests as a percent of capacity, or null when no capacity is set.
   *
   * Measured against guests rather than everyone inside — four crew must not
   * fill a room of four — and **uncapped**, so a full room reads 110% rather
   * than pinning at 100 and hiding the breach.
   */
  fillPct: number | null
  /** Over its stated capacity. A signal to show, never an error to raise. */
  overCapacity: boolean
  /** Check-ins in the last 10 minutes — the arrival-rate signal. */
  checkInRate10m: number
  /** Median 10-minute rate so far tonight, for "×3 median" style context. */
  medianRate10m: number
  messagesPerMinute: number
  activeChatters30m: number
  openFlags: number
  /** Exact, but the negatives a band beside one held-back category (`discloseNegatives`, D-012): never exact anywhere. */
  sentiment: { positive: number; neutral: number; negative: number | CountRange }
  /** Whether the window's labels are enough to read a mood (`moodReadable`, D-066). False: no bar, no mood, no mood alert. */
  moodRead: boolean
  /** Negative + safety messages by category, last 30 minutes. */
  categories: Array<{ category: string; count: number }>
}

/**
 * How the room is meeting (Live A, SCRUM-1051), as the host is shown it.
 * Read once a minute, not every tick. Counts and words only: never a pair, a
 * person, an answer or who waved at whom. Never sent to a venue (`forVenue`).
 */
export interface LiveSocial {
  /** Guests who checked in: the denominator, as on the Overview. */
  attendees: number
  /** Held below the pairs floor (`MIN_ATTENDEES`), as the Overview's Connections. */
  met:
    | { held: true; floor: number }
    | {
        held: false
        /** Share of guests in at least one connection. */
        pct: number
        connected: number
        /** Pairs, once each; `byWay` splits them by the first way they met. A floor when a way is a few (`discloseGroup`). */
        connections: number | HeldTotal
        byWay: { waves: FewCount; lobby: FewCount; requests: FewCount }
      }
  /** Private chats opened from this room (a wave, a match, a Lobby ask). */
  conversations: FewCount
  /** Live Lobby posts: Offering, Looking for, Just saying. `posts` a floor when a kind is a few (`discloseGroup`). */
  lobby: { posts: number | HeldTotal; offer: FewCount; seeking: FewCount; chat: FewCount }
  /** Guests who answered Tonight's question; `"nearly_all"` when the rest are a few. Null: the room asks none. */
  tonight: { answered: FewCount | "nearly_all" } | null
  /** "Crews tonight" (S8). Null: no day resolves. */
  crews: LiveCrews | null
}

/** Crews as a host is shown them while the night runs: counts only, never a crew. */
export interface LiveCrews {
  /** Crews with two or more members here now, a few while the people in them are (two crews already say four people). */
  here: FewCount
  /** People in those crews, once each; `"nearly_all"` when the guests here who are in none are a few. */
  people: FewCount | "nearly_all"
  /** Guests here now, and the share of them in crews when `people` is a number. */
  guests: number
  pct: number | null
  /** The most crews here at once today, and when, to ten minutes; `at` null while the crews are a few. Null: none yet. */
  peak: { crews: FewCount; at: string | null } | null
  /** Mixes made today: two crews, or a crew and one more. */
  mixes: FewCount
}

/** What whoever runs the event (or an admin) is sent: the figures, and their alerts. */
export interface LiveSnapshot extends Omit<LiveFigures, "categories"> {
  view: "host"
  /** "Meeting tonight". Null where the snapshot was read for something else (the issue sweep). */
  social: LiveSocial | null
  /**
   * Floored like the digest's (SCRUM-890): a complaint going 0 to 1 lands in the same 5-second tick as one pseudonym's
   * message. The exact counts stay in `LiveFigures`, for the alerts, and never leave the server.
   */
  categories: DisclosedCategory[]
  /** "Talking about": what the positive messages of the last 30 minutes liked, by people. Never sent to a venue (`forVenue`). */
  topics: DisclosedTopic[]
  alerts: LiveAlert[]
}

/**
 * What a venue is sent while it watches another host's night or its own venue
 * day (SCRUM-516): every count of people as a range, and the flags that matter
 * for the building decided on the exact figures before they were rounded.
 *
 * Messages per minute and open flags stay exact. The venue moderates this room:
 * it reads every message and the flag queue, so neither tells it anything the
 * chat does not.
 */
export interface VenueLiveSnapshot {
  view: "venue"
  eventId: string
  at: string
  inside: LiveCountBucket
  guestsInside: LiveCountBucket
  staffInside: LiveCountBucket
  checkedInTotal: LiveCountBucket
  checkedOutTotal: LiveCountBucket
  unconfirmed: LiveCountBucket
  /** `occupancyMostlyInferred`, on the exact figures. Sent, read by nothing since SCRUM-1328. */
  mostlyInferred: boolean
  capacity: number | null
  overCapacity: boolean
  checkInRate10m: LiveCountBucket
  messagesPerMinute: number
  activeChatters30m: LiveCountBucket
  openFlags: number
  sentiment: { positive: LiveCountBucket; neutral: LiveCountBucket; negative: LiveCountBucket }
  /** The host's `moodRead`: under the floor the venue is shown no mood either. */
  moodRead: boolean
  /**
   * The complaint categories of the last 30 minutes, named without a count (`raisedCategories`, SCRUM-1500): a bucket
   * beside the negatives' narrowed a held one at its edges (negative 7, crowding "5-9": entry_queue 1 or 2).
   */
  raised: string[]
  alerts: LiveAlert[]
}

const MINUTE = 60 * 1000

export type LiveAlertKind =
  | "entry_backing_up"
  | "approaching_capacity"
  | "over_capacity"
  | "leaving_early"
  | "safety"
  | "mood_sliding"
  | "room_died"

export interface LiveAlert {
  kind: LiveAlertKind
  severity: "critical" | "warning"
  title: string
  body: string
}

/**
 * Derive alerts from a snapshot.
 *
 * The ones worth firing combine chat and check-in signal, because neither means
 * much alone: a check-in spike is just a popular act arriving, and complaints
 * about a queue are routine — together they are a door that has stopped moving.
 *
 * Pure so it can be tested without a database or a clock.
 */
/**
 * Above this share of the room unseen recently, the headcount is mostly
 * inference and should say so.
 *
 * Half, matching `departureQuality`'s line for the same judgement: below it the
 * gaps are a few people whose phones are asleep, above it the figure is being
 * carried by sessions nobody has confirmed.
 */
export const MOSTLY_INFERRED_SHARE = 0.5

/**
 * Is the headcount mostly inferred rather than observed?
 *
 * Nobody is removed from the room for going quiet — the client polls in the
 * foreground only, so a pocketed phone stops reporting within minutes and
 * timing that out would empty a full room.
 *
 * It used to grey the hero ("~", "roughly", "count unreliable") and hide its
 * over-capacity pill. The host's hero now shows the range itself (SCRUM-1328),
 * and capacity reads the high end always, so nothing renders this any more.
 * ponytail: it only fills `VenueLiveSnapshot.mostlyInferred`, kept because the
 * venue's payload shape may not change in that task; delete both together.
 */
export function occupancyMostlyInferred(snapshot: {
  inside: number
  unconfirmed: number
}): boolean {
  if (snapshot.inside <= 0) return false
  return snapshot.unconfirmed / snapshot.inside > MOSTLY_INFERRED_SHARE
}

export function deriveAlerts(
  snapshot: LiveFigures,
  opts: { scheduledEnd: Date; scheduledStart?: Date; now?: Date }
): LiveAlert[] {
  const alerts: LiveAlert[] = []
  const now = opts.now ?? new Date(snapshot.at)

  /*
   * Raised at all, not "3 or more": beside an entry_queue the host reads as "<5", a threshold on its exact count said
   * which side of 3 it was by firing (SCRUM-1494). A raised category is always listed, so this tells the host nothing
   * the screen does not; a venue's copy asks its own list (`forVenue`). The door's rate carries the signal.
   */
  const entryRaised = snapshot.categories.some((c) => c.category === "entry_queue")
  const safety = snapshot.categories.find((c) => c.category === "safety_conduct")?.count ?? 0

  // Category, not tone: a calmly-worded report is still a report.
  if (safety > 0) {
    alerts.push({
      kind: "safety",
      severity: "critical",
      title: "Safety",
      // No number: the alert is the point, and a count would undo `discloseCategories` (SCRUM-890).
      body: "Safety messages in chat. Routed to moderation regardless of sentiment.",
    })
  }

  if (
    snapshot.medianRate10m > 0 &&
    snapshot.checkInRate10m >= snapshot.medianRate10m * 2 &&
    entryRaised
  ) {
    alerts.push({
      kind: "entry_backing_up",
      severity: "warning",
      title: "Entry backing up",
      body: `Check-in rate ${snapshot.checkInRate10m}/10min (×${(snapshot.checkInRate10m / snapshot.medianRate10m).toFixed(1)} median) and entry-queue messages. Neither signal alone fires this.`,
    })
  }

  /*
   * Past capacity is a different alert from nearly-at-it, and it exists at all
   * only because check-in stopped refusing at the line — the geofence covers the
   * queue outside, so the hundred-and-first arrival is at the door rather than
   * turned away. The room being over its stated size is now observable, and it
   * is the crowd-safety moment this screen is for. Nothing is broken, so it is a
   * signal rather than an error, but it outranks "approaching".
   */
  if (snapshot.overCapacity && snapshot.capacity !== null) {
    alerts.push({
      kind: "over_capacity",
      severity: "critical",
      title: "Over stated capacity",
      body: `${snapshot.guestsInside} guests against capacity ${snapshot.capacity} — ${snapshot.guestsInside - snapshot.capacity} over. Staff aren’t counted toward fill; ${snapshot.inside} bodies are in the room.`,
    })
  } else if (snapshot.fillPct !== null && snapshot.fillPct >= 90) {
    alerts.push({
      kind: "approaching_capacity",
      severity: "warning",
      title: "Approaching capacity",
      body: `${snapshot.guestsInside} guests of ${snapshot.capacity} — ${Math.round(snapshot.fillPct)}%.`,
    })
  }

  // Only meaningful before the event is due to end; afterwards leaving is what
  // people are supposed to be doing.
  const minutesToEnd = (opts.scheduledEnd.getTime() - now.getTime()) / MINUTE
  if (minutesToEnd > 30 && snapshot.checkedInTotal > 0) {
    const leftShare = snapshot.checkedOutTotal / snapshot.checkedInTotal
    if (leftShare >= 0.25) {
      alerts.push({
        kind: "leaving_early",
        severity: "warning",
        title: "Leaving early",
        body: `${snapshot.checkedOutTotal} of ${snapshot.checkedInTotal} have checked out with ${Math.round(minutesToEnd)} minutes still to run.`,
      })
    }
  }

  // Decided and told on the disclosed figures (D-012): a band's midpoint, as the bar draws it, so the alert firing or
  // its words never narrow a held-back count the screen does not.
  const { positive, neutral, negative } = snapshot.sentiment
  if (moodSliding(snapshot.moodRead, positive, neutral, midpoint(negative))) {
    alerts.push({
      kind: "mood_sliding",
      severity: "warning",
      title: "Mood sliding",
      body: `${countText(negative)} of ${countText(plus(negative, positive + neutral))} classified messages in the last 30 minutes are negative.`,
    })
  }

  /*
   * A full room that has stopped talking.
   *
   * This kind was declared and never emitted — the one alert about the actual
   * product failing rather than the venue. People came, they are still here, and
   * the networking the whole thing exists for is not happening.
   *
   * Three guards against crying wolf, because a quiet room is usually just a
   * quiet moment:
   *
   *   - **Thirty minutes in.** Arrivals do not chat immediately; firing at doors
   *     would be an alert on every event ever held. Without a start time the
   *     rule cannot know that, so it does not fire at all.
   *   - **Ten people.** Three people not talking is three people, not a signal.
   *   - **Nobody at all in half an hour.** Not "quieter than usual" — silent.
   *     `activeChatters30m` is distinct senders, so one person talking to
   *     themselves is still enough to say the room is alive.
   *
   * And not once the event is nearly over, where a room winding down is what is
   * supposed to happen.
   */
  const minutesSinceStart = opts.scheduledStart
    ? (now.getTime() - opts.scheduledStart.getTime()) / MINUTE
    : null
  if (
    minutesSinceStart !== null &&
    minutesSinceStart >= 30 &&
    minutesToEnd > 30 &&
    snapshot.inside >= 10 &&
    snapshot.activeChatters30m === 0 &&
    snapshot.messagesPerMinute === 0
  ) {
    alerts.push({
      kind: "room_died",
      severity: "warning",
      title: "Room has gone quiet",
      body: `${snapshot.inside} people inside and nobody has posted in 30 minutes. The chatroom is the introduction — a silent room means it isn’t happening.`,
    })
  }

  return alerts
}

/**
 * Each alert as a venue reads it: the condition, and no figure. The bodies above
 * carry the counts ("3 of 12 have checked out"); a venue gets the same alert,
 * decided on the same numbers, without them. Also applied to the logged
 * issues, whose bodies are these alerts' bodies written down.
 *
 * Two are not sent at all (null). Each fires at an exact count against a line
 * the venue can work out -- nine-tenths of a stated capacity, a quarter of the
 * arrivals -- so the moment it flips says how many, to the person. Over
 * capacity flips the same way and is sent anyway: the building's safety is
 * the venue's to keep. The rest turn on messages the venue moderates, on a
 * baseline it is never shown, or at ten inside, where the range already
 * changes.
 */
const FOR_THE_VENUE: Record<LiveAlertKind, string | null> = {
  safety: "Safety messages in chat. Routed to moderation regardless of sentiment.",
  entry_backing_up: "Arrivals well above tonight’s usual pace, with entry-queue complaints in chat.",
  over_capacity: "More guests than the event’s stated capacity.",
  approaching_capacity: null,
  leaving_early: null,
  mood_sliding: "Most of the recent classified messages are negative.",
  room_died: "A busy room where nobody has posted in 30 minutes.",
}

/**
 * Alerts, or logged issues, as a venue is sent them. An unknown kind is not sent. The entry alert says entry-queue
 * complaints were raised, so it goes only with entry_queue among the names the venue is given (`raised`): where none
 * is named, the name would pin a held count (`raisedCategories`, SCRUM-1494).
 */
export function alertsForVenue<T extends { kind: string; body: string }>(alerts: readonly T[], raised: readonly string[]): T[] {
  return alerts.flatMap((alert) => {
    const body = FOR_THE_VENUE[alert.kind as LiveAlertKind]
    if (alert.kind === "entry_backing_up" && !raised.includes("entry_queue")) return []
    return body ? [{ ...alert, body }] : []
  })
}

/** The mood alert's rule, only over the floor (`moodRead`, D-066): a threshold on a handful of messages is noise, not a mood. */
function moodSliding(moodRead: boolean, positive: number, neutral: number, negative: number): boolean {
  return moodRead && negative / (positive + neutral + negative) >= 0.4
}

/**
 * The host's alerts with the mood alert decided again on the window's exact negatives, for a venue: decided on the
 * band's middle, whether it fired moved with where the held count sat in the band, and beside the exact negatives the
 * venue reads that narrowed it (SCRUM-1500). The venue's body names no figure (`FOR_THE_VENUE`).
 */
function withVenueMood(s: LiveSnapshot, negatives: number): LiveAlert[] {
  const rest = s.alerts.filter((a) => a.kind !== "mood_sliding")
  if (!moodSliding(s.moodRead, s.sentiment.positive, s.sentiment.neutral, negatives)) return rest
  return [...rest, { kind: "mood_sliding", severity: "warning", title: "Mood sliding", body: "" }]
}

/**
 * The host's snapshot as a venue may see it.
 *
 * Field by field rather than a spread, so a figure added to `LiveFigures` later
 * reaches a venue only when somebody writes it in here.
 */
export function forVenue(
  s: LiveSnapshot,
  /** The window's exact negatives (`readLiveSnapshot`), never the host's band: see `negatives` there. */
  negatives: number
): VenueLiveSnapshot {
  const raised = raisedCategories(s.categories, negatives)
  return {
    view: "venue",
    eventId: s.eventId,
    at: s.at,
    inside: liveCountBucket(s.inside),
    guestsInside: liveCountBucket(s.guestsInside),
    staffInside: liveCountBucket(s.staffInside),
    checkedInTotal: liveCountBucket(s.checkedInTotal),
    checkedOutTotal: liveCountBucket(s.checkedOutTotal),
    unconfirmed: liveCountBucket(s.unconfirmed),
    mostlyInferred: occupancyMostlyInferred(s),
    capacity: s.capacity,
    overCapacity: s.overCapacity,
    checkInRate10m: liveCountBucket(s.checkInRate10m),
    messagesPerMinute: s.messagesPerMinute,
    activeChatters30m: liveCountBucket(s.activeChatters30m),
    openFlags: s.openFlags,
    sentiment: {
      positive: liveCountBucket(s.sentiment.positive),
      neutral: liveCountBucket(s.sentiment.neutral),
      negative: liveCountBucket(negatives),
    },
    moodRead: s.moodRead,
    raised,
    alerts: alertsForVenue(withVenueMood(s, negatives), raised),
  }
}
