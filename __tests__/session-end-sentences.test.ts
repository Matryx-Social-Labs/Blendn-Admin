/**
 * Two sentences the phone app reads word for word. An installed build that gets no reason code tells why a session ended,
 * or why a sign-in was refused, from the text (`lib/sessionEnd.ts` in the app's repo, `Matryx-Social-Labs/Blendn`), and
 * pins its own copy in `__tests__/sessionEndSentences.test.ts` there. Reworded here alone, those builds tell a suspended
 * person only that they were signed out (SCRUM-93). To change one, change both pins, and keep the first words.
 *
 * The third sentence it reads, "Account not found", is pinned through the Google and Apple routes in
 * `integration/flow15-system-codes.itest.ts`.
 */
process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"

// `jose` ships ESM-only and ts-jest can't transform it; only Apple token verification reaches it.
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("@/lib/db", () => ({ db: {} }))

import { accountRefusal } from "@/lib/account-refusal"

it.each([
  ["suspended", "This account has been suspended. Contact support@blendn.app if you think that’s a mistake."],
  ["staff", "This app is for attendees. Organizers, venue owners and sponsors sign in at the dashboard."],
] as const)("a %s account: a 403 FORBIDDEN with the sentence the app reads", async (reason, sentence) => {
  const refused = accountRefusal(reason)
  expect(refused.status).toBe(403)
  expect(await refused.json()).toMatchObject({ errorCode: "FORBIDDEN", error: sentence })
})
