import { NextRequest } from "next/server"

/*
 * A block reaches a person's interests (SCRUM-299): whoever made it, the read
 * answers as it does for an id nobody has. Real route, real rows, and each
 * pair reads the list before the block (the control).
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
import { signAccessToken } from "@/lib/mobile-auth"
import { closeDb, cleanup, db, makeUser, testId } from "./helpers"
// eslint-disable-next-line @typescript-eslint/no-require-imports
const interests = require("@/app/api/mobile/profiles/[userId]/interests/route") as typeof import("@/app/api/mobile/profiles/[userId]/interests/route")

const users: string[] = []
let categoryId = ""
const INTEREST = "Exhibitions"

beforeAll(async () => {
  const slug = testId("ihb-category")
  categoryId = (await db.categories.create({ data: { name: INTEREST, slug }, select: { id: true } })).id
})

afterAll(async () => {
  await db.blocked_users.deleteMany({ where: { OR: [{ blocker_id: { in: users } }, { blocked_id: { in: users } }] } })
  await db.user_interests.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, [])
  if (categoryId) await db.categories.delete({ where: { id: categoryId } })
  await closeDb()
})

async function personWithInterest(label: string) {
  const id = await makeUser(testId(label))
  users.push(id)
  await db.user_interests.create({ data: { user_id: id, category_id: categoryId } })
  return id
}

async function readInterests(ownerId: string, asUserId: string) {
  const { email } = await db.user.findUniqueOrThrow({ where: { id: asUserId }, select: { email: true } })
  const res = await interests.GET(
    new NextRequest(`http://localhost/api/mobile/profiles/${ownerId}/interests`, {
      headers: { authorization: `Bearer ${signAccessToken(asUserId, email)}` },
    }),
    { params: Promise.resolve({ userId: ownerId }) }
  )
  return { status: res.status, body: await res.json() }
}

const names = (r: { body: { data: { interests: { name: string }[] } } }) => r.body.data.interests.map((i) => i.name)

it("answers the person you blocked as an id nobody has: an empty list, and nothing about your interests", async () => {
  // The caller is the blocked party, so this is the case that needs the
  // reverse arm of blockedEitherWay (blocker_id: them, blocked_id: you).
  const owner = await personWithInterest("ihb-owner")
  const blocked = await personWithInterest("ihb-blocked")
  expect(names(await readInterests(owner, blocked))).toEqual([INTEREST])
  await db.blocked_users.create({ data: { blocker_id: owner, blocked_id: blocked } })

  const nobody = await readInterests(testId("nobody"), blocked)
  expect(nobody).toMatchObject({ status: 200, body: { data: { interests: [] } } })
  expect(await readInterests(owner, blocked)).toEqual(nobody)
})

it("answers the blocker the same way, reading the person they blocked", async () => {
  const blocker = await personWithInterest("ihb-blocker")
  const target = await personWithInterest("ihb-target")
  expect(names(await readInterests(target, blocker))).toEqual([INTEREST])
  await db.blocked_users.create({ data: { blocker_id: blocker, blocked_id: target } })

  expect(await readInterests(target, blocker)).toEqual(await readInterests(testId("nobody"), blocker))
})

it("still serves a stranger with no block, and the owner their own list", async () => {
  const owner = await personWithInterest("ihb-open")
  const stranger = await personWithInterest("ihb-stranger")

  const asStranger = await readInterests(owner, stranger)
  expect(asStranger.status).toBe(200)
  expect(names(asStranger)).toEqual([INTEREST])

  // A block elsewhere does not stop you reading yourself.
  const other = await personWithInterest("ihb-other")
  await db.blocked_users.create({ data: { blocker_id: owner, blocked_id: other } })
  expect(names(await readInterests(owner, owner))).toEqual([INTEREST])
})
