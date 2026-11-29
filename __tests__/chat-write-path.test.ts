import { readFileSync } from "fs"
import { join } from "path"

/**
 * Two handlers on one resource, disagreeing about one person and one message.
 *
 * `chat_messages` has two write paths for the same group. They differed on who
 * may write and on whether the message is delivered — so the room's behaviour
 * depended on which screen you were looking at.
 */

const ROOT = join(__dirname, "..")

const code = (rel: string) =>
  readFileSync(join(ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")

const EVENT_CHAT = "app/api/mobile/events/[eventId]/chat/route.ts"

describe("C6 — GET and POST agree about who may write", () => {
  it("asks one rule in both handlers: who the room admits (D-064)", () => {
    /*
     * The GET resolved an entitlement that admitted an RSVP or a saved event
     * and reported `write.allowed: true`, while the POST hand-rolled its own
     * check-in test, so the composer opened and the send was refused. Then
     * both admitted an RSVP from anywhere (SCRUM-1545). One rule now
     * (`eventRoomAdmits`, through `admittedTo`): asked once per handler, and
     * the lazy room creation asks the same thing (`mayOpenRoom`) in both.
     */
    const src = code(EVENT_CHAT)
    expect((src.match(/admittedTo\(authUser\.userId, \{ kind: "event", event: roomEvent \}\)/g) ?? []).length).toBe(2)
    expect((src.match(/await mayOpenRoom\(eventId, authUser\.userId\)/g) ?? []).length).toBe(2)
    expect(src).not.toMatch(/resolveEntitlement|entitlementAdmits|event_rsvps|event_favorites/)
  })

  it("no longer gates the write on a bare check-in lookup", () => {
    const src = code(EVENT_CHAT)
    expect(src).not.toMatch(/checkIn\?\.status !== "checked_in"/)
  })
})

describe("C5 — a persisted message is a delivered message", () => {
  it("delivers from the event-chat write path", () => {
    /*
     * This handler wrote the row and stopped. No socket emit, no push — so a
     * message sent from the event chat screen was invisible to everyone else
     * until they re-polled, and for anyone with the room already open, never.
     * The sibling endpoint, writing the same table for the same group, has
     * always done both.
     */
    expect(code(EVENT_CHAT)).toMatch(/await deliverToRoom\(\{/)
  })

  it("delivers after moderation, never before", () => {
    /*
     * Emitting first and moderating after creates a window where flagged
     * content is briefly visible to the room. That was a real bug here once.
     */
    const src = code(EVENT_CHAT)
    const moderation = src.indexOf("moderation_status: \"clean\"")
    const delivery = src.indexOf("await deliverToRoom({")
    expect(moderation).toBeGreaterThan(-1)
    expect(delivery).toBeGreaterThan(moderation)
  })

  it("has one implementation of delivery, not two", () => {
    /*
     * Copying the block into the second route would have made two paths that
     * both deliver — better, and still two. The duplication is what let them
     * diverge in the first place.
     */
    const shared = code("lib/room-delivery.ts")
    expect(shared).toMatch(/export async function deliverToRoom/)
    for (const route of [EVENT_CHAT, "app/api/mobile/chat/groups/[chatGroupId]/messages/route.ts"]) {
      expect(code(route)).not.toMatch(/emitChatMessage\(/)
    }
  })

  it("never throws, because the message is already committed", () => {
    /*
     * A failed push must not turn a delivered message into a 500 for the
     * sender, and a failed emit must not stop the push.
     */
    const src = code("lib/room-delivery.ts")
    expect((src.match(/catch \(error\) \{/g) ?? []).length).toBe(3)
    expect(src).toMatch(/Promise<void>/)
  })
})
