process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
import { sweepSponsored } from "@/lib/sponsored-scheduler"

import { db, testId } from "./helpers"
import { api, arrive, call, cleanupCrewWorld, liveEvent, person, socketHarness, until, type Person } from "./crew-world"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventChat = require("@/app/api/mobile/events/[eventId]/chat/route") as typeof import("@/app/api/mobile/events/[eventId]/chat/route")

/**
 * A sponsored message names its brand (SCRUM-1072): `metadata.sponsor_name` on
 * the row, which both room histories return as stored, and `sponsorName` on the
 * live payload. The content head stays `📣 [Sponsored]`, which is what installed
 * builds read to draw "Partner" and to keep an advert out of the chat list.
 */
const sponsors: string[] = []
const messages: string[] = []
const sockets = socketHarness()

beforeAll(() => sockets.start())

afterAll(async () => {
  await sockets.stop()
  const campaigns = (await db.event_sponsored_messages.findMany({ where: { sponsor_id: { in: sponsors } }, select: { id: true } })).map((c) => c.id)
  await db.sponsored_message_sends.deleteMany({ where: { sponsored_message_id: { in: campaigns } } })
  await db.chat_messages.deleteMany({ where: { id: { in: messages } } })
  await db.sponsored_creatives.deleteMany({ where: { message_id: { in: campaigns } } })
  await db.event_sponsored_messages.deleteMany({ where: { id: { in: campaigns } } })
  await db.event_sponsors.deleteMany({ where: { sponsor_id: { in: sponsors } } })
  await db.sponsors.deleteMany({ where: { id: { in: sponsors } } })
  await cleanupCrewWorld()
})

/**
 * A live room with one checked-in reader on a real socket in it, then a due
 * campaign for a brand called `name` (due only once the reader is listening).
 */
async function dueCampaign(label: string, name: string) {
  const host = await person(`${label}-host`)
  const reader = await person(`${label}-reader`)
  const e = await liveEvent(host.id)
  await arrive(e.eventId, e.occurrenceId, reader, "Otter R")
  const room = await db.chat_groups.findUniqueOrThrow({ where: { event_id: e.eventId }, select: { id: true } })
  const listener = await sockets.online(reader)
  expect(await sockets.joins(listener, room.id)).toBe(true)

  const brand = await db.sponsors.create({ data: { name, name_key: testId("brandkey") } })
  sponsors.push(brand.id)
  await db.event_sponsors.create({ data: { event_id: e.eventId, sponsor_id: brand.id, status: "approved", created_by: host.id } })
  const campaign = await db.event_sponsored_messages.create({
    data: {
      event_id: e.eventId,
      sponsor_id: brand.id,
      content: "Two-for-one on the tap till 11",
      is_active: true,
      moderation_status: "approved",
      next_send_at: new Date(Date.now() - 60_000),
    },
  })
  await db.sponsored_creatives.create({ data: { message_id: campaign.id, content: "Two-for-one on the tap till 11", moderation_status: "approved" } })
  return { reader, eventId: e.eventId, roomId: room.id, campaignId: campaign.id, sponsorId: brand.id, heard: listener.heard }
}

/** What the reader's socket heard: the `message` of each `chat:message`, as the wire carried it. */
async function heardOnce(heard: { message: { message: Record<string, unknown> }[] }) {
  expect(await until(() => heard.message.length > 0)).toBe(true)
  return heard.message.map((m) => m.message)
}

/** The message's `metadata` as each room history serves it: the room's own, then the event's. */
async function servedMetadata(reader: Person, roomId: string, eventId: string, messageId: string) {
  const room = await api.read(reader, roomId)
  const event = await call(eventChat.GET, `/api/mobile/events/${eventId}/chat`, reader, { params: { eventId } })
  expect([room.status, event.status]).toEqual([200, 200])
  const pick = (messages: { id: string; metadata: unknown }[]) => {
    const found = messages.find((m) => m.id === messageId)
    expect(found).toBeDefined()
    return found!.metadata
  }
  return [pick(room.body.data.messages), pick(event.body.data.messages)]
}

async function sentRow(campaignId: string) {
  const row = await db.chat_messages.findFirstOrThrow({
    where: { metadata: { path: ["sponsored_message_id"], equals: campaignId } },
    select: { id: true, content: true, metadata: true },
  })
  messages.push(row.id)
  return row
}

describe("a sponsored send names its brand", () => {
  it("on the row, on the live payload and in the room's history, with the head unchanged", async () => {
    const { reader, eventId, roomId, campaignId, sponsorId, heard } = await dueCampaign("brand-named", " Bira\n91 ]")

    await sweepSponsored(new Date())

    const row = await sentRow(campaignId)
    expect(row.content).toBe("📣 [Sponsored]\nTwo-for-one on the tap till 11")
    expect(row.metadata).toMatchObject({ sponsored_message_id: campaignId, sponsor_id: sponsorId, sponsor_name: "Bira 91" })

    const live = await heardOnce(heard)
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ id: row.id, content: row.content, kind: "sponsored", sponsorName: "Bira 91" })

    // Both histories return the row's metadata as stored: the name and nothing else about the sponsor.
    for (const served of await servedMetadata(reader, roomId, eventId, row.id)) {
      expect(served).toEqual(row.metadata)
      expect(Object.keys(served as object).sort()).toEqual(["creative_id", "sponsor_id", "sponsor_name", "sponsored_message_id"])
    }
  })

  it("leaves the field out when the brand has no usable name", async () => {
    const { reader, eventId, roomId, campaignId, heard } = await dueCampaign("brand-blank", " ] \n ")

    await sweepSponsored(new Date())

    const row = await sentRow(campaignId)
    expect(row.content).toBe("📣 [Sponsored]\nTwo-for-one on the tap till 11")
    expect(row.metadata).not.toHaveProperty("sponsor_name")
    const live = await heardOnce(heard)
    expect(live).toHaveLength(1)
    expect(live[0]).not.toHaveProperty("sponsorName")
    for (const served of await servedMetadata(reader, roomId, eventId, row.id)) expect(served).not.toHaveProperty("sponsor_name")
  })
})
