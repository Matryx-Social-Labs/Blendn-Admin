const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
jest.mock("@/lib/logger", () => ({ logger }))

import { classifyMessages, SMALL_ROOM_MESSAGES } from "@/lib/sentiment/classify"

/**
 * D-066 item 2: in a room under `SMALL_ROOM_MESSAGES`, a line the word list would settle as neutral chatter goes to the
 * model in the normal batch. Nine of the pilot's ten lines were settled that way and never read; in a small room every
 * line is most of the mood. A big room keeps the shortcut, and the word list's positives and negatives settle as before.
 */
const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>()
const idsIn = (init: RequestInit): string[] =>
  (JSON.parse(JSON.parse(String(init.body)).messages[1].content) as Array<{ id: string }>).map((m) => m.id)
const sent = (): string[] => fetchMock.mock.calls.flatMap(([, init]) => idsIn(init))
const reply = (results: unknown[]) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ results }) } }] }), { status: 200 })
const positiveFor = (ids: string[]) => ids.map((id) => ({ id, sentiment: "positive", category: "other", topic: null, confidence: 0.9 }))

const CHATTER = "this is lit" // settles as neutral chatter on the word list (sentiment-oracle.test.ts) until D-066
const PLAIN = "anyone getting there early?" // neutral chatter on the word list, before and after
const PRAISE = "the sound was incredible" // a word-list positive

const savedKey = process.env.OPENAI_API_KEY
beforeEach(() => {
  process.env.OPENAI_API_KEY = "test-key"
  fetchMock.mockReset()
  fetchMock.mockImplementation(async (_url, init) => reply(positiveFor(idsIn(init))))
  jest.spyOn(global, "fetch").mockImplementation(fetchMock as unknown as typeof fetch)
  logger.error.mockClear()
})
afterEach(() => {
  jest.restoreAllMocks()
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY = savedKey
})

describe("a small room's chatter reaches the model (D-066)", () => {
  it("the constant is 50 messages", () => {
    expect(SMALL_ROOM_MESSAGES).toBe(50)
  })

  it("sends a word-list-neutral line in a 10-message room, and keeps the model's label", async () => {
    const out = await classifyMessages([{ id: "a", text: PLAIN, room: "r", roomMessages: 10 }])
    expect(sent()).toEqual(["a"])
    expect([...out]).toEqual([expect.objectContaining({ id: "a", sentiment: "positive", source: "llm" })])
  })

  it("sends it at 49 messages, not at 50", async () => {
    await classifyMessages([
      { id: "under", text: PLAIN, room: "small", roomMessages: SMALL_ROOM_MESSAGES - 1 },
      { id: "at", text: PLAIN, room: "big", roomMessages: SMALL_ROOM_MESSAGES },
    ])
    expect(sent()).toEqual(["under"])
  })

  it("settles the same line in a 500-message room on the word list, with no call", async () => {
    const out = await classifyMessages([{ id: "a", text: PLAIN, room: "r", roomMessages: 500 }])
    expect(fetchMock).not.toHaveBeenCalled()
    expect([...out]).toEqual([expect.objectContaining({ id: "a", sentiment: "neutral", category: "other", source: "lexicon", confidence: 0.8 })])
  })

  it("settles a word-list positive in a small room as today, with no call", async () => {
    const out = await classifyMessages([{ id: "a", text: PRAISE, room: "r", roomMessages: 3 }])
    expect(fetchMock).not.toHaveBeenCalled()
    expect([...out]).toEqual([expect.objectContaining({ id: "a", sentiment: "positive", source: "lexicon" })])
  })

  it("batches a small room's chatter with the lines the word list declined, one call", async () => {
    await classifyMessages([
      { id: "plain", text: PLAIN, room: "r", roomMessages: 12 },
      { id: "lit", text: CHATTER, room: "r", roomMessages: 12 },
      { id: "emoji", text: "🔥🔥", room: "r", roomMessages: 12 },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sent().sort()).toEqual(["emoji", "lit", "plain"])
  })

  it("a caller that gives no room size keeps today's shortcut", async () => {
    await classifyMessages([{ id: "a", text: PLAIN, room: "r" }])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("with no model, a small room's chatter gets the word list's fallback and nothing throws", async () => {
    delete process.env.OPENAI_API_KEY
    const out = await classifyMessages([{ id: "a", text: PLAIN, room: "r", roomMessages: 10 }])
    expect(fetchMock).not.toHaveBeenCalled()
    expect([...out]).toEqual([expect.objectContaining({ id: "a", sentiment: "neutral", category: "other", source: "lexicon", confidence: 0.3 })])
  })
})
