import { readFileSync } from "fs"
import { join } from "path"

import { preferredPseudonymFor } from "@/lib/anonymous-names"

/**
 * The board's request half: who may ask, what accepting produces, and the two
 * things that are silent when they break.
 *
 * The gates themselves are pure and tested in `board-gates.test.ts`; the
 * database's invariants are in `board.itest.ts` against real Postgres. What is
 * left — and what is asserted here — is the wiring that no type can hold:
 * whether the accept path actually hands `openConversation` the two pieces of
 * context that make a board conversation safe to render.
 */
const read = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf8")

/*
 * Strip comments before slicing. Three times in this project an assertion has
 * matched its own explanatory prose — the comment above the code said the same
 * words the test looked for, so it kept passing after the code was gone.
 */
const codeOnly = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

const DECIDE = ["app", "api", "mobile", "board", "requests", "[requestId]", "route.ts"]
const SEND = [
  "app", "api", "mobile", "events", "[eventId]", "board", "[postId]", "requests", "route.ts",
]

describe.each(["keyed", "legacy"] as const)("a handle that exists before the room does (%s)", (scheme) => {
  beforeAll(() => {
    process.env.NEXTAUTH_SECRET ??= "board-requests-test-secret-0123456789abcdef"
  })

  it("is stable for one person at one event", () => {
    /*
     * The board is read over days. A name that changed between two reads would
     * make the person who offered a seat yesterday a stranger today.
     */
    const a = preferredPseudonymFor("event-1", "user-1", scheme)
    expect(preferredPseudonymFor("event-1", "user-1", scheme)).toBe(a)
  })

  it("is different at the next event, which is the whole point", () => {
    /*
     * One handle across events is the cross-event correlation the pseudonyms
     * exist to prevent — `pseudonymAvatar.ts` states it in as many words about
     * seeding on a user id, and the same argument applies to the name.
     */
    expect(preferredPseudonymFor("event-1", "user-1", scheme)).not.toBe(
      preferredPseudonymFor("event-2", "user-1", scheme)
    )
  })

  it("differs between two people at one event", () => {
    /*
     * A board where everybody renders identically is the state this replaced:
     * the room handle is minted at check-in, and the board is what happens
     * before check-in, so every post fell back to the literal "Attendee".
     */
    const names = new Set(
      ["u1", "u2", "u3", "u4", "u5", "u6"].map((u) => preferredPseudonymFor("event-1", u, scheme))
    )
    expect(names.size).toBeGreaterThan(1)
    expect(names.has("Attendee")).toBe(false)
  })
})

describe("the keyed handle (SCRUM-517)", () => {
  it("cannot be computed from the ids alone: it changes with the server's secret", () => {
    /*
     * The legacy hash was FNV-1a of `eventId:userId`, so anybody holding a
     * friend's account id could compute their board name. The keyed one needs
     * the secret, and is not the legacy name.
     */
    const before = process.env.NEXTAUTH_SECRET
    const names = new Set<string>()
    try {
      for (const secret of ["secret-one-0123456789abcdef0123", "secret-two-0123456789abcdef0123", "secret-3-0123456789abcdef012345"]) {
        process.env.NEXTAUTH_SECRET = secret
        names.add(preferredPseudonymFor("event-1", "user-1", "keyed"))
      }
    } finally {
      process.env.NEXTAUTH_SECRET = before
    }
    expect(names.size).toBeGreaterThan(1)
  })

  it("refuses to derive without a secret rather than fall back to an unkeyed hash", () => {
    const before = process.env.NEXTAUTH_SECRET
    delete process.env.NEXTAUTH_SECRET
    try {
      expect(() => preferredPseudonymFor("event-2", "user-9", "keyed")).toThrow(/NEXTAUTH_SECRET/)
    } finally {
      process.env.NEXTAUTH_SECRET = before
    }
  })

  it("is chosen per event, so an event already running keeps its board's names", () => {
    const src = codeOnly(read("lib", "anonymous-names.ts"))
    expect(src).toMatch(/event && event\.created_at < KEYED_PSEUDONYMS_FROM \? "legacy" : "keyed"/)
    const board = codeOnly(read("lib", "board-access.ts"))
    expect(board).toContain("const scheme = await pseudonymSchemeFor(eventId, client)")
  })
})

describe("the board handle at check-in", () => {

  it("is a preference at check-in, not an override", () => {
    /*
     * Uniqueness is enforced per chat group and must stay that way — 6,480
     * combinations means a 200-person room collides with near certainty, and
     * the write has no `P2002` catch. So the board handle is used only when it
     * is free, and the existing fallback runs when it is not.
     */
    const src = codeOnly(read("lib", "anonymous-names.ts"))
    const fn = src.slice(src.indexOf("export async function generateUniqueAnonymousName"))
    expect(fn).toMatch(/const preferred = preferredPseudonymFor\(\s*preferFor\.eventId,\s*preferFor\.userId,\s*await pseudonymSchemeFor\(preferFor\.eventId\)\s*\)/)
    expect(fn).toContain("if (!existingNames.has(preferred)) return preferred")
  })

  it("is what check-in asks for, so the board name survives the doors", () => {
    /*
     * Without this the room renames somebody on arrival, and the person they
     * arranged to travel with cannot find them. The board route's own comment
     * has promised this continuity since it was written; until this line it
     * described behaviour the code did not have.
     */
    // The door's seat moved to lib/check-in-core.ts (step 4), shared by Go Live.
    const src = codeOnly(read("lib", "check-in-core.ts"))
    expect(src).toContain("claimAnonymousName(chatGroupId, rejoin, { eventId, userId })")
    expect(src).toMatch(/\{ eventId, userId \}\s*\)\s*\n\s*\n\s*await db\.chat_groups\.update/)
  })
})

describe("you cannot ask somebody who has not posted", () => {
  it("takes the recipient from the post, never from the request body", () => {
    /*
     * The rule is structural rather than a check: `board_requests.post_id` is
     * required and `to_user_id` is read off the post, so there is no path that
     * forgets it. This asserts the absence of the thing that would undo it —
     * a recipient in the payload — because that is what a later "let me ask
     * anyone" feature would add, and it would arrive looking harmless.
     */
    const src = codeOnly(read(...SEND))
    /*
     * Sliced to the handler, not to the `// POST` comment above it: `codeOnly`
     * has already removed that, `indexOf` returns -1, and `slice(n, -1)` then
     * hands back almost the whole file — which contains `to_user_id` further
     * down and passed for the wrong reason. Caught by running it.
     */
    const schema = src.slice(
      src.indexOf("const requestSchema"),
      src.indexOf("export async function POST")
    )
    expect(schema).not.toMatch(/recipientId|toUserId|to_user_id/)
    expect(src).toContain("to_user_id: post.author_id")
  })

  it("refuses a request against a deleted post, in the query", () => {
    // Soft deletion is only a deletion if every read honours it.
    const src = codeOnly(read(...SEND))
    const lookup = src.slice(src.indexOf("db.board_posts.findFirst"))
    expect(lookup.slice(0, lookup.indexOf("})"))).toContain("deleted_at: null")
  })

  it("consults blocks in both directions", () => {
    /*
     * The half that gets missed is the reverse one: somebody you blocked must
     * not be able to reach you either. `hiddenInRooms` (lib/room-people.ts:
     * `keptApartIn`, blocks both ways, plus closed pairs, the reported and
     * friends, SCRUM-1476) is both.
     */
    expect(codeOnly(read(...SEND))).toContain("hiddenInRooms(user.userId)).has(post.author_id)")
  })
})

describe("accepting opens a conversation that can be told apart from a match", () => {
  it("passes the board request as the conversation's origin", () => {
    /*
     * THE guard on this PR. Drop `boardRequestId` and `cameFromMatch` falls
     * through to its pseudonym test — which is true for a board conversation,
     * because a board conversation has to be pseudonymous — so the client
     * draws the match opener on two people who agreed to share a car.
     *
     * Nothing else catches it: the argument is optional on `openConversation`
     * (two of its three callers have no board request), so removing it
     * typechecks, and every behavioural assertion about the conversation still
     * passes because the conversation is still correctly created.
     */
    const src = codeOnly(read(...DECIDE))
    const call = src.slice(src.indexOf("openConversation("))
    const args = call.slice(0, call.indexOf("\n    )"))
    expect(args).toContain("boardRequestId: requestId")
  })

  it("passes pseudonyms, because the fallback is the real name", () => {
    /*
     * `displayNameInConversation` returns the real name when there is no
     * pseudonym. So a board conversation opened without them hands over both
     * real names at the moment of acceptance.
     */
    const src = codeOnly(read(...DECIDE))
    const call = src.slice(src.indexOf("openConversation("))
    expect(call.slice(0, call.indexOf("\n    )"))).toContain("pseudonyms")
    expect(src).toContain("boardPseudonyms(boardRequest.event_id")
  })

  it("claims the request with the status in the predicate", () => {
    /*
     * The read above the claim is not a lock, so two taps — or a decline racing
     * an accept — both pass it. `updateMany` with the status in the where
     * clause means exactly one writes and the loser is told the truth rather
     * than silently overwriting the first answer.
     */
    const src = codeOnly(read(...DECIDE))
    const claims = src.match(/(?:db|tx)\.board_requests\.updateMany\(\{[\s\S]*?\}\)/g) ?? []
    // In the WHERE, not anywhere in the call: a revert's `data: { status:
    // "pending" }` once satisfied a bare-string count with the predicate gone.
    // The decline claims a pending row; the accept claims a LIVE one, which is
    // pending plus its event and post still up (`liveRequest`).
    expect(claims.filter((c) => c.includes('where: { id: requestId, status: "pending" }')).length).toBeGreaterThanOrEqual(1)
    expect(claims.some((c) => /tx\.board_requests\.updateMany\(\{\s*where: \{ id: requestId, \.\.\.liveRequest\(now\) \}/.test(c))).toBe(true)
  })

  it("opens the conversation inside the claim's transaction", () => {
    /*
     * Unmatching is permanent, so `openConversation` throws on a closed pair.
     * Claimed and seated in one transaction and opened in another, a failure
     * between them left an accepted ask and a spent seat with no conversation
     * behind them — and the hand-written give-back was two more writes that
     * could fail on their own. Opened with the transaction's client, a
     * failure undoes all three.
     */
    const src = codeOnly(read(...DECIDE))
    const txn = src.slice(src.indexOf("db.$transaction(async (tx) => {"))
    expect(txn.length).toBeLessThan(src.length)
    const call = txn.slice(txn.indexOf("openConversation("))
    // The last argument of the call, the transaction's client (it may sit in a
    // ternary: a pair who are friends or already talk get no new conversation).
    expect(call).toMatch(/\.\.\.\(swapOnAccept && \{ revealed: \[boardRequest\.from_user_id, boardRequest\.to_user_id\] \}\),\s*\},\s*tx\s*\)/)
  })

  it("lets a decision happen after doors", () => {
    /*
     * The board closes at doors; answering it does not. Somebody asked five
     * minutes before the doors opened and is owed an answer during the evening,
     * not a closed screen. Asserted as the absence of the check that would do
     * it.
     *
     * This used to be argued from the cap — that an undecided request would
     * hold a slot for ever. That reason is gone: the cap counts live requests,
     * so a lapsed ask releases its slot on its own. The behaviour is unchanged
     * and the premise was not, which is how this file would have acquired the
     * twenty-first comment in this project that argues for something true from
     * something that stopped being true.
     */
    const src = codeOnly(read(...DECIDE))
    expect(src).not.toContain("start_time")
  })

  it("refuses to accept an ask with nothing left to answer", () => {
    /*
     * The event ends and nothing writes `status` — so the request is `pending`
     * for ever, and without this the server would accept months later what the
     * client draws as closed. One question, two answers, which is the disease
     * this codebase's register is mostly a list of.
     *
     * Pinned on the PRODUCER, not the consumer: asserting only that some error
     * copy exists would stay green if the guard's condition were replaced with
     * a constant. `isLiveRequest` is the shared rule the list route and the cap
     * both read, so this fails if the route starts answering for itself.
     */
    const src = codeOnly(read(...DECIDE))
    expect(src).toContain("isLiveRequest")
    expect(src).toMatch(/action === "accept" && !isLiveRequest\(/)
    // ...and it must read the row, not a value it invented.
    expect(src).toContain("event: { select: { end_time: true } }")
    expect(src).toContain("post: { select: { deleted_at: true, spaces_left: true, body: true } }")
  })
})

describe("the push says that something happened, not what", () => {
  it("carries neither the pseudonym nor the message", () => {
    /*
     * A board request is the one message in this product sent to somebody who
     * has not agreed to hear from the sender at all, and all of it renders on a
     * lock screen other people can see. The match copy was stripped of even a
     * pseudonym for exactly this reason; DM and group pushes were not, and that
     * is a live finding rather than a precedent to follow.
     */
    const src = codeOnly(read("lib", "push-notifications.ts"))
    for (const helper of ["notifyBoardRequest(", "notifyBoardRequestAccepted("]) {
      const fn = src.slice(src.indexOf(`export async function ${helper}`))
      /*
       * The two lines a person actually reads. Scoped to them rather than the
       * whole function because `channelId: "messages"` matches /message/ and
       * made this pass for a reason unrelated to what it asserts.
       */
      const copy = (fn.match(/(title|body): "[^"]*"/g) ?? []).join(" ")
      expect(copy).not.toMatch(/pseudonym|anonymous|\bname\b|\bsaid\b|\bwrote\b/)
      expect(copy.length).toBeGreaterThan(0)
    }
  })
})
