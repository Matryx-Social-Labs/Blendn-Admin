/*
 * A threat phrase (`THREAT_PHRASES`) gets, on every surface the keyword list
 * reads, the answer a hide-tier swear word gets there today: hidden or refused
 * where such a word is, flagged and let through on a name or a bio, never a
 * strike, and on a direct message by the keyword path alone (no model call).
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("@/lib/moderation/spam-detector", () => ({ ...jest.requireActual("@/lib/moderation/spam-detector"), checkSpam: jest.fn(async () => null) }))
jest.mock("@/lib/db", () => ({ db: {} }))
jest.mock("@/lib/socket-server", () => ({}))
jest.mock("@/lib/tigris", () => ({ readableUrl: jest.fn() }))
jest.mock("@/lib/audit-log", () => ({ auditLog: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }))
const mockCheck = jest.fn()
jest.mock("@/lib/moderation/openai-moderation", () => ({
  checkTextContent: (...a: unknown[]) => mockCheck(...a),
  checkImageContent: jest.fn(),
  notChecked: (reason: string) => ({ checked: false, reason }),
}))

import { screenDirectMessage } from "@/lib/dm-moderation"
import { checkBoardText } from "@/lib/board-access"
import { preSaveCheck } from "@/lib/moderation"
import { identityTextVerdict, objectionableText, screenUserText } from "@/lib/moderation/user-text"

/** A threat phrase, and a word on the hide tier that is not on the identity list (so a name with it is flagged, not refused). */
const THREAT = "tera ghar pata hai mujhe"
const SWEAR = "gaand"
const NAME_SAFE = "Asha"

beforeEach(() => mockCheck.mockReset())

describe("a threat phrase on each surface", () => {
  it("room send: hidden before the save, not a strike, as a swear word is", () => {
    const threat = preSaveCheck(THREAT).hide
    expect(threat).toMatchObject({ autoMute: false, result: { action: "hide", categories: { threat: 0.9 } } })
    expect(threat?.autoMute).toBe(preSaveCheck(SWEAR).hide?.autoMute)
  })

  it("direct message: hidden by the keyword path, as a swear word is, with no model call", async () => {
    const screen = (text: string) => screenDirectMessage({ senderId: "u1", conversationId: "c1", text })
    const fetchSpy = jest.spyOn(global, "fetch")
    await expect(screen(THREAT)).resolves.toEqual(await screen(SWEAR))
    await expect(screen(THREAT)).resolves.toEqual({ verdict: "hide", status: "hidden" })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(mockCheck).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("Lobby post: refused, as a swear word is, before the model is asked", async () => {
    await expect(checkBoardText(THREAT)).resolves.toEqual(await checkBoardText(SWEAR))
    await expect(checkBoardText(THREAT)).resolves.toMatchObject({ unchecked: false })
    expect(mockCheck).not.toHaveBeenCalled()
  })

  it("message request and Tonight answer: refused, as a swear word is", () => {
    expect(objectionableText(THREAT)).toMatchObject({ action: "hide" })
    for (const surface of ["message_request", "tonight_answer"] as const) {
      expect(screenUserText(null, surface, { text: THREAT })).toEqual(screenUserText(null, surface, { text: SWEAR }))
      expect(screenUserText(null, surface, { text: THREAT })).toEqual({ field: "text" })
    }
  })

  it("name or bio: flagged and let through, never refused", () => {
    expect(identityTextVerdict(`${NAME_SAFE} ${THREAT}`)).toMatchObject({ action: "flag" })
    expect(identityTextVerdict(`${NAME_SAFE} ${SWEAR}`)).toMatchObject({ action: "flag" })
    expect(screenUserText(null, "profile", { bio: THREAT })).toBeNull()
  })
})
