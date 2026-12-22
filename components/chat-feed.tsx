"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import {
  IconTrash,
  IconBan,
  IconRefresh,
  IconUser,
  IconVolume3,
  IconChevronDown,
  IconChevronRight,
  IconAlertTriangle,
  IconShieldCheck,
  IconSpeakerphone,
} from "@tabler/icons-react"
import { refusalText } from "@/lib/refusal"

// ── Types ─────────────────────────────────────────────────────────────────────

interface ChatMessage {
  id: string
  content: string
  type: string
  kind: "user" | "announcement" | "poll" | "sponsored"
  createdAt: string
  user: {
    id: string
    anonymousName: string | null
    /*
     * Present only for app_admin — the API omits real identity for organisers
     * and venue owners so event chat stays genuinely pseudonymous. Optional
     * here rather than `string | null` so that rendering `user.name` without
     * checking the role fails to typecheck instead of silently showing a blank
     * to hosts and the real name to admins.
     */
    name?: string | null
    email?: string
    image?: string | null
  }
}

interface Violation {
  source: string
  categories: Record<string, number>
  confidence: number
  autoAction: string | null
  createdAt: string
  messageContent: string | null
}

interface ChatMember {
  userId: string
  anonymousName: string | null
  /** `admin` is the host, or a colleague, holding the room. */
  role: string
  status: string
  bannedAt: string | null
  /** The side that made the ban, never a person: "the organizer", "the venue" or "Blend'n staff". */
  bannedBy: string | null
  mutedAt: string | null
  violationCount: number
  recentViolations: Violation[]
}

interface ChatFeedData {
  chatGroupId: string
  pendingFlags: number
  /** Members in the room now: the header's number, whichever slice of the roster `members` is. */
  /** A label ("Under 5") for a venue owner, who reads rooms as ranges. */
  activeCount: number | string
  messages: ChatMessage[]
  members: ChatMember[]
}

/**
 * A light poll's members onto the roster already held. The poll carries every
 * restricted member and the authors of the messages shown, so a held member who
 * was restricted and is not in it is no longer restricted; the rest of the
 * roster stays as the last full read had it.
 */
function mergeMembers(held: ChatMember[], polled: ChatMember[]): ChatMember[] {
  const fresh = new Map(polled.map((m) => [m.userId, m]))
  const kept = held.map(
    (m) =>
      fresh.get(m.userId) ??
      (m.status === "banned" || m.status === "muted" ? { ...m, status: "active", bannedAt: null, mutedAt: null } : m)
  )
  const heldIds = new Set(held.map((m) => m.userId))
  return [...kept, ...polled.filter((m) => !heldIds.has(m.userId))]
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const SOURCE_LABELS: Record<string, string> = {
  auto_keyword: "Keyword",
  auto_text: "AI Text",
  auto_image: "AI Image",
  auto_spam: "Spam",
  user_report: "Report",
  manual: "Manual",
}

// One neutral treatment for every source. Six palette hues (red, blue,
// purple, yellow, orange, grey) were six colours with no meaning beyond
// "different"; the source name is the information.
const SOURCE_COLORS: Record<string, string> = {
  auto_keyword: "border-border text-muted-foreground",
  auto_text: "border-border text-muted-foreground",
  auto_image: "border-border text-muted-foreground",
  auto_spam: "border-border text-muted-foreground",
  user_report: "border-warning/40 text-warning",
  manual: "border-border text-muted-foreground",
}

function topCategory(categories: Record<string, number>): string | null {
  let top: string | null = null
  let max = 0
  for (const [key, val] of Object.entries(categories)) {
    if (val > max) {
      max = val
      top = key
    }
  }
  return top
}

// ── Component ─────────────────────────────────────────────────────────────────

interface ChatFeedProps {
  eventId: string
}

export function ChatFeed({ eventId }: ChatFeedProps) {
  const [data, setData] = useState<ChatFeedData | null>(null)
  const [loading, setLoading] = useState(true)
  /*
   * Whether the last load failed, as distinct from having nothing to show.
   *
   * Without this a 403 rendered as "No chatroom for this event yet." — a
   * failure explained as an absence, and the wrong absence at that. An
   * organiser who had lost access to a room was told the room did not exist.
   */
  const [failed, setFailed] = useState(false)
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<"messages" | "members">("messages")
  const [expandedUser, setExpandedUser] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const isFirstLoad = useRef(true)
  // The mount fetch, the 5s poll and the Refresh button can all be in flight
  // at once. A slow older response must not land after a newer one and put
  // a stale pending-flag count or ban state back on screen.
  const requestSeq = useRef(0)

  // The poll reads the tab as it is when it fires, without restarting the timer.
  const tabRef = useRef(activeTab)

  /*
   * `light` leaves the roster out (see the route): the Messages tab polls light,
   * the Members tab, the first load and Refresh read it whole.
   */
  const fetchData = useCallback(async (silent = false, light = false) => {
    const seq = ++requestSeq.current
    try {
      if (!silent) setLoading(true)
      const res = await fetch(`/api/events/${eventId}/chat/messages${light ? "?light=1" : ""}`, { cache: "no-store" })
      if (seq !== requestSeq.current) return
      if (!res.ok) {
        /*
         * A failed poll keeps whatever is on screen — the messages were real
         * when they arrived — but it must not be silent. This refreshes every
         * five seconds, so without a flag a room that has started refusing
         * simply freezes, and the last good render is indistinguishable from a
         * quiet room.
         */
        setFailed(true)
        return
      }
      setFailed(false)
      {
        const json = await res.json() as ChatFeedData
        if (seq !== requestSeq.current) return
        setData((prev) => (light && prev ? { ...json, members: mergeMembers(prev.members, json.members) } : json))
        if (isFirstLoad.current) {
          isFirstLoad.current = false
          setTimeout(() => {
            bottomRef.current?.scrollIntoView({ behavior: "smooth" })
          }, 100)
        }
      }
    } finally {
      if (!silent) setLoading(false)
    }
  }, [eventId])

  useEffect(() => {
    void fetchData()
    const interval = setInterval(() => void fetchData(true, tabRef.current === "messages"), 5000)
    return () => clearInterval(interval)
  }, [fetchData])

  // The roster whole when the Members tab opens: a light poll never carried it.
  useEffect(() => {
    tabRef.current = activeTab
    if (activeTab === "members") void fetchData(true)
  }, [activeTab, fetchData])

  const deleteMessage = async (messageId: string) => {
    if (!confirm("Delete this message?")) return
    setActionLoading(messageId)
    try {
      const res = await fetch(`/api/events/${eventId}/chat/messages/${messageId}`, {
        method: "DELETE",
      })
      if (!res.ok) {
        toast.error(await refusalText(res, "Failed to delete message"))
        return
      }
      setData((prev) =>
        prev
          ? { ...prev, messages: prev.messages.filter((m) => m.id !== messageId) }
          : prev
      )
      toast.success("Message deleted")
    } catch {
      toast.error("Failed to delete message")
    } finally {
      setActionLoading(null)
    }
  }

  const memberAction = async (userId: string, action: "ban" | "unban" | "mute" | "unmute") => {
    const labels = { ban: "Ban", unban: "Unban", mute: "Mute", unmute: "Unmute" }
    if (!confirm(`${labels[action]} this user?`)) return
    setActionLoading(`action-${userId}`)
    try {
      const res = await fetch(`/api/events/${eventId}/chat/members/${userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
      // The route's own sentence: a moderator who cannot ban here is told
      // why, not "Failed to update member status" (SCRUM-317).
      if (!res.ok) {
        toast.error(await refusalText(res, "Failed to update member status"))
        return
      }

      const statusMap = { ban: "banned", unban: "active", mute: "muted", unmute: "active" }
      setData((prev) =>
        prev
          ? {
              ...prev,
              members: prev.members.map((m) =>
                m.userId === userId
                  ? {
                      ...m,
                      status: statusMap[action],
                      bannedAt: action === "ban" ? new Date().toISOString() : action === "unban" ? null : m.bannedAt,
                      mutedAt: action === "mute" ? new Date().toISOString() : action === "unmute" ? null : m.mutedAt,
                    }
                  : m
              ),
            }
          : prev
      )
      toast.success(`User ${action === "ban" ? "banned" : action === "unban" ? "unbanned" : action === "mute" ? "muted" : "unmuted"}`)
    } catch {
      toast.error("Failed to update member status")
    } finally {
      setActionLoading(null)
    }
  }

  const bannedMembers = data?.members.filter((m) => m.status === "banned") ?? []
  const mutedMembers = data?.members.filter((m) => m.status === "muted") ?? []
  const activeMembers = data?.members.filter((m) => m.status === "active") ?? []
  const memberById = useMemo(
    () => new Map((data?.members ?? []).map((m) => [m.userId, m])),
    [data?.members]
  )
  const restrictedCount = bannedMembers.length + mutedMembers.length

  return (
    <div className="flex flex-col h-full">
      {/* The room's pulse. Numbers first, and the one that needs a human —
          flags waiting — in the destructive colour so it reads before the rest. */}
      <div className="flex items-center justify-between gap-3 pb-3 shrink-0">
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-[0.8125rem] text-muted-foreground">
          {data ? (
            <>
              <span><b className="font-bold text-foreground">{data.activeCount}</b> in the room</span>
              <span><b className="font-bold text-foreground">{data.messages.length}</b> messages</span>
              <span><b className="font-bold text-foreground">{restrictedCount}</b> restricted</span>
              {data.pendingFlags > 0 ? (
                <span className="font-bold text-destructive">
                  {data.pendingFlags} flag{data.pendingFlags === 1 ? "" : "s"} waiting
                </span>
              ) : null}
              <span className="text-faint-foreground">refreshes every 5s</span>
            </>
          ) : (
            "Loading…"
          )}
        </p>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void fetchData()}
          disabled={loading}
          title="Refresh"
          aria-label="Refresh"
        >
          <IconRefresh className={`size-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {/* Tab switcher */}
      <div className="flex gap-4 border-b shrink-0" role="tablist" aria-label="Room">
        <Button
          type="button"
          variant="ghost"
          role="tab"
          aria-selected={activeTab === "messages"}
          onClick={() => setActiveTab("messages")}
          className={`px-1 py-2 h-auto rounded-none text-[0.8125rem] font-medium transition-colors hover:bg-transparent ${
            activeTab === "messages"
              ? "border-b-2 border-primary text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Messages
        </Button>
        <Button
          type="button"
          variant="ghost"
          role="tab"
          aria-selected={activeTab === "members"}
          onClick={() => setActiveTab("members")}
          className={`px-1 py-2 h-auto rounded-none text-[0.8125rem] font-medium transition-colors hover:bg-transparent ${
            activeTab === "members"
              ? "border-b-2 border-primary text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Members
          {restrictedCount > 0 && (
            <span className="ml-1 rounded-full bg-destructive/10 text-destructive text-xs px-1.5">
              {restrictedCount}
            </span>
          )}
        </Button>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {loading && !data ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm text-muted-foreground">Loading chat…</p>
          </div>
        ) : failed && !data ? (
          <div className="flex items-center justify-center h-full p-6 text-center">
            <p className="text-sm text-muted-foreground">
              That feed did not load. It may not be yours to read.
            </p>
          </div>
        ) : !data?.chatGroupId ? (
          <div className="flex items-center justify-center h-full p-6 text-center">
            <p className="text-sm text-muted-foreground">No chatroom for this event yet.</p>
          </div>
        ) : activeTab === "messages" ? (
          <div className="p-3 space-y-1">
            {data.messages.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">No messages yet.</p>
            ) : (
              data.messages.map((msg) => {
                const member = memberById.get(msg.user.id)
                const isBanned = member?.status === "banned"
                const isMuted = member?.status === "muted"
                // The room's own voice, labelled with the word the phone shows.
                // The server prefixes a label line onto the content; the badge
                // says it, so the line is dropped rather than printed twice.
                const broadcast = msg.kind !== "user"
                const body = broadcast ? msg.content.replace(/^(📣 \[Sponsored\]|📢 \[Announcement from [^\]]*\])\n/, "") : msg.content
                return (
                  <div
                    key={msg.id}
                    className={`group flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50 transition-colors ${
                      isBanned || isMuted ? "opacity-50" : ""
                    }`}
                  >
                    <div className="size-7 rounded-full bg-muted flex items-center justify-center shrink-0 mt-0.5">
                      {broadcast ? (
                        <IconSpeakerphone className="size-3.5 text-muted-foreground" />
                      ) : (
                        <IconUser className="size-3.5 text-muted-foreground" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-baseline gap-1.5 flex-wrap">
                        {broadcast ? (
                          <Badge variant="outline" className="text-[10px] px-1 py-0 h-4 uppercase tracking-wide">
                            {msg.kind === "sponsored" ? "Sponsored" : msg.kind === "poll" ? "Poll" : "Announcement"}
                          </Badge>
                        ) : (
                          <span className="text-xs font-medium truncate">
                            {msg.user.anonymousName ?? "Attendee"}
                          </span>
                        )}
                        <span className="text-[10px] text-muted-foreground shrink-0">
                          {new Date(msg.createdAt).toLocaleTimeString("en-IN", {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                        {isBanned && (
                          <Badge variant="destructive" className="text-[10px] px-1 py-0 h-4">
                            banned
                          </Badge>
                        )}
                        {isMuted && (
                          <Badge className="text-[10px] px-1 py-0 h-4 bg-warning/10 text-warning border-warning/20">
                            muted
                          </Badge>
                        )}
                      </div>
                      <p className="text-sm leading-snug break-words">{body}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 w-6 p-0 text-muted-foreground hover:text-destructive"
                        onClick={() => void deleteMessage(msg.id)}
                        disabled={actionLoading === msg.id}
                        title="Delete message"
                        aria-label="Delete message"
                      >
                        <IconTrash className="size-3.5" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 w-6 p-0 text-muted-foreground hover:text-destructive"
                        onClick={() => void memberAction(msg.user.id, isBanned ? "unban" : "ban")}
                        disabled={actionLoading === `action-${msg.user.id}`}
                        title={isBanned ? "Unban user" : "Ban user"}
                        aria-label={isBanned ? "Unban user" : "Ban user"}
                      >
                        <IconBan className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                )
              })
            )}
            <div ref={bottomRef} />
          </div>
        ) : (
          /* Members tab */
          <div className="p-3 space-y-4">
            {/* ── Banned Members ── */}
            {bannedMembers.length > 0 && (
              <div>
                <div className="flex items-center gap-2 mb-2">
                  <IconBan className="size-4 text-destructive" />
                  <p className="text-xs font-semibold text-destructive uppercase tracking-wide">
                    Banned ({bannedMembers.length})
                  </p>
                </div>
                <div className="space-y-2">
                  {bannedMembers.map((m) => (
                    <RestrictedMemberCard
                      key={m.userId}
                      member={m}
                      type="banned"
                      isExpanded={expandedUser === m.userId}
                      onToggleExpand={() => setExpandedUser(expandedUser === m.userId ? null : m.userId)}
                      onAction={(action) => void memberAction(m.userId, action)}
                      actionLoading={actionLoading === `action-${m.userId}`}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* ── Muted Members ── */}
            {mutedMembers.length > 0 && (
              <div>
                {bannedMembers.length > 0 && <Separator className="mb-4" />}
                <div className="flex items-center gap-2 mb-2">
                  <IconVolume3 className="size-4 text-warning" />
                  <p className="text-xs font-semibold text-warning uppercase tracking-wide">
                    Muted ({mutedMembers.length})
                  </p>
                </div>
                <div className="space-y-2">
                  {mutedMembers.map((m) => (
                    <RestrictedMemberCard
                      key={m.userId}
                      member={m}
                      type="muted"
                      isExpanded={expandedUser === m.userId}
                      onToggleExpand={() => setExpandedUser(expandedUser === m.userId ? null : m.userId)}
                      onAction={(action) => void memberAction(m.userId, action)}
                      actionLoading={actionLoading === `action-${m.userId}`}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* ── No restricted message ── */}
            {bannedMembers.length === 0 && mutedMembers.length === 0 && (
              <div className="flex items-center gap-2 rounded-lg border border-success/20 bg-success/5 px-3 py-3">
                <IconShieldCheck className="size-4 text-success shrink-0" />
                <p className="text-xs text-success">No banned or muted users in this chat.</p>
              </div>
            )}

            {(bannedMembers.length > 0 || mutedMembers.length > 0) && <Separator />}

            {/* ── Active Members ── */}
            <div>
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">
                Active ({activeMembers.length})
              </p>
              <div className="space-y-1.5">
                {activeMembers.map((m) => (
                  <div
                    key={m.userId}
                    className="flex items-center justify-between rounded-lg border px-3 py-2 group hover:bg-muted/30 transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {/* The host's own row: named as such, and nothing to press (SCRUM-466). */}
                      <p className="text-sm truncate">{m.role === "admin" ? "Host" : (m.anonymousName ?? "Attendee")}</p>
                      {m.violationCount > 0 && (
                        <span className="flex items-center gap-0.5 text-[10px] text-warning">
                          <IconAlertTriangle className="size-3" />
                          {m.violationCount}
                        </span>
                      )}
                    </div>
                    {m.role !== "admin" && (
                    <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-xs h-7 text-warning hover:text-warning hover:bg-warning/10"
                        onClick={() => void memberAction(m.userId, "mute")}
                        disabled={actionLoading === `action-${m.userId}`}
                      >
                        <IconVolume3 className="size-3.5 mr-1" />
                        Mute
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-xs h-7 text-destructive hover:text-destructive"
                        onClick={() => void memberAction(m.userId, "ban")}
                        disabled={actionLoading === `action-${m.userId}`}
                      >
                        <IconBan className="size-3.5 mr-1" />
                        Ban
                      </Button>
                    </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

    </div>
  )
}

// ── Restricted Member Card ────────────────────────────────────────────────────

interface RestrictedMemberCardProps {
  member: ChatMember
  type: "banned" | "muted"
  isExpanded: boolean
  onToggleExpand: () => void
  onAction: (action: "ban" | "unban" | "mute" | "unmute") => void
  actionLoading: boolean
}

function RestrictedMemberCard({
  member,
  type,
  isExpanded,
  onToggleExpand,
  onAction,
  actionLoading,
}: RestrictedMemberCardProps) {
  const isBanned = type === "banned"
  const borderColor = isBanned ? "border-destructive/20" : "border-warning/20"
  const bgColor = isBanned ? "bg-destructive/5" : "bg-warning/5"
  const dateStr = isBanned ? member.bannedAt : member.mutedAt

  return (
    <div className={`rounded-lg border ${borderColor} ${bgColor} overflow-hidden`}>
      {/* Header row. The expand control and the action buttons are siblings:
          this was one <button> wrapping three more, with a stopPropagation
          wrapper to make it work — invalid HTML that browsers repair by
          closing the outer button early, so assistive tech got a different
          tree from the one the JSX describes. */}
      <div className="flex w-full items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={isExpanded}
          aria-label={isExpanded ? "Collapse member details" : "Expand member details"}
          className="flex min-w-0 flex-1 items-center gap-2 rounded text-left hover:bg-muted/20 transition-colors"
        >
          {isExpanded ? (
            <IconChevronDown className="size-3.5 text-muted-foreground shrink-0" />
          ) : (
            <IconChevronRight className="size-3.5 text-muted-foreground shrink-0" />
          )}
          <div className="min-w-0">
            <p className="text-sm font-medium truncate">{member.anonymousName ?? "Attendee"}</p>
            <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
              {dateStr && (
                <span>
                  {isBanned ? "Banned" : "Muted"} {new Date(dateStr).toLocaleDateString("en-IN", {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              )}
              {member.bannedBy && isBanned && (
                <span>by {member.bannedBy}</span>
              )}
              {member.violationCount > 0 && (
                <span className="text-warning">{member.violationCount} violation{member.violationCount !== 1 ? "s" : ""}</span>
              )}
            </div>
          </div>
        </button>
        <div className="flex items-center gap-1.5 shrink-0">
          {isBanned ? (
            <Button
              size="sm"
              variant="outline"
              className="text-xs h-7"
              onClick={() => onAction("unban")}
              disabled={actionLoading}
            >
              Unban
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="outline"
                className="text-xs h-7"
                onClick={() => onAction("unmute")}
                disabled={actionLoading}
              >
                Unmute
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="text-xs h-7 text-destructive border-destructive/30 hover:bg-destructive/10"
                onClick={() => onAction("ban")}
                disabled={actionLoading}
              >
                Ban
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Expanded: violation history */}
      {isExpanded && member.recentViolations.length > 0 && (
        <div className="border-t border-border/50 px-3 py-2 space-y-2">
          <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">
            Recent Violations
          </p>
          {member.recentViolations.map((v) => (
            <div key={`${v.source}-${v.createdAt}`} className="rounded border border-border/50 bg-background/50 px-2.5 py-2 space-y-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                <Badge
                  variant="outline"
                  className={`text-[10px] px-1.5 py-0 h-4 ${SOURCE_COLORS[v.source] ?? SOURCE_COLORS.manual}`}
                >
                  {SOURCE_LABELS[v.source] ?? v.source}
                </Badge>
                <span className={`text-[10px] font-medium ${
                  v.confidence >= 0.85 ? "text-destructive" : v.confidence >= 0.5 ? "text-warning" : "text-muted-foreground"
                }`}>
                  {Math.round(v.confidence * 100)}% confidence
                </span>
                {v.autoAction === "hidden" && (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-4 bg-destructive/10 text-destructive border-destructive/20">
                    Auto-hidden
                  </Badge>
                )}
                <span className="text-[10px] text-muted-foreground ml-auto">
                  {new Date(v.createdAt).toLocaleDateString("en-IN", {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              {v.messageContent && (
                <p className="text-xs text-muted-foreground line-clamp-2 italic">
                  &ldquo;{v.messageContent}&rdquo;
                </p>
              )}
              {v.categories && Object.keys(v.categories).length > 0 && (
                <div className="flex gap-1.5 flex-wrap">
                  {Object.entries(v.categories)
                    .filter(([, val]) => val > 0.1)
                    .sort(([, a], [, b]) => b - a)
                    .map(([cat, val]) => (
                      <span
                        key={cat}
                        className={`text-[10px] px-1.5 py-0.5 rounded ${
                          topCategory(v.categories) === cat
                            ? "bg-destructive/15 text-destructive"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {cat}: {Math.round(val * 100)}%
                      </span>
                    ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Expanded but no violations */}
      {isExpanded && member.recentViolations.length === 0 && (
        <div className="border-t border-border/50 px-3 py-3">
          <p className="text-xs text-muted-foreground">
            {isBanned ? "Manually banned by admin — no auto-detected violations." : "No recorded violations."}
          </p>
        </div>
      )}
    </div>
  )
}
