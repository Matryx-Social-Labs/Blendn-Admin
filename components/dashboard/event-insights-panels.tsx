import Link from "next/link"
import { IconLock } from "@tabler/icons-react"

import { Panel } from "@/components/dashboard/kit"
import { TalkingAbout } from "@/components/dashboard/talking-about"
import { countLabel as count, formatNumber, splitShares } from "@/lib/dashboard-format"
import { eventClock } from "@/lib/event-phase"
import type { EventInsights, Stage } from "@/lib/event-insights"
import { MIN_CELL, type FewCount } from "@/lib/disclosure"
import { MOOD_MIN_MESSAGES, MOOD_MIN_PEOPLE, type FeedbackDigest } from "@/lib/feedback-digest"
import { cn } from "@/lib/utils"

/*
 * Post A (SCRUM-1051, mockup post-A-did-people-meet.png): the Overview's "Did
 * people meet" funnel, then the night's mood, the Lobby and Tonight's question
 * side by side. Every figure arrives disclosed (lib/event-insights.ts); this
 * file only prints it, and never a number the server did not send.
 */


const WAYS = [
  { key: "waves", one: "mutual wave", many: "mutual waves" },
  { key: "lobby", one: "Lobby ask accepted", many: "Lobby asks accepted" },
  { key: "requests", one: "request", many: "requests" },
] as const

export function DidPeopleMeetPanel({ insights }: { insights: EventInsights }) {
  const { attendees, funnel } = insights
  return (
    <Panel title="Did people meet" action={<span className="shrink-0 text-[0.75rem] text-faint-foreground">counted once per pair</span>} bodyClassName="gap-2.5 pt-3">
      {funnel.held ? (
        <p className="max-w-[60ch] text-[0.8125rem] text-muted-foreground">
          {attendees === 0
            ? "Nobody checked in, so there was nobody to meet."
            : `Held back until ${funnel.floor} people have attended. With ${formatNumber(attendees)}, who met whom is plain to anyone who was there.`}
        </p>
      ) : (
        <>
          <dl className="flex flex-col gap-2">
            <FunnelRow label="Came" stage={{ count: attendees, pct: 100 }} whole />
            <FunnelRow label="Reached out" stage={funnel.reachedOut} />
            <FunnelRow label="Met someone" stage={funnel.met} />
            <FunnelRow label="Kept talking" stage={funnel.keptTalking} />
          </dl>
          <p className="text-[0.78rem] leading-relaxed text-muted-foreground">
            {funnel.connections === 0 ? (
              "No connections: a pair counts once both say yes."
            ) : (
              <>
                {count(funnel.connections)} connection{funnel.connections === 1 ? "" : "s"}
                {funnel.byWay
                  ? ` — ${WAYS.filter((w) => funnel.byWay![w.key] !== 0)
                      .map((w) => `${count(funnel.byWay![w.key])} ${funnel.byWay![w.key] === 1 ? w.one : w.many}`)
                      .join(" · ")}`
                  : " (how they met was not recorded for this night)"}
                .{funnel.perAttendee !== null ? ` ${funnel.perAttendee} per person.` : null}{" "}
                {/* The published benchmark, stated rather than implied. */}
                {funnel.met.pct >= 50
                  ? "Above the 50% point where a networking format is considered to be working."
                  : "Formats are generally considered to be working once met someone passes 50%."}
              </>
            )}
          </p>
        </>
      )}
    </Panel>
  )
}

function FunnelRow({ label, stage, whole }: { label: string; stage: Stage | null | "not_recorded"; whole?: boolean }) {
  const shown = stage !== null && stage !== "not_recorded"
  const text =
    stage === "not_recorded"
      ? "not recorded for this night"
      : stage === null
        ? "held back"
        : whole
          ? formatNumber(stage.count)
          : `${formatNumber(stage.count)} · ${stage.pct}%`
  const labelClass = "absolute inset-y-0 left-2.5 flex items-center whitespace-nowrap text-[0.8125rem] tabular-nums"
  return (
    <div className="grid grid-cols-[5.75rem_minmax(0,1fr)] items-center gap-3 @xl/main:grid-cols-[8.5rem_minmax(0,1fr)]">
      <dt className="text-right text-[0.8125rem] text-muted-foreground">{label}</dt>
      <dd className="relative h-7 overflow-hidden rounded bg-surface-raised">
        {/* Light on the track; the fill draws over it with the same words in dark, clipped to its width, so the figure reads at any width. */}
        <span className={cn(labelClass, shown ? "font-bold text-foreground" : "text-faint-foreground")}>{text}</span>
        {shown ? (
          <div className="absolute inset-y-0 left-0 overflow-hidden rounded bg-primary" style={{ width: `${stage.pct}%` }} aria-hidden>
            <span className={cn(labelClass, "font-bold text-primary-foreground")}>{text}</span>
          </div>
        ) : null}
      </dd>
    </div>
  )
}

/**
 * Under the floor (D-066) the mood panel says it cannot read one, with what the host already sees: the total as
 * disclosed and who wrote (a few under five; left out when unknown). A venue is given no writers.
 */
export function TooFewToRead({ total, writers, windowOpen }: { total: FeedbackDigest["total"]; writers: FewCount | null; windowOpen: boolean }) {
  const people = writers === null ? "" : ` from ${writers === "few" ? `fewer than ${MIN_CELL}` : formatNumber(writers)} ${writers === 1 ? "person" : "people"}`
  return (
    <div className="flex flex-col gap-1">
      <h3 className="text-[0.8125rem] font-bold">{windowOpen ? "Too few messages to read the mood" : "Too few messages to read the mood yet"}</h3>
      <p className="max-w-[60ch] text-[0.8125rem] text-muted-foreground">
        {`${count(total)} message${total === 1 ? "" : "s"}${people}. A mood needs ${MOOD_MIN_MESSAGES} messages from ${MOOD_MIN_PEOPLE} people.`}
      </p>
    </div>
  )
}

/**
 * What was true at the night beside its mood (D-066), each figure as disclosed: people writing, mutual waves (the Feedback
 * tab's, as the Overview's funnel tells them; the Overview has them in "Did people meet"), and poll votes. A one-sided
 * wave is never counted (lib/connection-metrics.ts).
 */
export function ActivityFigures({ activity, mutualWaves }: { activity: NonNullable<FeedbackDigest["activity"]>; mutualWaves?: string }) {
  const figures = [
    activity.writers === null ? null : { label: "People writing", value: count(activity.writers), hint: "in the room chat" },
    mutualWaves === undefined ? null : { label: "Mutual waves", value: mutualWaves, hint: "both waved" },
    activity.pollVotes === null ? null : { label: "Poll votes", value: count(activity.pollVotes), hint: "on polls with results out" },
  ].filter((f) => f !== null)
  if (figures.length === 0) return null
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border pt-3 @xl/main:grid-cols-3">
      {figures.map((f) => (
        <Figure key={f.label} {...f} />
      ))}
    </div>
  )
}

/** Mutual waves as the Overview's funnel tells them: held under its floor, left out for a night that did not record them. */
export const mutualWavesShown = (funnel: EventInsights["funnel"]): string | undefined =>
  funnel.held ? "held back" : funnel.byWay ? count(funnel.byWay.waves) : undefined

/** The night's mood, from the Feedback digest; the quotes stay on Feedback. */
export function NightMoodPanel({
  mood,
  live,
  eventId,
}: {
  mood: Pick<FeedbackDigest, "counts" | "total" | "categories" | "topics" | "moodRead" | "windowOpen" | "activity">
  live: boolean
  eventId: string
}) {
  const { positive, neutral, negative } = mood.counts
  const total = mood.total
  const top = mood.categories[0]
  const shares = splitShares([positive, neutral, negative])
  return (
    <Panel
      title={live ? "Mood — so far" : "Mood — whole night"}
      // The count as the hint, which drops under the title when both do not fit: as the action it squeezed the title to
      // "Mood — whole …" beside a band ("57–61 classified msgs", SCRUM-1441).
      hint={`${count(total)} classified msg${total === 1 ? "" : "s"}`}
      bodyClassName="gap-2.5 pt-3"
    >
      {total === 0 ? (
        <p className="text-[0.78rem] text-muted-foreground">Nothing in the room chat was classified.</p>
      ) : !mood.moodRead ? (
        <TooFewToRead total={total} writers={mood.activity?.writers ?? null} windowOpen={mood.windowOpen} />
      ) : (
        <>
          {shares ? (
            <div className="flex h-2 overflow-hidden rounded-full bg-surface-raised" aria-hidden>
              <div className="bg-success" style={{ width: `${shares[0]}%` }} />
              <div className="bg-border-strong" style={{ width: `${shares[1]}%` }} />
              <div className="bg-destructive" style={{ width: `${shares[2]}%` }} />
            </div>
          ) : null}
          <p className="text-[0.78rem] tabular-nums text-muted-foreground">
            {count(positive)} positive · {count(neutral)} neutral · <span className="whitespace-nowrap">{count(negative)} negative</span>
          </p>
        </>
      )}
      {mood.activity ? <ActivityFigures activity={mood.activity} /> : null}
      {/* What the room liked is a reading of its mood: none under the floor. */}
      {mood.moodRead ? <TalkingAbout topics={mood.topics} /> : null}
      <p className="text-[0.78rem] text-muted-foreground">
        {top ? `Top complaint: ${top.category.replaceAll("_", " ")}${top.count !== null ? ` (${formatNumber(top.count)})` : ""}. ` : "No complaints classified. "}
        {live ? (
          "Quotes come to Feedback after the end."
        ) : (
          <Link href={`/dashboard/events/${eventId}/feedback`} className="underline underline-offset-[3px]">
            Quotes in Feedback
          </Link>
        )}
      </p>
    </Panel>
  )
}

function Figure({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[0.75rem] font-medium uppercase tracking-[0.06em] text-muted-foreground">{label}</span>
      <span className="text-[1.625rem] font-bold leading-[1.1] tabular-nums">{value}</span>
      <span className="text-[0.75rem] text-faint-foreground">{hint}</span>
    </div>
  )
}

export function LobbyCountsPanel({ lobby, pinnedSince, timezone }: { lobby: EventInsights["lobby"]; pinnedSince: string | null; timezone: string }) {
  const kinds = (
    [
      [lobby.offer, "offering"],
      [lobby.seeking, "looking for"],
      [lobby.chat, "just saying"],
    ] as const
  ).filter(([c]) => c !== 0)
  return (
    <Panel title="Lobby" action={<span className="shrink-0 text-[0.75rem] text-faint-foreground">counts only</span>} bodyClassName="gap-3 pt-3">
      <div className="grid grid-cols-2 gap-x-6">
        <Figure label="Posts" value={count(lobby.posts)} hint={kinds.length ? kinds.map(([c, l]) => `${count(c)} ${l}`).join(" · ") : "nobody posted"} />
        <Figure
          label="Asks"
          value={count(lobby.asks)}
          hint={lobby.asks === 0 ? "nobody asked" : lobby.accepted === null ? "accepted held back" : `${formatNumber(lobby.accepted)} accepted`}
        />
      </div>
      {pinnedSince ? (
        <p className="text-[0.75rem] text-muted-foreground">Your pinned note was up from {eventClock(timezone).time(new Date(pinnedSince))}.</p>
      ) : null}
    </Panel>
  )
}

const INTENTS = [
  ["hire", "hire"],
  ["find_work", "find work"],
  ["build", "build"],
  ["learn", "learn"],
] as const

export function TonightCountsPanel({ tonight, attendees }: Pick<EventInsights, "tonight" | "attendees">) {
  const answered = tonight?.answered
  return (
    <Panel title="Tonight’s question" action={<span className="shrink-0 text-[0.75rem] text-faint-foreground">never the answers</span>} bodyClassName="gap-3 pt-3">
      <div>
        <Figure
          label="Answered"
          value={answered === undefined ? "—" : answered === "nearly_all" ? "nearly all" : count(answered)}
          hint={
            answered === undefined
              ? "no question asked"
              : tonight?.pct !== null && tonight?.pct !== undefined
                ? `of ${formatNumber(attendees)} · ${tonight.pct}%`
                : `of ${formatNumber(attendees)}`
          }
        />
      </div>
      <p className="text-[0.75rem] text-muted-foreground">
        {tonight?.workIntent
          ? `Here to: ${INTENTS.map(([k, l]) => `${l} ${count(tonight.workIntent!.parts[k])}`).join(" · ")}`
          : "“Here to” mix shows on work-lens events."}
      </p>
    </Panel>
  )
}

/**
 * The night's crews (S8, crews board 07-hosts A): did groups come, when were
 * most of them here, and did they come back. Counts only, never a crew.
 */
export function NightCrewsPanel({ crews, attendees, timezone, run }: Pick<EventInsights, "crews" | "attendees"> & { timezone: string; run: boolean }) {
  return (
    <Panel title="Crews" action={<span className="shrink-0 text-[0.75rem] text-faint-foreground">counts only, never a crew</span>} bodyClassName="pt-3">
      {crews === "not_recorded" ? (
        <p className="text-[0.78rem] text-muted-foreground">Not recorded for this night.</p>
      ) : crews.came === 0 ? (
        <p className="text-[0.78rem] text-muted-foreground">No crew came: two or more of its members have to check in.</p>
      ) : (
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 @3xl/main:grid-cols-4">
          <Figure
            label="Came as a crew"
            value={crews.pct !== null ? `${crews.pct}%` : crews.people === "nearly_all" ? "nearly all" : count(crews.people)}
            hint={
              crews.people === "nearly_all"
                ? `of ${formatNumber(attendees)} people, ${crewCount(crews.came)}`
                : crews.people === "few"
                  ? `of ${formatNumber(attendees)} people`
                  : `${formatNumber(crews.people)} of ${formatNumber(attendees)} people, ${crewCount(crews.came)}`
            }
          />
          <Figure label="Peak crews" {...peakFigure(crews.peak, timezone, run)} />
          <Figure label="Crews back again" {...backFigure(crews.back)} />
          <Figure
            label="Mixes made"
            value={crews.mixes === "not_recorded" ? "—" : count(crews.mixes)}
            hint={crews.mixes === "not_recorded" ? "not recorded for this night" : "crew met crew, or one more"}
          />
        </div>
      )}
    </Panel>
  )
}

type Crews = Exclude<EventInsights["crews"], "not_recorded">

const crewCount = (came: Crews["came"]) => `${count(came)} crew${came === 1 ? "" : "s"}`

function peakFigure(peak: Crews["peak"], timezone: string, run: boolean): { value: string; hint: string } {
  if (peak === "not_recorded") return { value: "—", hint: "not recorded for this night" }
  if (peak === null) return { value: "0", hint: "never two members at once" }
  if (peak.at === null) return { value: count(peak.crews), hint: "at once" }
  const clock = eventClock(timezone)
  const at = new Date(peak.at)
  return { value: count(peak.crews), hint: run ? `on ${clock.day(at)} at ${clock.time(at)}` : `at ${clock.time(at)}` }
}

function backFigure(back: Crews["back"]): { value: string; hint: string } {
  if (back === "not_recorded") return { value: "—", hint: "not recorded for this night" }
  if (back === null) return { value: "—", hint: "no earlier nights to compare" }
  return { value: back === "nearly_all" ? "nearly all" : count(back), hint: "at one of your nights before" }
}

export function AggregatesNote() {
  return (
    <p className="flex items-center gap-1.5 text-[0.75rem] text-faint-foreground">
      <IconLock aria-hidden className="size-3.5 shrink-0" />
      Aggregates only. Counts under 5 people are held back; connections wait for 8 people. No names, no ids, no answers.
    </p>
  )
}
