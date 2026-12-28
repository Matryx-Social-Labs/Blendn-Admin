import { NextRequest } from "next/server"

/*
 * "Looking for: dating" is recorded for nobody: under 18 it never was
 * (SCRUM-294), and dating is not offered (SCRUM-1470). `looking_for` is free
 * text, so the word is found however it is written. The save itself stands.
 * Real route, real rows.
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

async function person(label: string, dob: string) {
  const id = await makeUser(label)
  users.push(id)
  await db.profiles.create({ data: { id, name: label, date_of_birth: new Date(dob) } })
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

const yearsAgo = (years: number) => {
  const d = new Date()
  d.setFullYear(d.getFullYear() - years)
  return d.toISOString().slice(0, 10)
}

it.each([["a 17-year-old", 17], ["an adult", 25]])("drops 'looking for: dating' from %s, in any case, and keeps the other choices", async (_who, years) => {
  const { id, token } = await person(`ndl-${years}`, yearsAgo(years))
  for (const [looking_for, stored] of [
    [["dating"], []],
    [["friendship", "Dating"], ["friendship"]],
    [[" DATING ", "travel"], ["travel"]],
    [["friendship", "travel"], ["friendship", "travel"]],
  ]) {
    expect((await put(id, token, { looking_for })).status).toBe(200)
    expect((await db.profiles.findUniqueOrThrow({ where: { id } })).looking_for).toEqual(stored)
  }
})

it("locks an adult who enters a birth date of 17, so the account is in no pool", async () => {
  // A new birth date under 18 locks the account (D-027), so the "set 25, then
  // set 17" route to a minor in the pool is closed at the door.
  const { id, token } = await person("ndl-drop", yearsAgo(25))
  expect((await put(id, token, { dateOfBirth: yearsAgo(17) })).status).toBe(403)
  expect((await db.profiles.findUniqueOrThrow({ where: { id } })).under_18_since).not.toBeNull()
})

// No date of birth: the age is the stored number, or unknown (OAuth accounts).
async function personByAge(label: string, age: number | null) {
  const id = await makeUser(label)
  users.push(id)
  await db.profiles.create({ data: { id, name: label, age } })
  const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  return { id, token: signAccessToken(id, email) }
}

it("locks an account that enters an age number under 18", async () => {
  const { id, token } = await personByAge("ndl-agenum", 25)
  expect((await put(id, token, { age: 15 })).status).toBe(403)
  expect((await db.profiles.findUniqueOrThrow({ where: { id } })).under_18_since).not.toBeNull()
})

it("needs no age for it: 200, and nothing stored", async () => {
  const { id, token } = await personByAge("ndl-noage", null)
  expect((await put(id, token, { looking_for: ["Dating"] })).status).toBe(200)
  expect((await db.profiles.findUniqueOrThrow({ where: { id } })).looking_for).toEqual([])
})
