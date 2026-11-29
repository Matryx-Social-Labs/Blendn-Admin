jest.mock("@/lib/cities", () => jest.requireActual("./support/empty-catalogue"))
process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"

/*
 * The age rules where they are actually enforced.
 *
 * `age.test.ts` pins the rules; this pins that the routes call them. A gate on
 * one of two write paths is not a gate, and the per-event route is the more
 * likely bypass of the two — it is the path the check-in flow uses, and
 * `remember: true` writes the profile default straight through it.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

const mockDb = {
  profiles: { findUnique: jest.fn(), update: jest.fn(), upsert: jest.fn() },
  event_check_ins: { findFirst: jest.fn(), update: jest.fn() },
  event_match_preferences: { upsert: jest.fn() },
  // Revealing in the room carries into DMs opened from it.
  private_conversations: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
  user: { update: jest.fn(), findUnique: jest.fn() },
  // `eventRoomBan`: nobody here is banned from the room unless a case says so.
  chat_group_members: { findFirst: jest.fn().mockResolvedValue(null) },
}
jest.mock("@/lib/db", () => ({ db: mockDb }))
// The room's lens is its own suite (tonight-answer.itest.ts): a room that asks nothing, here.
jest.mock("@/lib/tonight", () => ({ lensForEvent: jest.fn().mockResolvedValue(null) }))

// The lock's writes are their own suite (under-18-entry.itest.ts); here, that the route calls it.
const mockStampUnder18 = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/under-18-lock", () => ({
  stampUnder18: (...a: unknown[]) => mockStampUnder18(...a),
  endStampedCheckIns: jest.fn().mockResolvedValue({ checkedOut: [], unchanged: [], failed: [] }),
}))

const mockAuth = jest.fn()
jest.mock("@/lib/mobile-auth", () => ({
  getAuthenticatedUser: (...a: unknown[]) => mockAuth(...a),
}))

jest.mock("@/lib/rate-limit", () => ({
  rateLimit: jest.fn().mockResolvedValue(null),
  userLimit: jest.fn().mockReturnValue({ windowMs: 1, maxRequests: 99 }),
}))

// The friend offer is covered in friend-after-reveal.itest.ts; this file is about ages.
jest.mock("@/lib/friend-offer", () => ({ friendOfferFor: jest.fn().mockResolvedValue({ state: "none", canAdd: false }) }))
jest.mock("@/lib/conversations", () => ({ blockedEitherWay: jest.fn().mockResolvedValue(false) }))
// The badges and the owner's photo states are read through their own queries; this file is about the age and orientation gates.
jest.mock("@/lib/profile-badges", () => ({ profileBadges: jest.fn().mockResolvedValue([]) }))
jest.mock("@/lib/photo-checks", () => ({
  ...jest.requireActual("@/lib/photo-checks"),
  photoStatesFor: jest.fn().mockResolvedValue([]),
}))
// Tier B is written by `writeTierB`, in its own locked transaction (step 10 review): a seam here.
const mockWriteTierB = jest.fn().mockResolvedValue("written")
jest.mock("@/lib/tier-b", () => ({
  ...jest.requireActual("@/lib/tier-b"),
  writeTierB: (...a: unknown[]) => mockWriteTierB(...a),
}))
const maySeeIdentity = jest.fn().mockResolvedValue(false)
// Every ref here is a raw id, so `identityForRef` is the unscoped gate — which
// is what this file varies. Room handles are covered in room-handles.itest.ts.
jest.mock("@/lib/identity", () => ({
  nonEventRoomCard: async () => null,
  identityForRef: async (viewerId: string, ref: string) => ({
    userId: ref,
    room: null,
    identified: ref === viewerId || (await maySeeIdentity(viewerId, ref)),
  }),
}))

import { NextRequest } from "next/server"
import { GET as getProfile, PUT as putProfile } from "@/app/api/mobile/profiles/[userId]/route"
import { PUT as putPrefs } from "@/app/api/mobile/events/[eventId]/matches/preferences/route"

const USER = "11111111-1111-1111-1111-111111111111"
const EVENT = "22222222-2222-2222-2222-222222222222"

const profileReq = (body: unknown) =>
  new NextRequest(`https://api.blendn.app/api/mobile/profiles/${USER}`, {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })

const prefsReq = (body: unknown) =>
  new NextRequest(`https://api.blendn.app/api/mobile/events/${EVENT}/matches/preferences`, {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ userId: USER, email: "a@b.com" })
  mockDb.profiles.upsert.mockResolvedValue({})
  mockDb.user.findUnique.mockResolvedValue({
    id: USER,
    email: "a@b.com",
    name: "A",
    image: null,
    profile: null,
    user_interests: [],
  })
  mockDb.event_check_ins.findFirst.mockResolvedValue({ id: "ci1" })
  mockDb.event_match_preferences.upsert.mockResolvedValue({ intent: [], revealed: false })
  mockDb.private_conversations.updateMany.mockResolvedValue({ count: 0 })
})

describe("PUT /profiles/:userId — dating intent", () => {
  it("refuses a 17-year-old", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 17, intent_default: [] })
    const res = await putProfile(profileReq({ intent_default: ["dating"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatch(/18\+/)
    expect(mockDb.profiles.upsert).not.toHaveBeenCalled()
  })

  it("refuses when we have no age at all", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: null, intent_default: [] })
    const res = await putProfile(profileReq({ intent_default: ["dating"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatch(/add your age/i)
  })

  it("allows an adult", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 30, intent_default: [] })
    const res = await putProfile(profileReq({ intent_default: ["dating", "networking"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(200)
  })

  it("accepts an age and a dating intent in the same request", async () => {
    /*
     * The about-you screen sends both at once. Judging the request against the
     * age already on file would refuse a null the user is in the act of
     * filling in — a gate that only ever fires on the first save.
     */
    mockDb.profiles.findUnique.mockResolvedValue({ age: null, intent_default: [] })
    const res = await putProfile(profileReq({ age: 24, intent_default: ["dating"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(200)
  })

  it("does not gate a request that never mentions dating", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 15, intent_default: [] })
    const res = await putProfile(profileReq({ intent_default: ["friendship"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(200)
  })

  it("locks the account on an age lowered under 18, so the two-request bypass never lands", async () => {
    /*
     * The two-request bypass: set 25, tick dating, then set 15. It used to be
     * stripped; since D-027 a new age under 18 locks the account.
     */
    mockDb.profiles.findUnique.mockResolvedValue({ age: 25, intent_default: ["dating", "friendship"] })
    const res = await putProfile(profileReq({ age: 15 }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(403)
    expect((await res.json()).reasonCode).toBe("AGE_RESTRICTED")
    expect(mockStampUnder18).toHaveBeenCalledWith(expect.anything(), [USER], expect.any(Date))
    expect(mockDb.profiles.upsert).not.toHaveBeenCalled()
  })

  it("strips dating when the age is cleared to unknown", async () => {
    // Unknown may not date; clearing the age is the one way left to lose it.
    mockDb.profiles.findUnique.mockResolvedValue({ age: 25, intent_default: ["dating", "friendship"] })
    const res = await putProfile(profileReq({ age: null }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(200)
    expect(mockDb.profiles.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ age: null, intent_default: ["friendship"] }),
      })
    )
  })

  it("leaves the intents alone when the new age still qualifies", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 25, intent_default: ["dating"] })
    await putProfile(profileReq({ age: 26 }), { params: Promise.resolve({ userId: USER }) })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update).not.toHaveProperty("intent_default")
  })
})

describe("PUT /events/:eventId/matches/preferences — dating intent", () => {
  it("refuses a 17-year-old from inside a room", async () => {
    // The bypass this closes: the profile gate alone could be walked around by
    // setting the same value here, which also writes the default via `remember`.
    mockDb.profiles.findUnique.mockResolvedValue({ age: 17 })
    const res = await putPrefs(prefsReq({ intent: ["dating"], remember: true }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(res.status).toBe(403)
    expect(mockDb.event_match_preferences.upsert).not.toHaveBeenCalled()
    expect(mockDb.profiles.update).not.toHaveBeenCalled()
  })

  it("allows an adult", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 22 })
    const res = await putPrefs(prefsReq({ intent: ["dating"] }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(res.status).toBe(200)
    // Keyed on (event_id, user_id), not on whichever check-in row came back:
    // a five-day event gives one person five of those and one answer.
    expect(mockDb.event_match_preferences.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { event_id_user_id: { event_id: EVENT, user_id: USER } },
      })
    )
  })

  it("does not read the profile when intent is not being set", async () => {
    // Reveal-only saves are the common case from the room screen; they should
    // not pay for a lookup the rule does not need.
    await putPrefs(prefsReq({ revealed: true }), { params: Promise.resolve({ eventId: EVENT }) })
    expect(mockDb.profiles.findUnique).not.toHaveBeenCalled()
  })

  it("still requires a check-in before anything else", async () => {
    mockDb.event_check_ins.findFirst.mockResolvedValue(null)
    const res = await putPrefs(prefsReq({ intent: ["dating"] }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatch(/check in/i)
  })
})

describe("PUT /profiles/:userId — orientation and interested_in", () => {
  it("derives interested_in from gender and orientation", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: null,
      orientations: [],
    })
    await putProfile(profileReq({ gender: "woman", orientations: ["straight"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(mockDb.profiles.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ orientations: ["straight"], interested_in: ["man"] }),
      })
    )
  })

  it("lets a client-supplied interested_in win over derivation", async () => {
    /*
     * The precedence that keeps a hand-picked preference from being replaced.
     * Two writers to one column with no ordering is exactly how someone's
     * explicit list becomes a derived empty set on the next save.
     */
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: null,
      orientations: [],
    })
    await putProfile(
      profileReq({ gender: "woman", orientations: ["straight"], interested_in: ["woman", "man"] }),
      { params: Promise.resolve({ userId: USER }) }
    )
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.interested_in).toEqual(["woman", "man"])
  })

  it("leaves interested_in alone when the pair implies nothing", async () => {
    // "Straight" plus "non-binary" has no defined target set, so the column is
    // untouched and the app asks directly — null must not mean "clear it".
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: null,
      orientations: [],
    })
    await putProfile(profileReq({ gender: "non_binary", orientations: ["straight"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update).not.toHaveProperty("interested_in")
    expect(update.orientations).toEqual(["straight"])
  })

  it("re-derives against the stored half when only one is sent", async () => {
    // Saving gender first and orientation second is a legal two-step, and it
    // has to end up in the same place as sending both at once.
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: "man",
      orientations: [],
    })
    await putProfile(profileReq({ orientations: ["gay"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.interested_in).toEqual(["man"])
  })

  it("refuses an orientation that is not on the list", async () => {
    const res = await putProfile(profileReq({ orientations: ["heterosexual"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(400)
  })

  it("refuses prefer_not_to_say combined with another label", async () => {
    const res = await putProfile(
      profileReq({ orientations: ["prefer_not_to_say", "gay"] }),
      { params: Promise.resolve({ userId: USER }) }
    )
    expect(res.status).toBe(400)
  })

  it("refuses a fourth label", async () => {
    const res = await putProfile(
      profileReq({ orientations: ["gay", "queer", "bisexual", "pansexual"] }),
      { params: Promise.resolve({ userId: USER }) }
    )
    expect(res.status).toBe(400)
  })

  /*
   * The deprecated singular, which is the shape every installed build sends.
   *
   * Worth a test rather than a comment because its failure mode is invisible:
   * drop the key from the schema and zod strips it, the request still returns
   * 200, and the field silently stops being stored. Nothing in the response
   * says so.
   */
  it("still accepts the singular `orientation` and stores it as one label", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: "man",
      orientations: [],
    })
    await putProfile(profileReq({ orientation: "gay" }), {
      params: Promise.resolve({ userId: USER }),
    })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.orientations).toEqual(["gay"])
    // And it still reaches derivation, so an old client's save is not a
    // second-class one.
    expect(update.interested_in).toEqual(["man"])
  })

  it("reads a singular null as clearing the labels", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: "man",
      orientations: ["gay"],
    })
    await putProfile(profileReq({ orientation: null }), {
      params: Promise.resolve({ userId: USER }),
    })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.orientations).toEqual([])
  })

  it("lets the array win when a request carries both shapes", async () => {
    // A client that knows about `orientations` is the one whose intent to
    // follow; the singular is what a stale layer underneath it might add.
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: "man",
      orientations: [],
    })
    await putProfile(
      profileReq({ orientation: "gay", orientations: ["bisexual", "queer"] }),
      { params: Promise.resolve({ userId: USER }) }
    )
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.orientations).toEqual(["bisexual", "queer"])
  })
})

describe("PUT /events/:eventId/matches/preferences — remember means one thing at a time", () => {
  beforeEach(() => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 30 })
  })

  it("rememberReveal writes the reveal default and NOT the intent default", async () => {
    /*
     * The bug this splits. `remember` set both, and the app renders that switch
     * under the reveal toggle labelled "Do this at future events too" — so
     * agreeing to be named at future work meetups silently overwrote a
     * person-level intent set on a different screen for a different reason.
     */
    await putPrefs(prefsReq({ intent: ["networking"], revealed: true, rememberReveal: true }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(mockDb.profiles.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { reveal_by_default: true } })
    )
  })

  it("rememberIntent writes the intent default and NOT the reveal default", async () => {
    await putPrefs(prefsReq({ intent: ["networking"], revealed: true, rememberIntent: true }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(mockDb.profiles.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { intent_default: ["networking"] } })
    )
  })

  it("still honours the deprecated `remember` as both", async () => {
    // The shipped build sends this, and an app in the store is a client you
    // cannot upgrade. Removing it the day the split lands would break them.
    await putPrefs(prefsReq({ intent: ["dating"], revealed: true, remember: true }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(mockDb.profiles.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { intent_default: ["dating"], reveal_by_default: true },
      })
    )
  })

  it("writes no profile default when neither flag is sent", async () => {
    await putPrefs(prefsReq({ intent: ["networking"], revealed: true }), {
      params: Promise.resolve({ eventId: EVENT }),
    })
    expect(mockDb.profiles.update).not.toHaveBeenCalled()
  })
})

/*
 * A birth date is a fact; a stored age is a fact with an expiry date. These pin
 * the difference at the routes, because the decay is silent — nothing throws,
 * the gate simply keeps applying last year's answer to this year's person.
 *
 * Dates are built relative to today rather than hardcoded, so the suite does
 * not start failing on a birthday. One day back from today's date puts the
 * birthday just behind us, which makes the age exactly `years` and sidesteps
 * both the leap-day roll and the boundary `ageFrom` is separately tested on.
 */
const dobForAge = (years: number) => {
  const now = new Date()
  const d = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate() - 1))
  return d.toISOString().slice(0, 10)
}

const profileGetReq = () =>
  new NextRequest(`https://api.blendn.app/api/mobile/profiles/${USER}`)

describe("PUT /profiles/:userId — the age is derived, not remembered", () => {
  it("lets someone who signed up at 17 choose dating once they are 19", async () => {
    /*
     * The whole reason the column exists. `profiles.age` still says 17 because
     * that is what they typed two years ago and nothing has ever rewritten it,
     * so the gate went on refusing an adult indefinitely — and the only way out
     * was to lie about their age, which is the opposite of what the gate wants.
     */
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 17,
      date_of_birth: new Date(dobForAge(19)),
      intent_default: [],
    })
    const res = await putProfile(profileReq({ intent_default: ["dating"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(200)
  })

  it("refuses a 17-year-old whose stored age says 30", async () => {
    // The same precedence in the direction that matters for safety. A stale or
    // invented number must not be able to outvote the date.
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      date_of_birth: new Date(dobForAge(17)),
      intent_default: [],
    })
    const res = await putProfile(profileReq({ intent_default: ["dating"] }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(403)
    expect(mockDb.profiles.upsert).not.toHaveBeenCalled()
  })

  it("accepts a birth date and a dating intent in one request", async () => {
    // Onboarding sends both together, same as it does with `age`.
    mockDb.profiles.findUnique.mockResolvedValue({ age: null, date_of_birth: null, intent_default: [] })
    const res = await putProfile(
      profileReq({ dateOfBirth: dobForAge(21), intent_default: ["dating"] }),
      { params: Promise.resolve({ userId: USER }) }
    )
    expect(res.status).toBe(200)
  })

  it("locks the account on the same request when the date makes them 17", async () => {
    // A new birth date under 18 is not stored at all (D-027): the account is stamped instead.
    mockDb.profiles.findUnique.mockResolvedValue({ age: null, date_of_birth: null, intent_default: [] })
    const res = await putProfile(
      profileReq({ dateOfBirth: dobForAge(17), intent_default: ["dating"] }),
      { params: Promise.resolve({ userId: USER }) }
    )
    expect(res.status).toBe(403)
    expect(mockStampUnder18).toHaveBeenCalledWith(expect.anything(), [USER], expect.any(Date))
    expect(mockDb.profiles.upsert).not.toHaveBeenCalled()
  })

  it("writes the date and refreshes the number beside it", async () => {
    // Both, so the fallback stays usable and the dashboard column stays true.
    mockDb.profiles.findUnique.mockResolvedValue({ age: null, date_of_birth: null, intent_default: [] })
    await putProfile(profileReq({ dateOfBirth: dobForAge(28) }), {
      params: Promise.resolve({ userId: USER }),
    })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.date_of_birth).toBeInstanceOf(Date)
    expect(update.age).toBe(28)
  })

  it("locks the account on a corrected birth date that puts them under 18", async () => {
    // The two-request bypass again, walked through the new field: a lock since D-027.
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 25,
      date_of_birth: null,
      intent_default: ["dating", "networking"],
    })
    const res = await putProfile(profileReq({ dateOfBirth: dobForAge(16) }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(403)
    expect(mockStampUnder18).toHaveBeenCalledWith(expect.anything(), [USER], expect.any(Date))
    expect(mockDb.profiles.upsert).not.toHaveBeenCalled()
  })

  it("rejects a malformed date instead of quietly storing nothing", async () => {
    /*
     * `parseDateOfBirth` returns null for junk, and null is indistinguishable
     * from "not sent" at the write. Without the schema refusing it, a typo
     * would save nothing and the person would be told their profile saved.
     */
    for (const bad of ["not-a-date", "2026-02-30", "3000-01-01", dobForAge(130)]) {
      mockDb.profiles.upsert.mockClear()
      const res = await putProfile(profileReq({ dateOfBirth: bad }), {
        params: Promise.resolve({ userId: USER }),
      })
      expect(res.status).toBe(400)
      expect(mockDb.profiles.upsert).not.toHaveBeenCalled()
      expect(mockStampUnder18).not.toHaveBeenCalled()
    }
  })
})

describe("GET /profiles/:userId — the date never leaves the server", () => {
  const profileRow = {
    id: USER,
    age: 17,
    date_of_birth: new Date(dobForAge(19)),
    interests: [],
    onboarded: true,
    work_field: null,
    bio: null,
    occupation: null,
    education: null,
    photos: [],
    location: null,
  }

  it("withholds date_of_birth from the owner's own profile", async () => {
    /*
     * Self is the branch that spreads the row, so it is the one a new column
     * leaks through by default. A birth date is materially more identifying
     * than an age and the client has no use for it — it did not need to be
     * echoed back to be stored.
     */
    mockDb.user.findUnique.mockResolvedValue({
      id: USER,
      email: "a@b.com",
      name: "A",
      image: null,
      createdAt: new Date(),
      profile: profileRow,
      user_interests: [],
    })
    const res = await getProfile(profileGetReq(), { params: Promise.resolve({ userId: USER }) })
    const body = await res.json()
    expect(body.data.profile).not.toHaveProperty("date_of_birth")
    // ...and the age it does return is the derived one, not the stale column.
    expect(body.data.profile.age).toBe(19)
  })

  it("withholds it from a stranger too, and the age with it (D-030)", async () => {
    mockAuth.mockResolvedValue({ userId: "99999999-9999-9999-9999-999999999999", email: "x@y.com" })
    mockDb.user.findUnique.mockResolvedValue({
      id: USER,
      email: "a@b.com",
      name: "A",
      image: null,
      createdAt: new Date(),
      profile: profileRow,
      user_interests: [],
    })
    const res = await getProfile(profileGetReq(), { params: Promise.resolve({ userId: USER }) })
    const body = await res.json()
    expect(body.data.profile).not.toHaveProperty("date_of_birth")
    // Somebody this id does not name: no age, no band, no chip, no join date (a raw id has no room to count over).
    expect(body.data.profile).toMatchObject({ age: null, location: null, ageBand: null, tenure: null })
    expect(body.data).not.toHaveProperty("createdAt")
  })
})

/*
 * Orientation is shown only when two independent things are true.
 *
 * `show_orientation` is consent to show it at all — special-category data under
 * GDPR Article 9, so the column defaults false and silence is not consent.
 * `maySeeIdentity` is *who to*. They are different questions and the design
 * only asked one of them: the Figma frame is a single "Show on profile" switch,
 * which would publish orientation to any caller holding a token.
 *
 * That ordering is what these pin. This app withholds someone's real name and
 * photograph from anyone who has not matched, opened a conversation, or been
 * revealed to. A field more sensitive than a name cannot be less protected than
 * one, so all four combinations are worth stating rather than the happy path.
 */
describe("GET /profiles/:userId — orientation", () => {
  const STRANGER = "99999999-9999-9999-9999-999999999999"

  const rowWith = (show: boolean) => ({
    id: USER,
    age: 30,
    date_of_birth: null,
    orientations: ["bisexual"],
    show_orientation: show,
    gender: "woman",
    interested_in: ["man", "woman"],
    interests: [],
    onboarded: true,
    work_field: null,
    bio: null,
    occupation: null,
    education: null,
    photos: [],
    location: null,
  })

  const asViewer = (viewerId: string, show: boolean) => {
    mockAuth.mockResolvedValue({ userId: viewerId, email: "v@b.com" })
    mockDb.user.findUnique.mockResolvedValue({
      id: USER,
      email: "a@b.com",
      name: "A",
      image: null,
      createdAt: new Date(),
      profile: rowWith(show),
      user_interests: [],
    })
    return getProfile(profileGetReq(), { params: Promise.resolve({ userId: USER }) })
  }

  it("shows it when the switch is on and the viewer may see who they are", async () => {
    maySeeIdentity.mockResolvedValue(true)
    const body = await (await asViewer(STRANGER, true)).json()
    expect(body.data.profile.orientations).toEqual(["bisexual"])
  })

  it("withholds it when the switch is on but the viewer is a stranger", async () => {
    /*
     * The case the design's single switch would have got wrong. Co-presence at
     * an event is enough to send someone a message request; it is deliberately
     * not enough to learn their name, and it is not enough for this either.
     */
    maySeeIdentity.mockResolvedValue(false)
    const body = await (await asViewer(STRANGER, true)).json()
    expect(body.data.profile).not.toHaveProperty("orientations")
  })

  it("withholds it when the switch is off, even from a match", async () => {
    // Consent is the other gate, and it is not implied by a relationship.
    maySeeIdentity.mockResolvedValue(true)
    const body = await (await asViewer(STRANGER, false)).json()
    expect(body.data.profile).not.toHaveProperty("orientations")
  })

  it("withholds it from a stranger with the switch off", async () => {
    maySeeIdentity.mockResolvedValue(false)
    const body = await (await asViewer(STRANGER, false)).json()
    expect(body.data.profile).not.toHaveProperty("orientations")
  })

  it("never shows gender or interested_in, whatever the switch says", async () => {
    /*
     * These are matching *inputs*. The compatibility they compute surfaces as a
     * tag on a card — "Both open to dating" — never as the values behind it.
     * The switch is about orientation and must not quietly widen its neighbours,
     * which is exactly how the original leak happened: a deny-list that shipped
     * this column and `gender` together to any authenticated caller.
     */
    maySeeIdentity.mockResolvedValue(true)
    const body = await (await asViewer(STRANGER, true)).json()
    expect(body.data.profile).not.toHaveProperty("gender")
    expect(body.data.profile).not.toHaveProperty("interested_in")
  })

  it("still shows the owner their own, switch or no switch", async () => {
    // `isSelf` short-circuits `maySeeIdentity`, and the whole row minus the
    // birth date goes back — otherwise the settings screen could not render the
    // switch in the state the person left it.
    maySeeIdentity.mockResolvedValue(false)
    const body = await (await asViewer(USER, false)).json()
    expect(body.data.profile.orientations).toEqual(["bisexual"])
    expect(body.data.profile.show_orientation).toBe(false)
  })
})

/*
 * `reveal_by_default` is settable, and it is still only a suggestion.
 *
 * It was deliberately unwritable, on the reasoning that "being named has to be
 * something a person did in a room, not a profile setting they flipped once".
 * The reasoning holds; the enforcement moved. Locking the field made someone
 * who is happy to be seen re-answer at every door, and told someone who wanted
 * to stay anonymous nothing at all about which state they were in.
 *
 * What replaces it is a warning before the first public check-in and a banner
 * for as long as you are in the room. This pins the half that lives on the
 * server: writing `true` must not, by itself, name anybody anywhere.
 */
describe("PUT /profiles/:userId — check-in visibility", () => {
  it("stores the preference", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({ age: 30, date_of_birth: null, intent_default: [] })
    const res = await putProfile(profileReq({ reveal_by_default: true }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(res.status).toBe(200)
    expect(mockDb.profiles.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ reveal_by_default: true }) })
    )
  })

  it("leaves it alone when the request does not mention it", async () => {
    // Absent means unchanged. A profile save from any other screen must not
    // quietly reset how someone enters rooms.
    mockDb.profiles.findUnique.mockResolvedValue({ age: 30, date_of_birth: null, intent_default: [] })
    await putProfile(profileReq({ bio: "hello" }), { params: Promise.resolve({ userId: USER }) })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update).not.toHaveProperty("reveal_by_default")
  })

  it("can be turned back off", async () => {
    // `false` is a value, not an absence — the conditional spread has to let it
    // through or the setting becomes one-way.
    mockDb.profiles.findUnique.mockResolvedValue({ age: 30, date_of_birth: null, intent_default: [] })
    await putProfile(profileReq({ reveal_by_default: false }), {
      params: Promise.resolve({ userId: USER }),
    })
    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    expect(update.reveal_by_default).toBe(false)
  })
})

/*
 * Every field this route accepts has to reach the database.
 *
 * `show_orientation` shipped with a column, a validator, two read gates and a
 * switch on the onboarding screen — and no line writing it. Turning the switch
 * on returned 200 and changed nothing, which is the exact state it was added to
 * end: orientation collected, feeding `deriveInterestedIn`, shown to nobody.
 *
 * Nothing caught it because it failed in the safe direction. No data was
 * over-exposed; the feature was simply inert, and every existing test asserted
 * on fields that *were* wired. It was found by sending `show_orientation: true`
 * to staging and reading `false` back — the same way three of the eight
 * `date_of_birth` leaks were found.
 *
 * This is the version that does not need a deploy. It is deliberately a loop
 * over the schema rather than one assertion per field, because the failure mode
 * is *a field nobody remembered*, and a hand-written list forgets exactly the
 * same ones the handler does.
 */
describe("PUT /profiles/:userId — accepted means written", () => {
  // Sent by the client → written to the row. Only the renames need an entry;
  // everything else maps to its own name.
  const RENAMED: Record<string, string> = {
    dateOfBirth: "date_of_birth",
    // Deprecated singular, folded into the array. Covered by its own tests
    // above, and it must not be expected as a column of its own.
    orientation: "orientations",
  }

  // Not columns on `profiles`: these are handled elsewhere in the request.
  const NOT_A_PROFILE_COLUMN = new Set(["name"])

  const SAMPLE: Record<string, unknown> = {
    phone: "+919000000000",
    age: 30,
    dateOfBirth: "1996-03-05",
    location: "Bengaluru",
    bio: "a bio",
    occupation: "Designer",
    education: "NID",
    interests: ["design"],
    photos: [],
    goals: ["meet people"],
    looking_for: ["dating"],
    onboarded: true,
    reveal_by_default: true,
    intent_default: ["networking"],
    gender: "woman",
    interested_in: ["man"],
    work_field: "design",
    orientations: ["bisexual"],
    show_orientation: true,
    push_enabled: false,
    show_online: false,
    read_receipts: false,
    share_location: false,
  }

  it("writes every field it accepts", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: null,
      orientations: [],
      photos: [],
    })
    await putProfile(profileReq(SAMPLE), { params: Promise.resolve({ userId: USER }) })

    const update = mockDb.profiles.upsert.mock.calls[0][0].update
    // Tier B (work_field here) goes through `writeTierB`, under the row's lock — written, not dropped.
    const tierB = (mockWriteTierB.mock.calls[0]?.[1] ?? {}) as Record<string, unknown>
    const dropped = Object.keys(SAMPLE)
      .filter((k) => !NOT_A_PROFILE_COLUMN.has(k))
      .map((k) => RENAMED[k] ?? k)
      .filter((column) => !(column in update) && tierB[column] === undefined)

    // Named rather than counted, so the failure says which field is inert.
    expect(dropped).toEqual([])
  })

  it("stores the consent flag it was sent", async () => {
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: null,
      orientations: [],
      photos: [],
    })
    await putProfile(profileReq({ orientations: ["bisexual"], show_orientation: true }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(mockDb.profiles.upsert.mock.calls[0][0].update.show_orientation).toBe(true)
  })

  it("lets it be turned back off", async () => {
    // Withdrawing consent has to be at least as reliable as giving it. A
    // conditional keyed on truthiness rather than on `undefined` would accept
    // the `true` and quietly ignore every `false`.
    mockDb.profiles.findUnique.mockResolvedValue({
      age: 30,
      intent_default: [],
      gender: null,
      orientations: [],
      photos: [],
    })
    await putProfile(profileReq({ show_orientation: false }), {
      params: Promise.resolve({ userId: USER }),
    })
    expect(mockDb.profiles.upsert.mock.calls[0][0].update.show_orientation).toBe(false)
  })
})
