import "server-only"

import type { org_role, user_role } from "@prisma/client"
import { cache } from "react"

import { analyticsAccess, mayOpenEvent, worthAPass, type AccessReason } from "./analytics-access"
import { BILLING_PLANS, isBillingPlanKey, rupees } from "./billing-plans"
import { db } from "./db"
import { liveEntitlement, type LiveEntitlement } from "./entitlements"
import { razorpayKeys } from "./env"
import { realEventsWhere } from "./event-kind"
import { logger } from "./logger"
import { activeMembership, HOME_ORG_ORDER } from "./org-membership"
import { mayBuyHere } from "./plan-market"
import { mayManageBilling } from "./rbac"

/**
 * What the Plan page and the sidebar read about an organisation's plan.
 *
 * ## Which organisation
 *
 * The home one: the oldest live membership, the same rule as `homeOrgIdFor`
 * and the sidebar's identity card. Analytics is sold per organisation, and an
 * organiser in two is shown, and buys for, the one the card names.
 *
 * ## Who may buy
 *
 * `mayManageBilling` (lib/rbac.ts): the organisation's owners and admins.
 *
 * ## Where
 *
 * `mayBuyHere` (lib/plan-market.ts): plans are sold only where their prices
 * are. Elsewhere nothing is for sale, whoever is asking.
 */

/**
 * `mayBuyHere` once per request (React `cache`, as lib/dashboard-record-titles.ts): the dashboard layout's plan card
 * and the page's `billingOrgFor` ask it for the same home organisation. The same rule, not a second one; outside a
 * request (jest, the sweeper) it simply runs.
 */
export const mayBuyHereThisRequest = cache(mayBuyHere)

export interface BillingOrg {
  orgId: string
  orgName: string
  memberRole: org_role
  mayBuy: boolean
  mayBuyHere: boolean
}

export async function billingOrgFor(user: { id: string; role: user_role }): Promise<BillingOrg | null> {
  if (user.role !== "organizer") return null
  const membership = await db.organisation_members.findFirst({
    where: { user_id: user.id, ...activeMembership },
    orderBy: HOME_ORG_ORDER,
    select: { role: true, org: { select: { id: true, display_name: true } } },
  })
  if (!membership) return null
  return {
    orgId: membership.org.id,
    orgName: membership.org.display_name,
    memberRole: membership.role,
    mayBuy: mayManageBilling(membership.role),
    mayBuyHere: await mayBuyHereThisRequest(membership.org.id),
  }
}

/** Whether checkout can run here: keys and the webhook secret set, keys in the right mode. */
export function paymentsOn(): boolean {
  try {
    return razorpayKeys() !== null
  } catch (err) {
    logger.error("Razorpay keys refused", { error: err instanceof Error ? err.message : String(err) })
    return false
  }
}

/**
 * The partial unique indexes that hold "one open subscription" when two
 * requests race past the advisory lock: the organisation's own plan, and each
 * venue's Venue Pro.
 */
export const ONE_OPEN_PER_ORG = "billing_checkouts_one_open_subscription_per_org"
export const ONE_OPEN_PER_VENUE = "billing_checkouts_one_open_subscription_per_venue"

/**
 * Razorpay's statuses for a subscription that could still charge. `created`
 * counts: an unpaid checkout is open until Razorpay expires it (`expire_by`),
 * and a second one beside it would be a second mandate. The partial unique
 * indexes `billing_checkouts_one_open_subscription_per_org` and `…_per_venue` list the same six.
 */
export const OPEN_SUBSCRIPTION_STATUSES = ["created", "authenticated", "active", "pending", "halted", "paused"] as const

/**
 * Which date to say. A running subscription "renews" on its paid-up date; a
 * grant, or a subscription set to end, is on "until" the row's end. The row's
 * end on a subscription includes the 3-day renewal grace, so it is never the
 * date to show while it renews.
 */
export interface PlanDate {
  word: "renews" | "until"
  at: Date
}

export interface PlanBadge {
  analytics: boolean
  date: PlanDate | null
  source: LiveEntitlement["source"] | null
}

async function liveSubscription(orgId: string) {
  return db.billing_checkouts.findFirst({
    // The organisation's own plan: a venue's Venue Pro is that venue's (lib/venue-plan.ts).
    where: { org_id: orgId, venue_id: null, kind: "subscription", status: { in: [...OPEN_SUBSCRIPTION_STATUSES] } },
    orderBy: { created_at: "desc" },
    select: { provider_ref: true, plan_key: true, status: true, current_end: true, cancel_at_cycle_end: true, created_at: true },
  })
}

export function planDate(
  live: LiveEntitlement | null,
  sub: { status: string; current_end: Date | null; cancel_at_cycle_end: boolean } | null
): PlanDate | null {
  if (!live) return null
  if (live.source === "razorpay" && sub?.status === "active" && !sub.cancel_at_cycle_end && sub.current_end) {
    return { word: "renews", at: sub.current_end }
  }
  if (live.source === "razorpay" && sub?.cancel_at_cycle_end && sub.current_end) return { word: "until", at: sub.current_end }
  return live.expiresAt ? { word: "until", at: live.expiresAt } : null
}

export async function planBadgeFor(orgId: string, now: Date = new Date()): Promise<PlanBadge> {
  const [live, sub] = await Promise.all([liveEntitlement({ kind: "org", id: orgId }, "analytics", now), liveSubscription(orgId)])
  return { analytics: live !== null, date: planDate(live, sub), source: live?.source ?? null }
}

export interface SubscriptionState {
  providerRef: string
  /** A key of the price table, or one it has since retired: the mandate still runs, so it is still listed. */
  planKey: string
  /** The table's label, or, for a retired key, what was stored: its period, its price and "earlier plan". */
  label: string
  period: "monthly" | "yearly" | null
  /** What each cycle charges, GST included, in paise: the figure stored when it started, not today's table. */
  amountMinor: number
  status: string
  currentEnd: Date | null
  cancelAtCycleEnd: boolean
  createdAt: Date
}

export interface PaymentLine {
  id: string
  at: Date
  label: string
  amountMinor: number
  /** Razorpay's invoice id when it issued one, else the payment id. */
  reference: string
  status: string
}

export interface PlanPageData {
  org: BillingOrg
  paymentsOn: boolean
  analytics: LiveEntitlement | null
  date: PlanDate | null
  /** Whether the paywall has started, and the first event that cleared the floor (free for good). */
  free: { reason: AccessReason; until: Date | null; firstEventTitle: string | null }
  /** Every subscription that could still charge, newest first. Normally none or one. */
  subscriptions: SubscriptionState[]
  /** Events whose pass features are still locked: the ones an Event Pass would open. */
  events: { id: string; title: string; startsAt: Date }[]
  payments: PaymentLine[]
}

/**
 * A mandate as the Plan page shows it. One on a plan key the price table has
 * retired is kept, never dropped (the same fix as the venue loader's, review
 * L7): a mandate nobody can see is one nobody can cancel, and Buy would be
 * refused with "manage it below" and nothing below. It is described by what
 * was stored, since the table no longer prices it. An organisation's own
 * subscription is Analytics.
 */
function subscriptionState(s: {
  provider_ref: string
  plan_key: string
  amount_minor: number
  status: string
  current_end: Date | null
  cancel_at_cycle_end: boolean
  created_at: Date
}): SubscriptionState {
  const word = /monthly|yearly/.exec(s.plan_key)?.[0]
  const period = word === "monthly" || word === "yearly" ? word : null
  return {
    providerRef: s.provider_ref,
    planKey: s.plan_key,
    label: isBillingPlanKey(s.plan_key)
      ? BILLING_PLANS[s.plan_key].label
      : `Analytics${period ? `, ${period}` : ""}, ${rupees(s.amount_minor / 100)} (earlier plan)`,
    period,
    amountMinor: s.amount_minor,
    status: s.status,
    currentEnd: s.current_end,
    cancelAtCycleEnd: s.cancel_at_cycle_end,
    createdAt: s.created_at,
  }
}

export async function planPageData(org: BillingOrg, now: Date = new Date()): Promise<PlanPageData> {
  const [access, analytics, subscriptionRows, events, paid] = await Promise.all([
    analyticsAccess(org, now),
    liveEntitlement({ kind: "org", id: org.orgId }, "analytics", now),
    db.billing_checkouts.findMany({
      where: { org_id: org.orgId, venue_id: null, kind: "subscription", status: { in: [...OPEN_SUBSCRIPTION_STATUSES] } },
      orderBy: { created_at: "desc" },
      select: { provider_ref: true, plan_key: true, amount_minor: true, status: true, current_end: true, cancel_at_cycle_end: true, created_at: true },
    }),
    // ponytail: the 50 newest ended nights, floored after; an older night of 5 behind 50 smaller ones is
    // left out of the picker (still buyable by id). Push the count into this query if an org ever gets there.
    db.events.findMany({
      where: { organizer_org_id: org.orgId, deleted_at: null, end_time: { lt: now }, ...realEventsWhere },
      orderBy: { start_time: "desc" },
      take: 50,
      select: { id: true, title: true, start_time: true, end_time: true },
    }),
    db.billing_payments.findMany({
      // The organisation's own plan only: a venue's Venue Pro is on the venue's
      // plan, and a sponsor payment link is a placement charge, not a plan.
      where: { checkout: { org_id: org.orgId, venue_id: null, kind: { in: ["subscription", "order"] } } },
      orderBy: { captured_at: "desc" },
      take: 24,
      select: {
        id: true,
        captured_at: true,
        amount_minor: true,
        invoice_id: true,
        provider_payment_id: true,
        status: true,
        checkout: { select: { plan_key: true } },
      },
    }),
  ])
  const firstFree = access.firstFreeEventId ? events.find((e) => e.id === access.firstFreeEventId) : undefined
  const subscriptions = subscriptionRows.map(subscriptionState)
  const locked = events.filter((e) => !mayOpenEvent(access, e.id))
  const forSale = await worthAPass(locked, now)

  return {
    org,
    paymentsOn: paymentsOn(),
    analytics,
    date: planDate(analytics, subscriptionRows[0] ?? null),
    free: { reason: access.reason, until: access.freeUntil, firstEventTitle: firstFree?.title ?? null },
    subscriptions,
    events: locked.filter((e) => forSale.has(e.id) || e.end_time < now).map((e) => ({ id: e.id, title: e.title, startsAt: e.start_time })),
    payments: paid.map((p) => ({
      id: p.id,
      at: p.captured_at,
      label: isBillingPlanKey(p.checkout.plan_key) ? BILLING_PLANS[p.checkout.plan_key].label : "Payment",
      amountMinor: p.amount_minor,
      reference: p.invoice_id ?? p.provider_payment_id,
      status: p.status,
    })),
  }
}
