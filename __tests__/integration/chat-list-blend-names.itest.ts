process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { api, arrive, cleanupCrewWorld, crewOf, liveEvent, person } from "./crew-world"
import { sqlCounter, waveCounter } from "./sql-count"

/**
 * The chat list names the last speaker in each Blend room (perf/hot-paths #14).
 * It did it one Blend at a time, three statements and a wait each; now one read
 * for the lot. The names are the speaker's pseudonym at the Blend's event.
 */
const counter = sqlCounter()
afterAll(async () => {
  await counter.stop()
  await cleanupCrewWorld()
})

const BLENDS = 3

async function world() {
  const viewer = await person("bn-viewer", "Vee Viewer Rao")
  const expected = new Map<string, string>()
  for (let k = 1; k <= BLENDS; k++) {
    const host = await person(`bn-host${k}`)
    const { eventId, occurrenceId } = await liveEvent(host.id)
    const [a2, a3, b1, b2, b3] = await Promise.all(["a2", "a3", "b1", "b2", "b3"].map((l) => person(`bn-${k}-${l}`)))
    const A = await crewOf(viewer, [a2, a3], `Home ${k}`)
    const B = await crewOf(b1, [b2, b3], `Away ${k}`)
    for (const [i, p] of [viewer, a2, b1, b2].entries()) await arrive(eventId, occurrenceId, p, `Pseudo ${k} ${i === 2 ? "speaker" : i}`)
    expect((await api.likeCrew(a2, eventId, B.crewId, A.crewId)).status).toBe(200)
    const back = await api.likeCrew(b2, eventId, A.crewId, B.crewId)
    const room = back.body.data.blend.chatGroupId as string
    // The other side speaks last: its sender's pseudonym is the line's name.
    expect((await api.send(b1, room, `hello from ${k}`)).status).toBe(201)
    expected.set(room, `Pseudo ${k} speaker`)
  }
  return { viewer, expected }
}

// Built once, by whichever test asks first: the chat list only reads it (each test already reads it twice).
let built: ReturnType<typeof world> | undefined
const sharedWorld = () => (built ??= world())

describe("the chat list's Blend rooms", () => {
  it("name the last speaker by their pseudonym, with one read for all the Blends", async () => {
    const { viewer, expected } = await sharedWorld()
    await api.chatGroups(viewer) // warm
    const { result: res, sql } = await counter.during(() => api.chatGroups(viewer))
    expect(res.status).toBe(200)
    const rooms = res.body.data.rooms.filter((r: { id: string }) => expected.has(r.id))
    expect(rooms).toHaveLength(BLENDS)
    for (const r of rooms) expect(r.lastMessage.user.name).toBe(expected.get(r.id))
    // Before: 4 for three Blends (one more per room), each after the last.
    expect(sql.filter((q) => /"anonymous_name"/.test(q) && /FROM "public"\."chat_group_members"/.test(q)).length).toBeLessThanOrEqual(2) // the last-message read, and one for the Blends
  })

  // Measured once, read by the budget and by its SCRUM-1597 twin, in whichever order they run.
  let measured: Promise<{ status: number; waves: number }> | undefined
  const measure = () =>
    (measured ??= (async () => {
      const { viewer } = await sharedWorld()
      const lagged = waveCounter(40)
      try {
        const { result, waves } = await lagged.during(() => api.chatGroups(viewer))
        return { status: result.status, waves }
      } finally {
        await lagged.stop()
      }
    })())

  it("waits for them in the same wave, not one after another", async () => {
    const { status, waves } = await measure()
    expect(status).toBe(200)
    // Before: +2 waves per Blend room after the main wave. 4 is the MEASURED chain (sql-count.ts `chainOf`), not the
    // design: $queryRaw (conversations.ts `keptApartIn`) → chat_group_members.findMany (chat-list.ts, the rooms) →
    // the last messages (`lastMessagesOf`) → User.findMany (identity.ts `namesInRoom`, with the Blend names in the
    // same wave). Of those, the rooms read waits on `keptApartIn` for nothing: both need only the user. What the code
    // should do is 3: the failing twin below (SCRUM-1597).
    expect(waves).toBeLessThanOrEqual(4)
  })

  // The twin is green while the chain is longer than 3, and red the day SCRUM-1597 lands: then lower the budget
  // above to 3 and delete the twin. Any throw also turns a failing test green, so the budget test beside it is the
  // one that says the measurement ran.
  it.failing("waits in 3 waves once the rooms read stops waiting on keptApartIn (SCRUM-1597)", async () => {
    expect((await measure()).waves).toBeLessThanOrEqual(3)
  })
})
