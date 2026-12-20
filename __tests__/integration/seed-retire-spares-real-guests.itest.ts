import { retireSeededEvents, staleSeededEventsWhere } from "../../scripts/seed-city"

import { db, cleanup, closeDb, makeUser, makeEvent, testId } from "./helpers"

/**
 * The scenario seed's `--apply` soft-deleted every other Bengaluru event, and on staging that list named the pilot's
 * night (D-063). It now takes only its own retired `blr-` scenarios, and refuses, writing nothing, when a real person
 * (anyone outside the QA accounts) checked in to, RSVPed to or wrote in the room of one of them (SCRUM-1596).
 */

const users: string[] = []
const events: string[] = []

afterAll(async () => {
  await cleanup(users, events)
  await closeDb()
})

const BENGALURU = { slug: "bengaluru", name: "Bengaluru", matchKeys: ["bengaluru"] }

async function night(organizerId: string, slug: string) {
  const id = await makeEvent(organizerId)
  events.push(id)
  await db.events.update({ where: { id }, data: { slug, city: "Bengaluru" } })
  const { id: occurrenceId } = await db.event_occurrences.findFirstOrThrow({ where: { event_id: id }, select: { id: true } })
  return { id, occurrenceId }
}

it("--apply refuses a retired scenario a real person checked in to, writes nothing, and never selects a real organizer's night", async () => {
  // The seed's admin, a QA crowd account, a real guest, and a real organizer.
  const admin = await makeUser("retire_admin", "app_admin")
  const crowd = testId("retire_crowd")
  await db.user.create({ data: { id: crowd, email: `${crowd}@crowd.blendn.invalid`, name: "Crowd" } })
  const guest = await makeUser("retire_guest")
  const host = await makeUser("retire_host", "organizer")
  users.push(admin, crowd, guest, host)

  const qaOnly = await night(admin, `blr-${testId("qa_only")}`)
  const realNight = await night(admin, `blr-${testId("real_night")}`)
  const hostsNight = await night(host, testId("hosts_night"))
  // The seed's own prefix and hands, but another city's row: never this city's remove step.
  const elsewhere = await night(admin, `blr-${testId("elsewhere")}`)
  await db.events.update({ where: { id: elsewhere.id }, data: { city: "Mumbai" } })
  await db.event_rsvps.create({ data: { event_id: qaOnly.id, user_id: crowd, status: "going" } })
  await db.event_check_ins.create({ data: { event_id: realNight.id, occurrence_id: realNight.occurrenceId, user_id: guest, status: "checked_in", check_in_time: new Date() } })
  await db.event_rsvps.create({ data: { event_id: hostsNight.id, user_id: guest, status: "going" } })

  const where = staleSeededEventsWhere(BENGALURU, [], { orgId: null, adminId: admin })
  const result = await retireSeededEvents(db, where, true)

  expect(result.doomed.map((e) => e.id).sort()).toEqual([qaOnly.id, realNight.id].sort())
  expect(result).toMatchObject({ refused: [realNight.id], retired: 0 })
  const after = await db.events.findMany({ where: { id: { in: [qaOnly.id, realNight.id, hostsNight.id, elsewhere.id] } }, select: { deleted_at: true } })
  expect(after).toEqual([{ deleted_at: null }, { deleted_at: null }, { deleted_at: null }, { deleted_at: null }])
})
