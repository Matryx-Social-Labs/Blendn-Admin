import lines from "./fixtures/threat-phrase-lines.json"
import { checkKeywords, threatPhrasesIn, THREAT_PHRASES } from "@/lib/moderation/keyword-filter"

/*
 * The threat phrases the keyword list hides (`THREAT_PHRASES`), against two
 * fixtures: lines each phrase must catch, and banter and ordinary event talk no
 * phrase may catch ("I'll kill you if you finish the biryani", "I'll find you
 * after the party", "maar dala yaar that set"). A phrase that catches one of the
 * second set is tightened or cut.
 */
const caught = lines.caught.map((l) => l.text)
const notCaught = lines.not_caught.map((l) => l.text)

describe("THREAT_PHRASES", () => {
  it.each(Object.keys(THREAT_PHRASES))("%s catches at least one fixture line", (name) => {
    expect(caught.filter((line) => threatPhrasesIn(line).includes(name)).length).toBeGreaterThan(0)
  })

  it.each(caught)("catches %j", (line) => {
    expect(threatPhrasesIn(line).length).toBeGreaterThan(0)
  })

  it.each(notCaught)("does not catch %j", (line) => {
    expect(threatPhrasesIn(line)).toEqual([])
  })
})

describe("checkKeywords on a threat phrase", () => {
  it.each(caught)("hides %j as a threat, at the hide tier's confidence", (line) => {
    const result = checkKeywords(line)
    // 0.85 and 0.05 a hit, as for listed words: two phrases in one line ("jaan se maar dunga tujhe") are 0.95.
    const confidence = Math.min(1, 0.85 + threatPhrasesIn(line).length * 0.05)
    expect(result).toEqual({ action: "hide", source: "keyword", confidence, categories: { threat: confidence }, matched: threatPhrasesIn(line) })
  })

  it.each(notCaught)("gives %j no threat key", (line) => {
    expect(checkKeywords(line)?.categories ?? {}).not.toHaveProperty("threat")
  })

  it("keeps both kinds when a line has a threat phrase and a listed swear word", () => {
    const result = checkKeywords("chutiya, tera ghar pata hai")
    expect(result).toMatchObject({ action: "hide", confidence: 0.95, categories: { profanity: 0.95, threat: 0.95 } })
  })

  it("keeps a slur a slur beside a threat phrase", () => {
    expect(checkKeywords("you retard, I know where you live")?.categories).toEqual({ slur: 0.95, threat: 0.95 })
  })

  it("reads a phrase through leetspeak and punctuation as the words do", () => {
    expect(threatPhrasesIn("TUJHE M4AR DUNGA!!!")).toEqual(["hi_maar_dunga"])
    expect(threatPhrasesIn("I know where you live.")).toEqual(["en_know_where_you_live"])
  })

  it("leaves a line with no keyword and no phrase alone", () => {
    expect(checkKeywords("see you after the party")).toBeNull()
  })
})
