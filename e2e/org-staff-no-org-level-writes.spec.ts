import { test, expect, type Browser, type Page } from "@playwright/test"
import { PrismaClient, type user_role } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { encode } from "next-auth/jwt"

import { statePathFor } from "./global-setup"

/**
 * An organisation's `staff` member writes nothing for the organisation itself (SCRUM-1428).
 *
 * Staff of the seeded brand's organisation open its brand and save it, and
 * accept a placement offered to it; staff of the seeded venue owner's
 * organisation save its venue's record. Each is refused on the screen with the
 * server's sentence, and the row reads back unchanged. The organisation's owner
 * then does the same three things and each writes its row: the control that
 * keeps the refusals from passing on a broken button.
 *
 * Claims, a new venue, campaigns and the venue's word on a linked event are
 * pinned row by row in `org-staff-no-org-level-writes.itest.ts`.
 *
 * The staff members and the placement are created here and removed by id; the
 * brand's website and the venue's capacity are put back.
 */

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const STAFF_SENTENCE = "Only an owner or admin of your organization can change this."
const VENUE_SENTENCE = "Only the venue organisation’s owners and admins can change this."
const made: string[] = []
let placementId: string | null = null
let venueRestore: { id: string; capacity: number | null } | null = null
let brandRestore: { id: string; website: string | null } | null = null
const OWNER_WEBSITE = "https://example.com/e2e-org-staff"
let touched: string[] = []
const started = new Date()

test.afterAll(async () => {
  // The owners' audit rows for this drive, then the rows it made.
  await db.audit_logs.deleteMany({ where: { resource_id: { in: touched }, created_at: { gte: started } } })
  if (placementId) await db.event_sponsors.delete({ where: { id: placementId } })
  if (brandRestore) await db.sponsors.update({ where: { id: brandRestore.id }, data: { website: brandRestore.website } })
  if (venueRestore) await db.venues.update({ where: { id: venueRestore.id }, data: { capacity: venueRestore.capacity } })
  await db.organisation_members.deleteMany({ where: { user_id: { in: made } } })
  await db.audit_logs.deleteMany({ where: { user_id: { in: made } } })
  await db.user.deleteMany({ where: { id: { in: made } } })
  await db.$disconnect()
})

/** A member invited as `staff`: the row an accepted invite writes. */
async function staffOf(orgId: string, role: user_role, label: string) {
  const id = (await db.user.create({ data: { email: `e2e.staff.${label}.${Date.now()}@blendn.app`, name: "Org Staff", role }, select: { id: true } })).id
  made.push(id)
  await db.organisation_members.create({ data: { org_id: orgId, user_id: id, role: "staff" } })
  expect(await db.organisation_members.findMany({ where: { user_id: id }, select: { org_id: true, role: true } })).toEqual([{ org_id: orgId, role: "staff" }])
  return id
}

/** The session NextAuth would set, minted as `global-setup.ts` does. */
async function sessionFor(browser: Browser, baseURL: string, userId: string, role: user_role) {
  const secret = process.env.NEXTAUTH_SECRET
  if (!secret) throw new Error("NEXTAUTH_SECRET is required — it signs the session cookie.")
  const { hostname, protocol } = new URL(baseURL)
  const context = await browser.newContext({ baseURL })
  await context.addCookies([
    {
      name: protocol === "https:" ? "__Secure-next-auth.session-token" : "next-auth.session-token",
      value: await encode({ token: { sub: userId, role }, secret, maxAge: 60 * 60 }),
      domain: hostname,
      path: "/",
      httpOnly: true,
      secure: protocol === "https:",
      sameSite: "Lax",
    },
  ])
  return context
}

const main = (page: Page) => page.getByRole("main")
const placementRow = (page: Page, title: string) => main(page).getByRole("listitem").filter({ hasText: title })

test("an org's staff member is refused its brand, its placements and its venue; the owner writes each", async ({ browser, baseURL }) => {
  test.setTimeout(120_000)

  // The seeded brand, its organisation and its owner (sponsor@).
  const brand = await db.sponsors.findFirstOrThrow({ where: { name: "Blue Tokai", deleted_at: null }, select: { id: true, org_id: true } })
  const brandOrg = brand.org_id!
  const sponsor = await db.user.findUniqueOrThrow({ where: { email: "sponsor@blendn.app" }, select: { id: true } })
  expect(["owner", "admin"]).toContain((await db.organisation_members.findFirstOrThrow({ where: { org_id: brandOrg, user_id: sponsor.id } })).role)

  // A placement offered to the brand on a seeded night it is not placed at yet.
  const event = await db.events.findFirstOrThrow({
    where: { deleted_at: null, status: "published", kind: "event", start_time: { gt: new Date() }, sponsors: { none: { sponsor_id: brand.id } } },
    select: { id: true, title: true, organizer_id: true },
    orderBy: { start_time: "asc" },
  })
  placementId = (
    await db.event_sponsors.create({ data: { event_id: event.id, sponsor_id: brand.id, status: "proposed", created_by: event.organizer_id }, select: { id: true } })
  ).id
  const placement = () => db.event_sponsors.findUniqueOrThrow({ where: { id: placementId! }, select: { status: true, decided_by: true } })
  const brandRow = () => db.sponsors.findUniqueOrThrow({ where: { id: brand.id }, select: { name: true, website: true, logo_url: true, updated_at: true } })

  // The seeded venue owner's venue and its organisation.
  const venue = await db.venues.findFirstOrThrow({ where: { name: "The Humming Tree", deleted_at: null }, select: { id: true, owner_org_id: true, capacity: true } })
  venueRestore = { id: venue.id, capacity: venue.capacity }
  touched = [placementId!, brand.id, venue.id]
  const CAPACITY = venue.capacity === 321 ? 322 : 321
  const venueRow = () => db.venues.findUniqueOrThrow({ where: { id: venue.id }, select: { name: true, capacity: true, updated_at: true } })

  // ── staff of the brand's organisation ─────────────────────────────────────
  const brandStaff = await staffOf(brandOrg, "sponsor", "brand")
  const brandBefore = await brandRow()
  let context = await sessionFor(browser, baseURL!, brandStaff, "sponsor")
  let page = await context.newPage()

  await page.goto("/dashboard/brand", { waitUntil: "domcontentloaded" })
  await expect(main(page).getByLabel("Name")).toHaveValue(brandBefore.name)
  await main(page).getByLabel("Name").fill(`${brandBefore.name} by staff`)
  await main(page).getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByText(STAFF_SENTENCE)).toBeVisible({ timeout: 30_000 })
  expect(await brandRow(), "the brand reads back unchanged").toEqual(brandBefore)

  await page.goto("/dashboard/placements", { waitUntil: "domcontentloaded" })
  await placementRow(page, event.title).getByRole("button", { name: "Accept" }).click()
  await expect(page.getByText(STAFF_SENTENCE)).toBeVisible({ timeout: 30_000 })
  expect(await placement(), "the placement is still only proposed").toEqual({ status: "proposed", decided_by: null })
  await context.close()

  // ── staff of the venue's organisation ─────────────────────────────────────
  const venueStaff = await staffOf(venue.owner_org_id!, "venue_owner", "venue")
  const venueBefore = await venueRow()
  context = await sessionFor(browser, baseURL!, venueStaff, "venue_owner")
  page = await context.newPage()
  await page.goto(`/dashboard/venues/${venue.id}`, { waitUntil: "domcontentloaded" })
  await main(page).getByLabel("Capacity").fill(String(CAPACITY))
  await main(page).getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText(VENUE_SENTENCE)).toBeVisible({ timeout: 30_000 })
  expect(await venueRow(), "the venue reads back unchanged").toEqual(venueBefore)
  await context.close()

  // ── the control: each organisation's owner, same screens ──────────────────
  context = await browser.newContext({ storageState: statePathFor("sponsor"), baseURL })
  page = await context.newPage()
  await page.goto("/dashboard/brand", { waitUntil: "domcontentloaded" })
  await expect(main(page).getByLabel("Name")).toHaveValue(brandBefore.name)
  // Save is offered only for a change: the owner changes the website, put back after.
  brandRestore = { id: brand.id, website: brandBefore.website }
  await main(page).getByLabel("Website").fill(OWNER_WEBSITE)
  await main(page).getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByText("Brand updated")).toBeVisible({ timeout: 30_000 })
  const brandAfter = await brandRow()
  expect(brandAfter.name).toBe(brandBefore.name)
  expect(brandAfter.website, "the owner's save wrote the row").toBe(OWNER_WEBSITE)

  await page.goto("/dashboard/placements", { waitUntil: "domcontentloaded" })
  await placementRow(page, event.title).getByRole("button", { name: "Accept" }).click()
  await expect(page.getByText("Placement accepted")).toBeVisible({ timeout: 30_000 })
  expect(await placement()).toEqual({ status: "approved", decided_by: sponsor.id })
  await context.close()

  context = await browser.newContext({ storageState: statePathFor("venue"), baseURL })
  page = await context.newPage()
  await page.goto(`/dashboard/venues/${venue.id}`, { waitUntil: "domcontentloaded" })
  await main(page).getByLabel("Capacity").fill(String(CAPACITY))
  await main(page).getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 30_000 })
  expect((await venueRow()).capacity, "the owner's save wrote the venue").toBe(CAPACITY)
  await context.close()
})
