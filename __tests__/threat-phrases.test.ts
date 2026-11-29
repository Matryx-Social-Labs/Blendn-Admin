import lines from "./fixtures/threat-phrase-lines.json"
import { checkKeywords, threatPhrasesIn, THREAT_PHRASES } from "@/lib/moderation/keyword-filter"

/*
 * The threat phrases the keyword list hides (`THREAT_PHRASES`), against the two
 * sets in the fixture: `hit`, which each phrase must match, and `clean`, banter
 * and ordinary talk at an event, which no phrase may match.
 */
const hit = lines.hit.map((l) => l.text)
const clean = lines.clean.map((l) => l.text)

describe("THREAT_PHRASES", () => {
  it.each(Object.keys(THREAT_PHRASES))("%s matches at least one hit line", (name) => {
    expect(hit.filter((line) => threatPhrasesIn(line).includes(name)).length).toBeGreaterThan(0)
  })

  it.each(hit)("matches %j", (line) => {
    expect(threatPhrasesIn(line).length).toBeGreaterThan(0)
  })

  it.each(clean)("leaves %j clean", (line) => {
    expect(threatPhrasesIn(line)).toEqual([])
  })
})

describe("checkKeywords on a threat phrase", () => {
  it.each(hit)("hides %j as a threat, at the hide tier's confidence", (line) => {
    const result = checkKeywords(line)
    // 0.85 and 0.05 a hit, as for listed words: two phrases in one line ("jaan se maar dunga tujhe") are 0.95.
    const confidence = Math.min(1, 0.85 + threatPhrasesIn(line).length * 0.05)
    expect(result).toEqual({ action: "hide", source: "keyword", confidence, categories: { threat: confidence }, matched: threatPhrasesIn(line) })
  })

  it.each(clean)("gives %j no threat key", (line) => {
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
    expect(threatPhrasesIn("tujhe   maar  dunga")).toEqual(["hi_maar_dunga"])
    expect(threatPhrasesIn("I know where you l\u200bive")).toEqual(["en_know_where_you_live"])
  })

  it("leaves a line with no keyword and no phrase alone", () => {
    expect(checkKeywords("see you after the party")).toBeNull()
  })
})
