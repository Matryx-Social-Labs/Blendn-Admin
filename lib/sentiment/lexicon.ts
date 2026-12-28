import {
  type Classification,
  type FeedbackTopic,
  type IssueCategory,
  type Sentiment,
} from "./taxonomy"

/**
 * Tier 2: a cheap first pass whose only job is to be *sure* or to say it is
 * not.
 *
 * This is deliberately not a general-purpose sentiment analyser. Lexicon
 * scoring is meaningfully worse than a transformer on social text — published
 * comparisons put VADER around 50% against ~80% for a tuned model — so using
 * it to label everything would ship wrong labels cheaply.
 *
 * What it is good enough for is discarding the obvious. Most event chat is
 * neutral logistics ("anyone getting there early?"), and paying an LLM to read
 * those is the waste worth removing. So: return a confident label only when the
 * signal is unambiguous, and return null otherwise so tier 3 gets it.
 *
 * Every message it declines to label costs an LLM call. Every message it labels
 * wrongly is a lie in the digest. Bias toward declining.
 */

/** One pattern out of the parts below. */
const ci = (strings: TemplateStringsArray, ...parts: string[]) => new RegExp(String.raw(strings, ...parts), "i")

/** "-ing", and the spellings that drop the g: "slappin", "slappin'". */
const ING = String.raw`in(?:g|['’])?`
const ENDING = String.raw`(?:e?s|[gp]?ed|[gpt]?${ING})?`
const BITE = String.raw`bit(?:es?|ten|${ING})?`
const SPIT = String.raw`sp(?:it(?:s|t${ING})?|at)`
/** Somebody it is done to. A name or "the poor girl" is past a word list. */
const PERSON = String.raw`(?:(?:an?|the|this|that|some|another|my|your|his|our|their)\s+)?(?:me|us|him|her|them|someone|somebody|everyone|people|(?:girl|boy)?friends?|girls?|boys?|guys?|lad(?:y|ies)|wom[ae]n|m[ae]n|wife|husband|sister|brother)\b`
const DRINK = String.raw`\b(?:drinks?|beers?|wine|cocktails?|shots?|water|glass|cup|bottle)\b`

/**
 * Everyday uses that read like something done to somebody. Each is the idiom and no wider, whoever it names, so that it
 * cannot take a report with it: "hugs and kisses everyone" is one, "he hugs and kisses everyone" is a cue.
 */
const IDIOMS = [
  // "keep in touch guys", "hit my friend up"
  String.raw`(?<=\bin\s)touch\b`,
  String.raw`hit\w*\s+(?:(?:the|my|your|his|her|our|their)\s+)?\w+\s+up\b(?!\s+against\b)`,
  String.raw`(?<=(?:^|\b(?:of|big|sending)\s)hugs\s(?:and|&)\s)kisses\b`,
  // "wait a bit guys", "the best bit people loved", "get a bite guys"
  String.raw`(?<=\b(?:a|the|best|little)\s)bite?\b`,
  // "no flash guys", "flash me your ticket"
  String.raw`(?<=\b(?:no|the|with|without|use|your)\s)flash\b`,
  String.raw`flash\w*\s+\w+\s+your\b`,
  // "in the corner guys"
  String.raw`(?<=\b(?:a|the|this)\s)corner\b`,
  // "my friend dragged me here", but not "dragged me along the floor"
  String.raw`dragg\w*\s+(?:my\s+)?\w+\s+(?:(?:here|along)\b(?!\s+(?:by|the)\b)|to\s+the\s+dance\s?floor\b)`,
  // "one more shot guys", "nice shot man", but not "took a shot at me"; and "shoot me your number"
  String.raw`(?<=\b(?:a|the|more|nice|good|great|best)\s)shot\b(?!\s+(?:at|into)\b)`,
  String.raw`sh(?:ot|oot)\s+\w+\s+(?:an?|the|your)\s+(?:text|message|dm|email|link|number)\b`,
].join("|")

/** Category cues. Order matters only in that safety is checked first. */
const CATEGORY_CUES: Array<{ category: IssueCategory; patterns: RegExp[] }> = [
  {
    category: "safety_conduct",
    patterns: [
      // By stem and broad on purpose: a cue only sends the line to the model first and alone (lib/sentiment/classify.ts),
      // which clears "grabbing a table" and flags "he keeps grabbing".
      /\b(harass|grop|grab|assault|threat|creep|unsafe|fight|punch|stalk|strangl|molest|weapon)\w*/i,
      // By form, because the stem is in everyday words too: a choker, the rooftop, a therapist, a grape, "gunna".
      ci`\b(?:chok(?:e[ds]?|ehold|${ING})|head[\s-]?butt(?:s|ed|${ING})?|drugg(?:ed|${ING})|roof(?:ie[ds]?|y${ING})|rap(?:e[ds]?|ing|ists?)|gun(?:s|m[ae]n|point|shots?)?|knif(?:ed|${ING})|corner(?:ed|${ING}))\b`,
      // A cake knife is a cue too, and the model clears it. Knife Party is an act.
      /\bkni(?:fe|ves)\b(?!\s+(?:and\s+forks?|party)\b)/i,
      /\b(?!(?<=\ba\s)stab\s+at\b)stab(?:s|b\w*)?\b/i,
      /\b(?:g[eo]t|getting|been)\s+shot\b(?!\s+glass)/i,
      // Touch, push, hit, slap, kick, kiss, drag and the others here are everyday words ("hit the bar", "kick off at 9",
      // "the drag show"), so each is a cue only when a person follows it. Wide, as above: "this song hit me" and "this
      // slaps guys" are cues, and the model clears them. Without one, the forms chatter seldom has go to the model with
      // their room (AMBIGUITY_MARKERS).
      ci`\b(?!${IDIOMS})(?:(?:touch|push|hit|slap|kick|pinch|kiss|lick|drag|flash|corner|stab|shoot|(?:shov|spik)e?)${ENDING}|${BITE}|shot)\s+(?:(?:up\s+)?(?:on|into|against|by|at|past)\s+)?${PERSON}`,
      ci`\b(?!${IDIOMS})(?:(?:touch|slap|pinch|kiss|lick)${ENDING}|${BITE})\s+my\b`,
      ci`\b${SPIT}\s+(?:on|at|in|into|over)\s+(?:${PERSON}|my\b|\w+\s+${DRINK})`,
      // Not "turn the beat up", nor "a beat up sofa".
      ci`\b(?<!\b(?:a|the|this|my)\s)beat(?:s|en|${ING})?\s+(?:${PERSON}\s+)?up\b`,
      ci`\bbeat${ING}\s+${PERSON}`,
      // Spike needs nobody named when a drink is on either side of it. "Drink prices have spiked" is one too: the model
      // clears it.
      ci`\bspik(?:e[sd]?|${ING})\b[^.!?]{0,30}${DRINK}`,
      ci`${DRINK}[^.!?]{0,30}\bspik(?:e[sd]?|${ING})\b`,
      // Following is the pattern most often reported calmly and in the third
      // person — "a man has been following us" read as neutral chatter in an
      // earlier version of this list, which is the false negative this whole
      // category exists to prevent. Match the verb plus any object pronoun
      // rather than one fixed phrase.
      /\bfollow(ing|ed)\b[^.!?]{0,20}\b(me|us|her|him|them|my friend)\b/i,
      /\b(passed out|fainted|collaps(ed|ing)|ambulance|overdose|seizure|needs help|not ok(ay)?)\b/i,
    ],
  },
  {
    category: "entry_queue",
    patterns: [
      /\b(queue|queuing|queueing|line|lineup|door(s)?|entry|entrance|getting in|let in|id check|wristband|scan(ning)?)\b/i,
    ],
  },
  {
    category: "crowding",
    patterns: [/\b(packed|crowded|crush|can'?t move|too many people|rammed|sardines|squeeze|bottleneck)\b/i],
  },
  {
    category: "facilities",
    patterns: [/\b(toilet|loo|bathroom|restroom|washroom|freezing|boiling|aircon|air con|filthy|dirty|smell(s|y)?|seating|no seats|wheelchair|step free)\b/i],
  },
  {
    category: "sound_av",
    patterns: [/\b(sound|audio|volume|too loud|too quiet|mix|acoustics|speaker(s)?|mic|screen|projector|lighting|can'?t see|sightline)\b/i],
  },
  {
    category: "staff_service",
    patterns: [/\b(staff|bouncer|security|bartender|server|rude|helpful|attitude|ignored us|no one (was )?(there|around))\b/i],
  },
  {
    category: "food_drink",
    patterns: [/\b(bar|drink(s)?|beer|wine|cocktail|food|snack|menu|overpriced|ran out|sold out|water)\b/i],
  },
  {
    category: "wayfinding",
    patterns: [/\b(sign(s|age)?|where is|which room|lost|couldn'?t find|directions|map|confusing layout)\b/i],
  },
  {
    category: "technical",
    patterns: [/\b(app|wifi|wi-fi|signal|payment|card machine|qr|check.?in (failed|broken)|ticket(ing)? (issue|problem|broken)|crashed)\b/i],
  },
]

const POSITIVE = /\b(amazing|incredible|brilliant|great|awesome|loved?|lovely|perfect|excellent|fantastic|smooth|worth it|best|superb|nailed it|take a bow)\b/i
const NEGATIVE = /\b(awful|terrible|horrible|worst|shocking|disgusting|appalling|ridiculous|shambles|disaster|nightmare|never again|waste of)\b/i
const NEGATION = /\b(not|no|never|isn'?t|wasn'?t|aren'?t|didn'?t|don'?t|can'?t|couldn'?t|won'?t)\b/i

/**
 * Sarcasm and understatement are exactly what a lexicon cannot see — "great,
 * only queued 40 minutes" scores positive on the word and negative in reality.
 * These force an escalation rather than a guess.
 */
const AMBIGUITY_MARKERS = [
  /\blol\b|\bhaha\b|😂|🙃|🙄/i,
  /\bonly\b.*\b(hour|hours|min|mins|minutes)\b/i,
  /\bsure\b|\byeah right\b|\bapparently\b|\bsupposedly\b/i,
  /\bbut\b/i,
  // With nobody named after it: "she was hit", "he keeps touching". Not a safety cue, and not chatter either. "Kick off"
  // is in: a start time costs one place in a call, and "it's kicking off outside" is a fight.
  ci`\b(?:touch|push|hit|slap|kick|pinch|(?:shov|spik)e?)${ENDING}\b`,
  // Of the words with more everyday uses, only some forms: "a bit", "the kiss cam", "a shot" and "the beat" are chatter.
  ci`\b(?:bit(?:es|ten|${ING})|${SPIT}|(?:dragg|kiss|lick)(?:ed|${ING})|flash(?:ed|${ING})|shoot\w*|beaten|beat\s+up)\b`,
  /\b(?:was|were)\s+shot\b|\bshots\s+fired\b/i,
  ci`\bbeats?\s+${PERSON}`,
]

/**
 * Settling "neutral" with no cue is safe only for English: a help request in Hindi, Kannada, romanised Hinglish or
 * French carries no English cue, so the rule below filed it as chatter and the model never read it (SCRUM-1069). So:
 * plain ASCII (typographic quotes and dashes allowed), an English function word, and no romanised Indic one, which
 * also catches Hinglish "the" (= "were"). Words that are also Hindi or French ("is", "in", "to", "me", "he", "on",
 * "a") are left out of the English list.
 */
const ASCII_TEXT = /^[\x00-\x7F‘’“”…–—]*$/
const ENGLISH_FUNCTION_WORD =
  /\b(the|and|of|it|it['’]?s|this|that|there|here|what|when|where|who|how|why|anyone|anybody|someone|everyone|we|you|your|our|they|i|i['’]?m|im|my|was|were|be|been|have|has|will|can|just|for|with|at|from|any|if|about)\b/i
const ROMANISED_INDIC_WORD =
  /\b(hai|hain|tha|thi|raha|rahi|rahe|kar|mujhe|mera|meri|mere|nahi|nahin|kya|aur|bhi|yeh|woh|ko|ka|ki|ke|ne|se|hu|hoon|bahut|yaar|illa|beku|nange|avnu)\b/i
const readsAsEnglish = (text: string) =>
  ASCII_TEXT.test(text) && ENGLISH_FUNCTION_WORD.test(text) && !ROMANISED_INDIC_WORD.test(text)

/**
 * An opinion the lists above do not carry, inside an English sentence: "this is lit", "the music is bad", "this party
 * is mast". Without it the rule below filed each as neutral chatter, and a happy small night read all neutral (D-066).
 * Each word is one the hand-written oracle (`__tests__/sentiment-oracle.test.ts`) showed settled wrongly. Not a
 * polarity: "lit" and "dead" have neutral senses too ("is the path lit", "my phone is dead"), so the line goes to the
 * model rather than being labelled here.
 */
const UNREAD_OPINION = /\b(lit|vibes?|fire|good|fun|killing it|boring|bad|dead|mast|jhakaas|bakwaas|bekaar)\b|:-?\(/i

/** A safety cue: the classifier sends the line first, in a call of its own. The lexicon never settles one (see below). */
export function hasSafetyCue(text: string): boolean {
  return detectCategory(text.trim()) === "safety_conduct"
}

function detectCategory(text: string): IssueCategory | null {
  for (const { category, patterns } of CATEGORY_CUES) {
    if (patterns.some((p) => p.test(text))) return category
  }
  return null
}

/** Topic cues for a message already read as positive. */
const TOPIC_CUES: Array<{ topic: FeedbackTopic; pattern: RegExp }> = [
  { topic: "people", pattern: /\b(people|crowd|everyone here|made friends|new friends|met (so many|some|such))\b/i },
  { topic: "music", pattern: /\b(music|dj|band|song(s)?|playlist|beats?|singer|vocals)\b/i },
  { topic: "program", pattern: /\b(talk(s)?|speaker(s)?|panel|workshop|demo(s)?|stalls?|game(s)?|match|comedian|comic|show|performance|quiz)\b/i },
  { topic: "food_drink", pattern: /\b(food|drinks?|beer|wine|cocktails?|coffee|snacks?|pizza|biryani|dessert)\b/i },
  { topic: "place", pattern: /\b(venue|place|vibe(s)?|atmosphere|ambien[ct]e|rooftop|view|decor)\b/i },
]

/** The one topic a positive message names; two named, or none, is none (the main one is for tier 3 to say). */
function detectTopic(text: string): FeedbackTopic | null {
  const named = TOPIC_CUES.filter(({ pattern }) => pattern.test(text))
  return named.length === 1 ? named[0].topic : null
}

/**
 * Returns a confident classification, or null meaning "escalate to tier 3".
 *
 * Null is the safe answer and should be returned liberally — a null costs one
 * slot in a batched LLM call; a wrong label costs the organiser's trust in the
 * whole digest.
 */
export function classifyWithLexicon(text: string): Classification | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  // Anything that looks like a safety report goes to tier 3 for a real read,
  // even though the cue matched — this is the one category where a false
  // negative is unacceptable and a lexicon is not enough to clear it.
  const category = detectCategory(trimmed)
  if (category === "safety_conduct") return null

  if (AMBIGUITY_MARKERS.some((p) => p.test(trimmed))) return null

  const positive = POSITIVE.test(trimmed)
  const negative = NEGATIVE.test(trimmed)
  const negated = NEGATION.test(trimmed)

  // Both polarities present, or a negation that could invert one — escalate
  // rather than pick.
  if (positive && negative) return null
  if ((positive || negative) && negated) return null

  let sentiment: Sentiment | null = null
  if (positive) sentiment = "positive"
  else if (negative) sentiment = "negative"

  // No polarity signal AND no category cue is the case this tier exists for:
  // plain English logistics chatter, confidently neutral, no LLM needed.
  if (!sentiment && !category) {
    if (!readsAsEnglish(trimmed) || UNREAD_OPINION.test(trimmed)) return null
    return { sentiment: "neutral", category: "other", topic: null, confidence: 0.8, source: "lexicon" }
  }

  // A category cue but no clear polarity is genuinely ambiguous — "the bar" is
  // not a complaint on its own.
  if (!sentiment) return null

  return {
    sentiment,
    category: category ?? "other",
    topic: sentiment === "positive" ? detectTopic(trimmed) : null,
    // Deliberately capped below what tier 3 can claim. A lexicon should never
    // present as more certain than a model that actually read the sentence.
    confidence: 0.7,
    source: "lexicon",
  }
}

/**
 * The best guess when tier 3 is unavailable. Never null.
 *
 * ## The false negative this exists to stop
 *
 * `classifyWithLexicon` returns null for a `safety_conduct` cue **on purpose**,
 * to force a real read — the comment above says a false negative there is
 * unacceptable and a lexicon is not enough to clear it. Both true.
 *
 * But when tier 3 cannot answer, `classifyMessages` wrote a hardcoded
 * `neutral / other / 0.2`, so the detection was computed and thrown away. And
 * `deriveAlerts` fires the safety alert on `category === "safety_conduct"`, so
 * **without `OPENAI_API_KEY` the safety alert could not fire at all** — while
 * `lib/env.ts` marks that key optional and `DEPLOYMENT.md` lists it as not
 * required. The ordinary deployment had a safety alert that was wired to
 * nothing.
 *
 * A low-confidence "this looks like a safety report" is a far better answer
 * than a confident "this is neutral chatter". Escalating on a maybe costs an
 * organiser a glance; missing it costs what this whole screen exists for.
 *
 * Confidence 0.3: visibly uncertain, and deliberately below the 0.7 a matched
 * lexicon rule claims, so the digest can present it differently.
 */
export function lexiconFallback(text: string): Classification {
  const category = detectCategory(text.trim())

  if (category === "safety_conduct") {
    return {
      sentiment: "negative",
      category: "safety_conduct",
      topic: null,
      confidence: 0.3,
      source: "lexicon",
    }
  }

  return {
    // Neutral rather than a guessed polarity: this path is reached because the
    // polarity was ambiguous, negated, or absent, and inventing one would
    // flatten the mood bar with noise.
    sentiment: "neutral",
    category: category ?? "other",
    topic: null,
    confidence: 0.3,
    source: "lexicon",
  }
}
