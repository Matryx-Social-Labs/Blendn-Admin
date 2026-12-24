import { test, expect, type Page } from "@playwright/test"

import { statePathFor } from "./global-setup"
import { db } from "./fixtures/db"

/**
 * An organizer's event from the form to its Lobby note (SCRUM-663): create it,
 * edit it, pin the note, change the note, in a browser. The write rules are
 * `lobby-pin.itest.ts`'s; this is the journey through the screens, with each
 * row read back and printed (`[readback]`).
 */
test.use({ storageState: statePathFor("organizer") })

const TITLE = "e2e lobby note (SCRUM-663)"
const NOTE = "Doors at 6 sharp.\nEntry is from the side lane."

test.afterAll(async () => {
  // By title: a run that stopped before the new event's page still leaves its draft.
  const ids = (await db.events.findMany({ where: { title: { startsWith: TITLE } }, select: { id: true } })).map((e) => e.id)
  await db.audit_logs.deleteMany({ where: { resource_id: { in: ids } } })
  await db.events.deleteMany({ where: { id: { in: ids } } })
  await db.$disconnect()
})

const main = (page: Page) => page.getByRole("main")

test("an organizer creates an event, edits it and pins a Lobby note", async ({ page }) => {
  test.slow()
  // Settled before each first touch: a click or a fill before the page is live is lost.
  await page.goto("/dashboard/events/new", { waitUntil: "networkidle" })
  await page.locator(`input[name="title"]:visible`).fill(TITLE)
  await page.getByLabel("Description").filter({ visible: true }).fill("Saved by e2e/lobby-note.spec.ts.")
  await page.getByLabel("Starts").filter({ visible: true }).fill("2030-11-10T19:00")
  await page.getByLabel("Ends").filter({ visible: true }).fill("2030-11-10T22:00")
  await page.getByRole("button", { name: "Save draft" }).first().click()
  await expect(page).toHaveURL(/\/dashboard\/events\/[0-9a-f-]{36}$/, { timeout: 30_000 })
  const id = new URL(page.url()).pathname.split("/").pop()!

  await page.goto(`/dashboard/events/${id}/edit`, { waitUntil: "networkidle" })
  await page.locator(`input[name="title"]:visible`).fill(`${TITLE}, edited`)
  const saved = page.waitForResponse((r) => r.url().endsWith(`/api/events/${id}`) && r.request().method() === "PATCH")
  await page.getByRole("button", { name: "Save as draft" }).first().click()
  expect((await saved).status()).toBe(200)
  const event = await db.events.findUniqueOrThrow({ where: { id }, select: { title: true, status: true } })
  expect(event).toEqual({ title: `${TITLE}, edited`, status: "draft" })
  console.log(`[readback] events after create and edit -> ${JSON.stringify(event)}`)

  const note = () => db.board_host_posts.findUnique({ where: { event_id: id }, select: { body: true } })
  await page.goto(`/dashboard/events/${id}?tab=announcements`, { waitUntil: "networkidle" })
  await main(page).getByLabel("What should everyone going know?").fill(NOTE)
  await main(page).getByRole("button", { name: "Pin to the Lobby" }).click()
  // The button comes with the saved note; the words alone could still be the field's.
  await expect(main(page).getByRole("button", { name: "Edit note" })).toBeVisible()
  await expect(main(page).getByText("Entry is from the side lane.")).toBeVisible()
  const pinned = await note()
  expect(pinned).toEqual({ body: NOTE })
  console.log(`[readback] board_host_posts after the pin -> ${JSON.stringify(pinned)}`)

  // Read again from the server, then changed.
  await page.reload({ waitUntil: "networkidle" })
  await main(page).getByRole("button", { name: "Edit note" }).click()
  await main(page).getByLabel("Note", { exact: true }).fill("Doors at 6:30 now.")
  await main(page).getByRole("button", { name: "Save", exact: true }).click()
  await expect(main(page).getByRole("button", { name: "Edit note" })).toBeVisible()
  await expect(main(page).getByText("Doors at 6:30 now.")).toBeVisible()
  const changed = await note()
  expect(changed).toEqual({ body: "Doors at 6:30 now." })
  console.log(`[readback] board_host_posts after the edit -> ${JSON.stringify(changed)}`)
})
