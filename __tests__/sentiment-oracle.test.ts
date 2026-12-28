import { classifyWithLexicon, hasSafetyCue } from "@/lib/sentiment/lexicon"

/**
 * The word list against lines a person here would write, each with the label that person would give it (D-066,
 * SCRUM-1546). Written by hand: the pilot's messages are not read for this.
 *
 * The rule is the lexicon's own: be sure, or say you are not. So a row passes when the word list settles the label a
 * person gives, or declines (null, and the model reads it). A row fails only when the word list settles a label a
 * person would not give: "this is lit" filed as neutral chatter is how a happy small night read all neutral.
 */
type Label = "positive" | "neutral" | "negative"

const CASES: ReadonlyArray<readonly [string, Label]> = [
  // Emoji-only lines.
  ["🔥🔥🔥", "positive"],
  ["😍", "positive"],
  ["🙌🙌", "positive"],
  ["💯", "positive"],
  ["🥳🎉", "positive"],
  ["👎", "negative"],
  ["😴", "negative"],
  // "lit", "vibe", "fire" and the plain words the list never had.
  ["this is lit", "positive"],
  ["it's so lit in here", "positive"],
  ["lit night", "positive"],
  ["what a vibe", "positive"],
  ["the vibe is unreal", "positive"],
  ["vibes are immaculate", "positive"],
  ["the vibe here is mad", "positive"],
  ["the vibe is dead", "negative"],
  ["this dj is fire", "positive"],
  ["the set was fire", "positive"],
  ["the music is so good", "positive"],
  ["the talk on climate was so good", "positive"],
  ["loving the vibe in here tonight", "positive"],
  ["i had so much fun", "positive"],
  ["dj is killing it", "positive"],
  ["this song slaps", "positive"],
  ["this is boring", "negative"],
  ["the music is bad", "negative"],
  ["it's dead in here", "negative"],
  ["the dj left :(", "negative"],
  // Hinglish praise and complaint, alone and in an English sentence.
  ["maza aa gaya", "positive"],
  ["bahut badiya", "positive"],
  ["ekdum mast", "positive"],
  ["full paisa vasool", "positive"],
  ["kya scene hai", "positive"],
  ["this party is mast", "positive"],
  ["it was ekdum jhakaas", "positive"],
  ["bekaar hai yaar", "negative"],
  ["bohot bore ho raha hai", "negative"],
  ["the dj is bakwaas", "negative"],
  ["this is so bekaar", "negative"],
  // Controls: chatter stays neutral, a plain opinion keeps its label.
  ["anyone getting there early? thinking 6:30", "neutral"],
  ["what time does it start", "neutral"],
  ["i'm at the gate now", "neutral"],
  ["is anyone from koramangala here", "neutral"],
  ["see you all at 7 :)", "neutral"],
  ["we just reached", "neutral"],
  ["the queue at the door was terrible", "negative"],
  ["worst night ever", "negative"],
  ["the sound was incredible", "positive"],
  ["best night ever", "positive"],
]

/** Plain chatter the shortcut exists for: it must still settle as neutral without a call, in a big room. */
const SETTLED_CHATTER = ["anyone getting there early? thinking 6:30", "what time does it start", "i'm at the gate now", "we just reached"]

/** Safety cues: never settled by the word list (lib/sentiment/classify.ts sends each to the model first and alone). */
const SAFETY = ["someone grabbed my friend near the bar", "a guy has been following us", "my friend fainted, she needs help", "this guy is a creep"]

describe("the word-list oracle (D-066)", () => {
  it.each(CASES)("%j is never settled as anything but %s", (line, label) => {
    const got = classifyWithLexicon(line)
    expect(got === null ? label : got.sentiment).toBe(label)
  })

  it.each(SETTLED_CHATTER)("%j still settles as neutral chatter", (line) => {
    expect(classifyWithLexicon(line)).toMatchObject({ sentiment: "neutral", category: "other", source: "lexicon" })
  })

  it.each(SAFETY)("%j is a safety cue the word list never settles", (line) => {
    expect(hasSafetyCue(line)).toBe(true)
    expect(classifyWithLexicon(line)).toBeNull()
  })
})
