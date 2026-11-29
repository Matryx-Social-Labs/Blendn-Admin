import { redirect } from "next/navigation"
import { IconMessages } from "@tabler/icons-react"

import { EventHeader } from "@/components/dashboard/event-header"
import { Panel } from "@/components/dashboard/kit"
import { RATING_BATCH } from "@/lib/disclosure"
import { eventInsights } from "@/lib/event-insights"
import { loadEventPage } from "@/lib/event-page"
import { buildFeedbackDigest, QUOTES_PER_PAGE } from "@/lib/feedback-digest"

import { eventTabsFor } from "../event-tabs"

import { eventTitleFor } from "@/lib/dashboard-record-titles"
import { countLabel, splitShares } from "@/lib/dashboard-format"

import { CategoryBars, RaisedList } from "@/components/dashboard/charts"
import { ActivityFigures, TooFewToRead } from "@/components/dashboard/event-insights-panels"
import { EmptyState, RatingBars } from "@/components/dashboard/primitives"

import { FeedbackFeed } from "./feedback-feed"
import { eventClock } from "@/lib/event-phase"

export const dynamic = "force-dynamic"

function hoursUntil(iso: string) {
  return Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / (60 * 60 * 1000)))
}

/**
 * What a host reads the morning after.
 *
 * The premise: instead of emailing a survey nobody fills in, the chatroom stays
 * open after the event and catches people while they are still outside the
 * venue with an opinion. This is where that lands.
 */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const name = await eventTitleFor((await params).id)
  return { title: name ? `Feedback · ${name}` : "Feedback" }
}

export default async function FeedbackPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ quotes?: string | string[] }>
}) {
  const { id } = await params
  // Which page of quotes; the builder clamps whatever this says to the pages there are.
  const quotes = (await searchParams)?.quotes
  const quotesPage = Number.parseInt(Array.isArray(quotes) ? quotes[0] : (quotes ?? "1"), 10)
  /*
   * The same door as every route under an event: a missing event is a 404, an
   * event this person may not operate sends them to the events list
   * (`loadEventPage`, tested in `event-feedback-page.test.tsx`).
   */
  const data = await loadEventPage(id)
  const { event, permissions } = data
  // A tab only once the event is over (a venue day too, in the venue view); the URL is
  // not a way round that.
  const offered = eventTabsFor(event.start_time.toISOString(), event.end_time.toISOString(), {
    canOperate: permissions.canOperate,
    canEdit: permissions.canEdit,
    canViewAttendees: permissions.canViewAttendees,
    kind: event.kind,
    status: event.status,
    ticketing: data.ticketing,
  }).some((t) => t.key === "feedback")
  if (!offered) redirect(`/dashboard/events/${event.id}`)
  // Built from the event the loader read: one read, not two. A venue sees
  // every count of people held back under the floor.
  const digest = await buildFeedbackDigest(event, permissions.canEdit ? "host" : "venue", quotesPage)
  // Mutual waves beside the mood, as the Overview's funnel tells them (held under its floor); a host's only.
  const funnel = digest.activity ? (await eventInsights(event.id)).funnel : null
  const mutualWaves = !funnel ? undefined : funnel.held ? "held back" : funnel.byWay ? countLabel(funnel.byWay.waves) : undefined

  // A venue's split is the "Nights here" row's (`moodSplit`): a few in words, a held total as its floor.
  const total = digest.total
  const { positive, neutral, negative } = digest.counts
  const shares = splitShares([positive, neutral, negative])
  const topIssue = digest.categories[0]

  const ended = eventClock(digest.timezone).format(new Date(digest.endedAt), {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  })
  const window = digest.windowOpen
    ? `feedback window closes in ${hoursUntil(digest.windowClosesAt)}h`
    : "feedback window closed"
  const { ratingCount } = digest

  /* Stars only when somebody gave one. Five empty bars under "No ratings" is a
     chart of nothing. They stand apart from the messages: a night with ratings
     and nothing classified still shows them (SCRUM-993). */
  const stars =
    ratingCount === null || ratingCount > 0 ? (
      <Panel
        title="Stars"
        hint={
          ratingCount === null
            ? "fewer than five ratings"
            : `${digest.averageRating === null ? "" : `${digest.averageRating} · `}${ratingCount} rating${ratingCount === 1 ? "" : "s"}`
        }
      >
        {/* Withheld under five raters: each score is somebody's (SCRUM-437). */}
        {digest.averageRating === null ? (
          <p className="text-[0.8125rem] text-muted-foreground">Not enough ratings yet.</p>
        ) : (
          <>
            <RatingBars counts={digest.ratings} />
            <p className="text-[0.75rem] text-faint-foreground">Stars say how much; the messages say what.</p>
            {digest.ratingsTowardNextUpdate === null ? null : (
              <BatchMeter
                pending={digest.ratingsTowardNextUpdate}
                published={(ratingCount ?? 0) - digest.ratingsTowardNextUpdate}
              />
            )}
          </>
        )}
      </Panel>
    ) : null

  return (
    <div className="flex flex-col gap-5">
      {/* Owned header (`OWNED_HEADERS`): the event's own, with its tabs. */}
      <EventHeader data={data} active="feedback" />
      <p className="text-[0.8125rem] text-muted-foreground">
        {`${digest.ended ? "Ended" : "Ends"} ${ended} · ${window}${
          total === 0 ? "" : ` · ${countLabel(total)} message${total === 1 ? "" : "s"}`
        }`}
      </p>

      {total === 0 ? (
        <>
          <EmptyState
            icon={<IconMessages />}
            title={
              digest.windowOpen
                ? "Nothing yet — the window is open"
                : stars
                  ? "No messages were classified"
                  : "No feedback was captured"
            }
            description={
              digest.windowOpen
                ? "What people say while still outside the venue lands here, labelled positive, negative or neutral and by what it was about."
                : "The chat window closed without anything being classified."
            }
          />
          {stars ? <div className="max-w-xl">{stars}</div> : null}
        </>
      ) : (
        <>
          {/*
            The split is the hero, and it is the only colour on the screen —
            a full-width bar above everything, because "was it good" is the
            question, and this answers it before a single word is read.
          */}
          <Panel bodyClassName="gap-2.5">
            {/* Under the floor (D-066) no bar and no mood: the line says so, with what the host already sees. */}
            {!digest.moodRead ? (
              <TooFewToRead total={total} writers={digest.activity?.writers ?? null} windowOpen={digest.windowOpen} />
            ) : (
              <>
                {shares ? (
                  <div className="flex h-3 overflow-hidden rounded-full bg-surface-raised">
                    <div className="bg-success" style={{ width: `${shares[0]}%` }} />
                    <div className="bg-border-strong" style={{ width: `${shares[1]}%` }} />
                    <div className="bg-destructive" style={{ width: `${shares[2]}%` }} />
                  </div>
                ) : null}
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[0.8125rem] text-muted-foreground">
                  <span>
                    <b className="font-bold tabular-nums text-success">{countLabel(positive)}</b> positive
                  </span>
                  <span>
                    <b className="font-bold tabular-nums text-foreground">{countLabel(neutral)}</b> neutral
                  </span>
                  <span>
                    {/* A band ("23–27", D-012) never breaks at its dash. */}
                    <b className="whitespace-nowrap font-bold tabular-nums text-destructive">{countLabel(negative)}</b>{" "}
                    negative
                  </span>
                </div>
                {/* The takeaway, stated rather than left to be inferred from a
                    chart — the point of classifying by category at all. */}
                <p className="max-w-[60ch] text-[0.8125rem] leading-relaxed text-muted-foreground">
                  {negative === "few" ? (
                    "Fewer than five messages were negative, so how many is held back: in a room this size it could point at somebody."
                  ) : negative === 0 ? (
                    "Nothing negative was classified. Read the messages anyway — the classifier is cautious, not omniscient."
                  ) : digest.view === "venue" ? (
                    /* No "N of M" for a venue: a category's count beside its exact negatives gives a held one back (SCRUM-1500). */
                    digest.raised.length > 0 ? (
                      "The negatives are the takeaway. What they were about is listed; read them where they were said, in the Room chat you moderate."
                    ) : (
                      "The negatives are the takeaway. Read them where they were said, in the Room chat you moderate."
                    )
                  ) : topIssue?.suppressed ? (
                    /* Below the disclosure floor the count is null and the quotes
                       are held back too, so "<5 of 1 … read them" would promise a
                       read the page cannot give. Name the category; that is what
                       is disclosed. */
                    <>
                      The negatives are the takeaway. Fewer than five people raised them, so the
                      category is listed —{" "}
                      <b className="font-medium text-foreground">{topIssue.category.replace(/_/g, " ")}</b>
                      {" "}— and the messages are held back until more people say the same thing.
                    </>
                  ) : topIssue ? (
                    <>
                      The negatives are the takeaway, and{" "}
                      <b className="whitespace-nowrap font-medium text-foreground">
                        {topIssue.count} of {countLabel(negative)}
                      </b>{" "}
                      are about{" "}
                      <b className="font-medium text-foreground">{topIssue.category.replace(/_/g, " ")}</b>.
                      With this few, read them — they are short.
                    </>
                  ) : (
                    "Negatives were recorded without a clear category. Read them directly."
                  )}
                </p>
              </>
            )}
            {digest.activity ? <ActivityFigures activity={digest.activity} mutualWaves={mutualWaves} /> : null}
          </Panel>

          <div className="grid gap-5 @4xl/main:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @4xl/main:items-start">
            {digest.view === "venue" ? (
              <Panel title="What people said">
                <p className="text-[0.8125rem] leading-5 text-muted-foreground">
                  The labelled messages are the organizer&apos;s digest. You read what was said where it was said, in
                  the Room chat you moderate.
                </p>
              </Panel>
            ) : (
              <Panel title="What people said" hint="tap a label to correct it — the classifier misses sarcasm">
                <FeedbackFeed
                  total={total}
                  messages={digest.messages}
                  messagesTotal={digest.messagesTotal}
                  page={digest.messagesPage}
                  pageSize={QUOTES_PER_PAGE}
                  timezone={digest.timezone}
                />
              </Panel>
            )}

            <div className="flex flex-col gap-5">
              {digest.view === "venue" && digest.raised.length > 0 ? (
                <Panel title="What went wrong" hint="negative + safety messages">
                  <RaisedList categories={digest.raised} />
                </Panel>
              ) : null}

              {digest.categories.length > 0 ? (
                <Panel>
                  <CategoryBars
                    title="What went wrong"
                    hint="negative + safety messages"
                    data={digest.categories}
                  />
                </Panel>
              ) : null}

              {stars}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/** How close the bars are to moving: they update every `RATING_BATCH` ratings so no one's score shows (SCRUM-472). */
function BatchMeter({ pending, published }: { pending: number; published: number }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="text-[0.75rem] text-faint-foreground">
        {pending > 0 ? `From the first ${published}. ` : ""}The bars move every {RATING_BATCH} ratings, so no one&apos;s score shows.
      </p>
      <span className="flex shrink-0 gap-[3px]" aria-hidden="true">
        {Array.from({ length: RATING_BATCH }, (_, i) => (
          <i key={i} className={i < pending ? "h-1 w-[18px] rounded-sm bg-muted-foreground" : "h-1 w-[18px] rounded-sm bg-surface-raised"} />
        ))}
      </span>
    </div>
  )
}
