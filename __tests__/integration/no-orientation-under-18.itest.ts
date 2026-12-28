import { NextRequest } from "next/server"

/*
 * No orientation is kept for an account that is not known to be 18+
 * (SCRUM-200). Nobody's is stored any more (SCRUM-1470); what an older row
 * still holds goes with the age. Real route, real rows.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
// No request scope here for `after` to run in.
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: jest.fn() }))
jest.mock("@/lib/tigris", () => ({ deletePrefix: jest.fn().mockResolvedValue(0) }))
import { signAccessToken } from "@/lib/mobile-auth"
import { cleanup, closeDb, db, makeUser } from "./helpers"
// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require("@/app/api/mobile/profiles/[userId]/route") as typeof import("@/app/api/mobile/profiles/[userId]/route")

const users: string[] = []
afterAll(async () => {
  await db.profiles.deleteMany({ where: { id: { in: users } } })
  await cleanup(users, [])
  await closeDb()
})

/** `held`: what the row was given before the answers stopped being stored. */
async function person(label: string, born: { date_of_birth: Date } | { age: number }, held: { orientations?: string[]; interested_in?: string[]; show_orientation?: boolean } = {}) {
  const id = await makeUser(label)
  users.push(id)
  await db.profiles.create({ data: { id, name: label, ...born, ...held } })
  const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  return { id, token: signAccessToken(id, email) }
}

const put = (id: string, token: string, body: unknown) =>
  route.PUT(
    new NextRequest(`http://localhost/api/mobile/profiles/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ userId: id }) }
  )

const seventeen = () => {
  const d = new Date()
  d.setFullYear(d.getFullYear() - 17)
  return d.toISOString().slice(0, 10)
}
const twentyFive = () => {
  const d = new Date()
  d.setFullYear(d.getFullYear() - 25)
  return d.toISOString().slice(0, 10)
}

const HELD = { orientations: ["gay"], interested_in: ["man"], show_orientation: true }

async function expectNoneKept(id: string) {
  const row = await db.profiles.findUniqueOrThrow({ where: { id } })
  expect(row).toMatchObject({ orientations: [], interested_in: [], show_orientation: false })
  return row
}

it("takes them from a 17-year-old with a 200, and writes none of it", async () => {
  const { id, token } = await person("nou-minor", { date_of_birth: new Date(seventeen()) })
  expect((await put(id, token, { ...HELD, bio: "hi" })).status).toBe(200)
  // The rest of the save is still theirs.
  expect((await expectNoneKept(id)).bio).toBe("hi")
})

it("locks an adult who enters a birth date of 17, and takes the orientation with it", async () => {
  const { id, token } = await person("nou-drop", { date_of_birth: new Date(twentyFive()) }, HELD)
  // A new birth date under 18 locks the account (D-027) and keeps none of a child's orientation.
  expect((await put(id, token, { dateOfBirth: seventeen() })).status).toBe(403)
  expect((await expectNoneKept(id)).under_18_since).not.toBeNull()
})

it("takes the stored orientation with it when the age is cleared to unknown", async () => {
  const { id, token } = await person("nou-clear", { age: 25 }, HELD)
  expect((await put(id, token, { age: null })).status).toBe(200)
  await expectNoneKept(id)
})
