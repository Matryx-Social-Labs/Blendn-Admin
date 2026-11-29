import type { ModerationResult } from "./types"
import { AUTO_HIDE_THRESHOLD } from "./config"

// Leetspeak substitutions for normalization
const LEET_MAP: Record<string, string> = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s",
  "7": "t", "@": "a", "$": "s", "!": "i",
}

/**
 * Leetspeak folded, separators stripped. Catches `f-a-g` and `r3t4rd`.
 *
 * It also catches "the flag", and that is not a bug in this function -- it is
 * what stripping separators *means*. `checkKeywords` handles it by treating a
 * match found only here as a suspicion rather than a verdict.
 */
function normalizeAggressive(text: string): string {
  return text
    .replace(ZERO_WIDTH, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[013457@$!]/g, (c) => LEET_MAP[c] || c)
    .replace(/[\s\-_.]+/g, "") // strip separators used to evade filters
}

/**
 * Leetspeak folded, words kept whole.
 *
 * A word is a run of letters, combining marks, numbers and the zero-width
 * joiners. The marks matter: in Devanagari, Tamil, Telugu and the rest a vowel
 * sign, a nasal mark, a nukta and a virama are `\p{M}`, not `\p{L}`, so a
 * split on "not a letter" tore every word apart at its vowels -- "लड़का" (boy)
 * became ["ल","ड","क"], the banned "लौड़ा" became ["ल","ड"], and the one matched
 * as a run inside the other (SCRUM-650). Zero-width characters are removed, so
 * a joiner inside a conjunct neither splits a word nor hides one.
 *
 * NFC first, so a nukta typed as one code point (U+095C) and as two
 * (U+0921 U+093C) are the same word -- Unicode keeps those two apart under NFC
 * because U+095C is a composition exclusion, hence NFC maps both to the pair.
 */
/** Zero-width characters: invisible, so a word with one inside is the same word (and inserting one is a classic way round a filter). */
const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g
const NOT_IN_A_WORD = /[^\p{L}\p{M}\p{N}]+/u

function normalizeWords(text: string): string[] {
  return text
    .replace(ZERO_WIDTH, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[013457]/g, (c) => LEET_MAP[c] || c)
    // `@ $ !` stand for a letter only when a letter follows ("f@g", "$hit"); a "!" after a word is punctuation.
    .replace(/[@$!](?=[\p{L}\p{N}])/gu, (c) => LEET_MAP[c] || c)
    .split(NOT_IN_A_WORD)
    .filter(Boolean)
}

// ── English slurs (high-precision exact match). A hide for one of these counts toward the auto-mute; a hide for any
// other word on the lists is `profanity` and does not (D-052a, `abuseHiddenCount` in `actions.ts`).
const ENGLISH_KEYWORDS = new Set([
  "nigger", "nigga", "faggot", "fag", "retard", "kike", "spic",
  "chink", "wetback", "tranny",
])

// ── English swearing: hidden, `profanity` like every non-slur word (D-057) ──
const ENGLISH_PROFANITY = new Set(["cunt"])

// ── Hindi (Devanagari) ──
const HINDI_DEVANAGARI = new Set([
  "मादरचोद", "भोसडीके", "चूतिया", "गांड", "लौड़ा", "रंडी",
  "बहनचोद",
])

// ── Hindi (transliterated / Latin script) ──
const HINDI_TRANSLITERATED = new Set([
  "madarchod", "bhosadike", "bhosdi", "chutiya", "chutiye",
  "gaand", "lauda", "randi", "behenchod", "bsdk", "lodu",
  "bhenchod", "benchod", "behnchod", "bhnchod", "bhosdike", "bhosdk",
  "bhosdiwale", "bhosdiwala", "maderchod", "madarchodd", "madarjaat", "gaandu",
  "chutiyapa", "chutiyap", "lavde", "lawde", "lavda", "lawda", "bhadwa", "bhadwe",
])

// ── Tamil ──
const TAMIL_KEYWORDS = new Set([
  "தேவடியா", "பூல்", "கூதி",
  "thevadiya", "punda", "myiru",
])

// ── Telugu ──
const TELUGU_KEYWORDS = new Set([
  "లంజ", "దెంగు", "పూకు", "మొడ్డ", "లంజకొడుకు",
  "lanja", "dengu", "pooku", "modda", "lanjakoduku",
])

// ── Kannada ──
const KANNADA_KEYWORDS = new Set([
  "ಸೂಳೆ",
])

// ── Malayalam ──
const MALAYALAM_KEYWORDS = new Set([
  "തായോളി", "കുണ്ണ", "പൂറ്",
  "thayoli", "kunna", "myre", "thendi",
])

// ── Bengali ──
const BENGALI_KEYWORDS = new Set([
  "চোদ", "মাগি", "খানকি",
  "khanki",
])

// ── Marathi ──
const MARATHI_KEYWORDS = new Set([
  "झवाड्या", "आईघाल",
  "zavadya", "aighala", "chinal", "bhikarchot",
])

// ── Gujarati ──
const GUJARATI_KEYWORDS = new Set([
  "ભોસડી", "ચૂતિયો",
  "ghelchodo", "bhosadi", "chodyu",
])

// Merge all keyword sets
const ALL_KEYWORDS: Set<string>[] = [
  ENGLISH_KEYWORDS,
  ENGLISH_PROFANITY,
  HINDI_DEVANAGARI,
  HINDI_TRANSLITERATED,
  TAMIL_KEYWORDS,
  TELUGU_KEYWORDS,
  KANNADA_KEYWORDS,
  MALAYALAM_KEYWORDS,
  BENGALI_KEYWORDS,
  MARATHI_KEYWORDS,
  GUJARATI_KEYWORDS,
]

/**
 * Words that are abuse in one mouth and banter, a name or an ordinary word in
 * another ("chod" = leave it, "shala" = brother-in-law, "magane" = O son). A
 * whole-word hit is a flag for a human, never a hide, so it never counts toward
 * a mute. Whole words only: "football" is not "bal".
 */
const REVIEW_ONLY_KEYWORDS = new Set([
  "हरामी", "कुत्ते", "साले", "कमीने", "harami", "kamina", "kamine", "laude", "gandu",
  "ஒத்த", "சுன்னி", "otha", "sunni", "koodi",
  "gudda",
  "ಮಗನೆ", "ಬೋಳಿ", "sule", "magane", "boli", "tunne",
  "poori",
  "শালা", "বাল", "chod", "magi", "shala", "bal",
  "ghando",
])
const REVIEW_WORDS: ReadonlySet<string> = new Set([...REVIEW_ONLY_KEYWORDS].map((k) => normalizeWords(k)[0]))

const YOU_HI = "(?:tujhe|tujhko|tereko|tumhe|tumko)"

/**
 * Threats in English and transliterated Hindi and Kannada, matched on the
 * line's words (`normalizeWords`) joined by single spaces, with a space at each
 * end, so `^ ` and ` $` are the start and the end of the line. A hit is a hide
 * of its own kind, `threat`: hidden, flagged for a person (a severe flag for the
 * staff alert), never a strike toward the automatic mute (`abuseHiddenCount`).
 *
 * Many are whole-line on purpose: "tujhe maar dunga" said alone is a threat,
 * and the same words inside "agar tune biryani khatam ki toh tujhe maar dunga"
 * are a joke. Every phrase is measured against the lines in
 * `__tests__/fixtures/threat-phrase-lines.json` (`threat-phrases.test.ts`):
 * each catches at least one `caught` line and no `not_caught` one. Words guests
 * say to each other all night ("I'll find you after the party", "I'm coming
 * for you") are not phrases here: their innocent reading is the same words.
 */
export const THREAT_PHRASES: Readonly<Record<string, RegExp>> = {
  en_again_and: / (?:that|it|this|her|him) again (?:and )?(?:i ll|i will|im going to|i m going to|im gonna|i m gonna) (?:break|kill|hurt|beat|end) (?:you|your) /,
  en_know_where_you_live: / i know where you (?:live|stay)(?: and [a-z ]+)? $/,
  en_watch_your_back: / watch your back(?: tonight| now| outside)? $/,
  hi_maar_dunga: new RegExp(`^ (?:${YOU_HI} )?(?:jaan se )?maa?r (?:dunga|doonga|dalunga|daalunga|denge|dalenge)(?: ${YOU_HI})? $`),
  hi_jaan_se_maar: / jaan se maa?r /,
  hi_dekh_lunga: new RegExp(`^ (?:bahar mil )?${YOU_HI} (?:baad mein |bahar )?dekh (?:lunga|loonga|lenge)(?: bahar)? $`),
  hi_ghar_pata: / tera ghar pata hai(?: mujhe)? $/,
  hi_zinda_nahi: / zinda nahi (?:chhodunga|chodunga|chhodenge|chodenge)/,
  hi_tod_dunga: / (?:haddi|haddiyan|haath|hath|taang|munh|muh|sar) (?:pair )?tod (?:dunga|doonga|denge)/,
  hi_khatam_kar_dunga: new RegExp(` ${YOU_HI} khatam kar (?:dunga|doonga|denge)`),
  kn_saaistini: /^ (?:ninna|ninnanna) (?:saaistini|saistini|saaisthini|saisthini|saaysthini|saaystini|saaisbidthini|saaisbidtini|kolthini|kollthini|kolltini|kollutini)(?: nodu)? $/,
  kn_mane_gothu: / ninna mane (?:gothu|gottu)(?: nange| nanage)? $/,
  kn_hodithini: / (?:ninge|ninna) (?:hodithini|hodeetini|hodithin|hodiyuthini|hodeeteeni)/,
  kn_mugisthini: / ninna (?:mugisthini|mugistini|mugisbidthini|mugisbidtini)/,
}

/** The names of the threat phrases in `content`. */
export function threatPhrasesIn(content: string): string[] {
  const line = ` ${normalizeWords(content).join(" ")} `
  return Object.keys(THREAT_PHRASES).filter((name) => THREAT_PHRASES[name].test(line))
}

/**
 * Check message content against the keyword wordlists.
 *
 * ## Two tiers, because the two questions are different
 *
 * The docstring here used to claim "exact-match on normalized tokens — high
 * precision, low false-positive rate". It was `String.includes` against a
 * string with every separator removed, so **"the flag" normalised to "theflag",
 * matched `fag`, and auto-hid at 0.85 confidence** — and each auto-hide counts
 * toward a three-strike auto-mute. Also "Scunthorpe", "assassin", "Bangkok".
 *
 * The tension is real and cannot be normalised away. Stripping separators is
 * what catches `f-a-g`, and it is the same operation that manufactures
 * `theflag`. So the two results stop sharing a verdict:
 *
 * | Tier | Match | Confidence | Action |
 * |---|---|---|---|
 * | 1 | a whole word is the keyword | 0.85+ | **hide** |
 * | 2 | only the separator-stripped string contains it | 0.5 | **flag** |
 *
 * Tier 2 still catches every evasion tier 1 misses — nothing stops being
 * detected. What changes is that a suspicion costs a human glance instead of an
 * automatic hide plus a third of a mute. Deliberate abuse dressed up as `f.a.g`
 * lands in the queue; somebody saying "the flag" does too, and a moderator
 * spends two seconds on it.
 *
 * §4d is explicit that the automatic bar stays high, and that precision has to
 * be fixed before the threshold is worth loosening. This is that fix.
 */
export function checkKeywords(content: string): ModerationResult | null {
  const aggressive = normalizeAggressive(content)
  const words = normalizeWords(content)
  // A review word glued back onto the word before it ("madar chod") is the word it spells.
  const glued = words.slice(1).flatMap((word, i) => (REVIEW_WORDS.has(word) ? [words[i] + word] : []))
  const wordSet = new Set([...words, ...glued])
  // Every keyword is one word (`keyword-banter.test.ts`): a whole-word hit is one lookup.
  const isWord = (keyword: string) => wordSet.has(normalizeWords(keyword)[0])

  const exact: string[] = []
  const evasive: string[] = []

  for (const keywords of ALL_KEYWORDS) {
    for (const keyword of keywords) {
      if (isWord(keyword)) {
        exact.push(keyword)
      } else if (aggressive.includes(normalizeAggressive(keyword))) {
        evasive.push(keyword)
      }
    }
  }

  const threats = threatPhrasesIn(content)
  const hits = [...exact, ...threats]
  const review = [...REVIEW_ONLY_KEYWORDS].filter(isWord)
  const matched = hits.length > 0 ? hits : [...review, ...evasive]
  if (matched.length === 0) return null

  /*
   * A whole-word slur is enough on its own to hide. A match that exists only
   * after the separators were removed is not, however many of them there are —
   * one sentence can manufacture several at once ("the flag" and "a s s" in the
   * same line), and stacking suspicion into certainty is how a filter starts
   * hiding ordinary English.
   */
  const confidence =
    hits.length > 0 ? Math.min(1, 0.85 + hits.length * 0.05) : 0.5
  // A threat phrase alone is `threat`; beside a listed word it keeps that word's kind too.
  const word = exact.length > 0 || threats.length === 0 ? [exact.some((k) => ENGLISH_KEYWORDS.has(k)) ? "slur" : "profanity"] : []
  const kinds = [...word, ...(threats.length > 0 ? ["threat"] : [])]

  return {
    action: confidence >= AUTO_HIDE_THRESHOLD ? "hide" : "flag",
    source: "keyword",
    categories: Object.fromEntries(kinds.map((kind) => [kind, confidence])),
    confidence,
    matched: [...new Set(matched)],
  }
}

/**
 * The words a NAME, bio or card may be refused for: unambiguous slurs and
 * abuse only (PR #755 security review, H1).
 *
 * The lists above are for chat, where a whole-word hit hides one message. On
 * identity text the same hit refuses a sign-up or an onboarding step, and the
 * lists carry words that are also names, ordinary words, places and a faith:
 * "Magi", "Shala", "Bal" (Bal Krishna), "Boli" (a language), "Otha" (Tamil
 * for "one"), "Sunni", "Randi", "Laude", "Poori", "Gudda". Everything
 * not listed here is ALLOWED on identity text and flagged for a human
 * (`checkIdentityKeywords`).
 *
 * An explicit list rather than the chat list minus exceptions, on purpose: a
 * word added to the chat list later is flagged on a profile, never refused, so
 * nobody's name starts failing sign-up by surprise. Every entry must also be
 * in the chat list (`keyword-identity.test.ts`).
 */
export const IDENTITY_SLURS: ReadonlySet<string> = new Set([
  // English
  "nigger", "nigga", "faggot", "retard", "kike", "wetback", "tranny", "cunt",
  // Hindi
  "मादरचोद", "भोसडीके", "चूतिया", "बहनचोद", "लौड़ा",
  "madarchod", "bhosadike", "bhosdi", "chutiya", "chutiye", "behenchod", "bsdk",
  // Tamil
  "தேவடியா", "கூதி", "thevadiya", "myiru",
  // Telugu
  "లంజ", "దెంగు", "పూకు", "లంజకొడుకు", "lanja", "pooku", "lanjakoduku",
  // Kannada
  "ಸೂಳೆ",
  // Malayalam
  "തായോളി", "കുണ്ണ", "thayoli",
  // Bengali
  "খানকি", "khanki",
  // Marathi
  "झवाड्या", "आईघाल", "zavadya", "aighala", "bhikarchot",
  // Gujarati
  "ભોસડી", "ચૂતિયો", "ghelchodo", "bhosadi",
])

/** Every keyword the chat filter knows, for the subset test. */
export const CHAT_KEYWORDS: ReadonlySet<string> = new Set([...ALL_KEYWORDS.flatMap((s) => [...s]), ...REVIEW_ONLY_KEYWORDS])

/**
 * `checkKeywords` for identity text (a name, a bio, a crew card): `hide` only
 * for a whole-word hit on `IDENTITY_SLURS`; any other hit is a `flag`, which
 * the caller lets through and records for review.
 */
export function checkIdentityKeywords(content: string): ModerationResult | null {
  const result = checkKeywords(content)
  if (!result) return null
  const refused = result.action === "hide" ? (result.matched ?? []).filter((k) => IDENTITY_SLURS.has(k)) : []
  return refused.length > 0 ? { ...result, matched: refused } : { ...result, action: "flag" }
}
