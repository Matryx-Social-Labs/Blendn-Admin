/**
 * Two sentences the phone app reads by their first words (`lib/sessionEnd.ts` and `lib/accountStateCopy.ts` in its repo,
 * `Matryx-Social-Labs/Blendn`): a build that does not read `reasonCode` tells the two accounts apart by them, and every
 * build takes the suspended screen's title off the front of the first. The app pins its own copy in
 * `__tests__/sessionEndSentences.test.ts` there. To change one, change both pins, and keep the first words.
 *
 * The third sentence it reads, "Account not found", is pinned through the Google and Apple routes in
 * `integration/flow15-system-codes.itest.ts`.
 */

// `jose` ships ESM-only and ts-jest can't transform it; only Apple token verification reaches it.
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { accountRefusal } from "@/lib/account-refusal"

it.each([
  ["suspended", "This account has been suspended. Contact support@blendn.app if you think that’s a mistake."],
  ["staff", "This app is for attendees. Organizers, venue owners and sponsors sign in at the dashboard."],
] as const)("a %s account: a 403 FORBIDDEN with the sentence the app reads", async (reason, sentence) => {
  const refused = accountRefusal(reason)
  expect(refused.status).toBe(403)
  expect(await refused.json()).toMatchObject({ errorCode: "FORBIDDEN", error: sentence })
})
