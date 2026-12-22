import { COMPANY } from "./company"

/**
 * Age rules, and where the age itself comes from.
 *
 * The rules below all take an age. `ageFrom` at the bottom of this file is how
 * that number is obtained, and every caller should go through it rather than
 * reading `profiles.age` directly — see its comment for why a stored age is a
 * fact with an expiry date on it.
 *
 * Three rules that all happen to be about age:
 *
 *  0. **An account is an adult.** `ACCOUNT_MIN_AGE`, below. Blend'n is 18+ —
 *     the store listings say so, and the owner ruled it on 2026-09-27
 *     (SCRUM-330). The floor used to be 13. An account with a known age under
 *     18 takes part nowhere (`participationDenial`, SCRUM-1169); rule 1 still
 *     guards the dating fields of every account whose age is unknown.
 *
 *  1. **Dating intent requires 18.** It gated the dating tag, not the account,
 *     while the floor was 13 — a 14-year-old could tick "open to dating" and be
 *     ranked into the same pool as adults. No new account can be under 18 now,
 *     but the ones already on file can, and so can an OAuth account whose age
 *     is still unknown.
 *
 *  2. **An event can require a minimum age.** A club night is 21+ whatever
 *     anyone ticked, and the organiser is the one who knows.
 *
 * Both **fail closed on an unknown age**, which is the whole reason these are
 * functions rather than inline comparisons. `age` is nullable and OAuth
 * accounts are created without one, so `age < 18` is `null < 18` is `true` in
 * JavaScript — the naive check lets exactly the unknown case through. Written
 * once, tested once, and the five call sites cannot each get it wrong
 * differently.
 */

export const DATING_MIN_AGE = 18

/**
 * The youngest anyone may be to hold a new account (SCRUM-330). Every check —
 * sign-up's age, a profile's age, a birth date, finishing onboarding — reads
 * this one number, and so does the sentence below.
 */
export const ACCOUNT_MIN_AGE = 18

/**
 * The oldest age a new account or profile write may carry (SCRUM-923). 120 let
 * a typo'd year — 1912 for 1995 — store a 114-year-old; nobody on a networking
 * app is that. Stored ages above it are left alone (`ageFrom` still reads them).
 */
export const ACCOUNT_MAX_AGE = 100

/** What a person under `ACCOUNT_MIN_AGE`, or with no age yet, is told. */
export const ADULTS_ONLY = `Blend’n is for people ${ACCOUNT_MIN_AGE} and over.`

/** Whether this age may hold a new account. Unknown is a no. */
export function isAdult(age: number | null | undefined): boolean {
  return typeof age === "number" && age >= ACCOUNT_MIN_AGE
}

/** What someone who may not take part yet is told (SCRUM-331). */
export const FINISH_ONBOARDING = `Finish setting up your profile first. ${ADULTS_ONLY}`

/**
 * What an account known to be under 18 is told wherever it tries to take part
 * (SCRUM-1169, D-026): adults only, and where to write when the birth date on
 * file is wrong. Staff correct it there (`scripts/under-18-accounts.ts --correct`).
 */
export const UNDER_18_ACCOUNT = `${ADULTS_ONLY} If your date of birth is wrong, write to ${COMPANY.grievance.email}.`

/**
 * What `participationDenial` reads. `under_18_since` is required, not optional,
 * so a caller whose select leaves it out does not typecheck: a missing column
 * would otherwise read as "not stamped". Spread `participationSelect`.
 */
export type ParticipationProfile = AgeSource & { onboarded: boolean; under_18_since: Date | null }

/** The columns `participationDenial` needs, for every caller's `select`. */
export const participationSelect = { onboarded: true, age: true, date_of_birth: true, under_18_since: true } as const

/**
 * Why this profile may not take part — RSVP, check in, use the board, DM — or
 * `null` when it may. The one place that decides which refusal an account
 * gets; every route answers from it.
 *
 * - **Known to be under 18** (SCRUM-1169): a derived age under
 *   `ACCOUNT_MIN_AGE`, or `under_18_since` set, onboarded or not. `kind: "age"`
 *   with a known age, the answer an event's door gives a known too-young age:
 *   `AGE_RESTRICTED`, which the app shows as written, with no fix to offer.
 * - **Not finished** (SCRUM-331): not onboarded and no adult age on file.
 *   Google and Apple accounts arrive with no age and the app holds them at
 *   "The basics"; without this the hold was a client convention and the raw
 *   API let them straight in. `PROFILE_INCOMPLETE`, whose fix is onboarding.
 *
 * Onboarded accounts from before age was asked have none and keep working. No
 * profile at all cannot happen (sign-up and OAuth both create one), so it is a
 * no.
 */
export function participationDenial(
  profile: ParticipationProfile | null | undefined
):
  | { kind: "age"; message: typeof UNDER_18_ACCOUNT; unknownAge: false }
  | { kind: "unfinished"; message: typeof FINISH_ONBOARDING }
  | null {
  if (profile && isKnownMinor(profile)) return { kind: "age", message: UNDER_18_ACCOUNT, unknownAge: false }
  if (profile && (profile.onboarded || isAdult(ageFrom(profile)))) return null
  return { kind: "unfinished", message: FINISH_ONBOARDING }
}

/** Whether this account is known to be under 18: stamped, or a derived age under `ACCOUNT_MIN_AGE`. */
export function isKnownMinor(profile: Pick<ParticipationProfile, "under_18_since"> & AgeSource, now: Date = new Date()): boolean {
  const age = ageFrom(profile, now)
  return profile.under_18_since != null || (age != null && age < ACCOUNT_MIN_AGE)
}

/** May this profile take part? `participationDenial` is `null`. */
export function mayParticipate(profile: ParticipationProfile | null | undefined): boolean {
  return participationDenial(profile) === null
}

/** Every intent that is gated on age. `dating` is currently the only one. */
const AGE_GATED_INTENTS = ["dating"] as const

/**
 * May this account carry `dating` as an intent?
 *
 * Unknown age is a no. That is a real refusal for OAuth users, who have no age
 * until the app asks for one — and the alternative is a pool where "we do not
 * know how old you are" is treated as "you are an adult".
 */
export function mayDate(age: number | null | undefined): boolean {
  return typeof age === "number" && age >= DATING_MIN_AGE
}

/**
 * Why this set of intents is refused, or `null` if it is allowed.
 *
 * Returns prose because every caller shows it to the person: a refusal that
 * does not say what rule was broken reads as a bug, and the two cases need
 * different actions from the user — one adds their age, the other cannot
 * proceed at all.
 */
/**
 * Whether a choice is dating, however it was written. The intent is an enum,
 * but `looking_for` is free text — "Dating", " dating " — and a gate that only
 * matched the exact lowercase word would be one capital letter wide (SCRUM-294).
 */
const AGE_GATED_WORD = new RegExp(`\\b(?:${AGE_GATED_INTENTS.join("|")})\\b`)
// Compatibility-folded (fullwidth → ASCII), accents and invisible format
// characters dropped ("DATİNG", "dat​ing"), lower-cased, then matched as a
// word — "casual dating" counts, "updating" does not. Found by the security
// review: an exact match let look-alikes through for a minor.
const isAgeGated = (value: string) =>
  AGE_GATED_WORD.test(value.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").toLowerCase())

export function datingAgeRefusal(
  intents: readonly string[] | undefined,
  age: number | null | undefined
): string | null {
  if (!intents?.some(isAgeGated)) return null
  if (mayDate(age)) return null
  return age == null
    ? "Add your age to your profile before choosing dating."
    : `Dating is for ${DATING_MIN_AGE}+ only. Your other choices are fine.`
}

/**
 * Why orientation and "interested in" are refused for this account, or `null`.
 *
 * They exist for dating, and dating is 18+ — so under 18 the app never asks
 * (SCRUM-200) and this refuses a write that arrives anyway. Special-category
 * data from a child, held for a feature they cannot use, is the one field
 * worth being strict about. `show_orientation` is consent to show a value
 * that must not exist; refused on the same rule.
 */
export function orientationAgeRefusal(
  input: {
    orientations?: readonly string[]
    interested_in?: readonly string[]
    show_orientation?: boolean
  },
  age: number | null | undefined
): string | null {
  const carries =
    (input.orientations?.length ?? 0) > 0 ||
    (input.interested_in?.length ?? 0) > 0 ||
    input.show_orientation === true
  if (!carries) return null
  if (mayDate(age)) return null
  return age == null
    ? "Add your age to your profile first."
    : `Orientation and who you’re interested in are for ${DATING_MIN_AGE}+ only.`
}

/**
 * The same intents with `dating` removed when the account may not carry it.
 *
 * For the paths that seed rather than accept — check-in copies
 * `profiles.intent_default` onto the check-in row, and a profile written before
 * this rule existed can still hold `dating`. Dropping it quietly is right there:
 * the person is not making a choice at that moment, and refusing the check-in
 * over a stale profile field would keep them out of the room entirely.
 */
export function stripDating<T extends string>(
  intents: readonly T[],
  age: number | null | undefined
): T[] {
  if (mayDate(age)) return [...intents]
  return intents.filter((i) => !isAgeGated(i))
}

/**
 * Why this account cannot check in to an event with this minimum age, or `null`.
 *
 * `minAge` null means the event has no restriction, which is almost all of
 * them. An unknown age is refused, and the message says which of the two things
 * to do about it.
 */
export function minAgeRefusal(
  age: number | null | undefined,
  minAge: number | null | undefined
): string | null {
  if (minAge == null) return null
  if (typeof age === "number" && age >= minAge) return null
  return age == null
    ? `This event is ${minAge}+. Add your age to your profile to check in.`
    : `This event is ${minAge}+.`
}

/* -------------------------------------------------------------------------- */
/* Where the age comes from                                                    */
/* -------------------------------------------------------------------------- */

export interface AgeSource {
  date_of_birth?: Date | string | null
  age?: number | null
}

/**
 * How old someone is, right now.
 *
 * `profiles.age` was captured at signup, so it is wrong the day after and gets
 * wronger. Against the rules above that decay is silent and lands on exactly
 * the people they exist for: someone who signs up at 17 stays 17 in the table
 * forever, so `minAgeRefusal` keeps refusing them a year later — and someone
 * who typed 18 at 17 stays 18 with nothing to re-derive from.
 *
 * A birth date does not go stale. `date_of_birth` wins when present; `age` is
 * the fallback for every row written before the column existed, because a
 * number cannot be turned back into a date.
 *
 * **The date never leaves the server.** It is materially more identifying than
 * an age — a standard security-question answer, and half of an identity-theft
 * pair — so no route returns it and this is the only function that reads it.
 *
 * Returns `null` when we genuinely do not know, which the rules above already
 * treat as a refusal. Not zero: zero is younger than every `min_age` and would
 * hide every restricted event from OAuth accounts, which is the failure the
 * discovery filter deliberately avoids.
 *
 * `now` is injectable so the birthday boundary is testable without waiting a
 * year for it.
 */
export function ageFrom(source: AgeSource | null | undefined, now: Date = new Date()): number | null {
  if (!source) return null

  const dob = toDate(source.date_of_birth)
  if (dob) {
    const years = wholeYearsBetween(dob, now)
    // A future or implausible date is corrupt rather than informative. Falling
    // through to the stored number beats returning a negative age, which would
    // satisfy every `age >= minAge` comparison in this file.
    if (years >= 0 && years < 150) return years
  }

  return typeof source.age === "number" && Number.isFinite(source.age) ? source.age : null
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * The time zone every date begins in, 14 hours ahead of UTC all year. A birthday
 * counts from its first hour anywhere on earth, so nobody is refused on their
 * own 18th birthday for where they are (SCRUM-1648). The SQL that works out an
 * age (lib/regulars.ts, lib/room-person-facts.ts) reads the date in this zone.
 */
export const FIRST_TIME_ZONE = "Pacific/Kiritimati"
const FIRST_TIME_ZONE_MS = 14 * 60 * 60 * 1000

/**
 * Whole years from a birth date to the date `now` is in `FIRST_TIME_ZONE`.
 *
 * Never the server's local zone: `date_of_birth` is a bare date, read by its UTC
 * parts, and one day either side of a birthday is the difference between 17 and
 * 18 for exactly the people the gate is for.
 *
 * The month/day comparison is what makes it *whole* years: subtracting the year
 * numbers alone would make someone 18 on the 1st of January of the year they
 * turn 18, up to twelve months early.
 */
function wholeYearsBetween(from: Date, now: Date): number {
  const to = new Date(now.getTime() + FIRST_TIME_ZONE_MS)
  let years = to.getUTCFullYear() - from.getUTCFullYear()
  const monthDiff = to.getUTCMonth() - from.getUTCMonth()
  const dayDiff = to.getUTCDate() - from.getUTCDate()
  if (monthDiff < 0 || (monthDiff === 0 && dayDiff < 0)) years -= 1
  return years
}

/**
 * Parse a `YYYY-MM-DD` from a client into a date safe to store.
 *
 * `null` for anything malformed, in the future, or implying an age outside
 * `ACCOUNT_MIN_AGE`–`ACCOUNT_MAX_AGE`. The floor is the account floor: a birth date under it
 * is a person the product no longer admits (SCRUM-330).
 *
 * Built with `Date.UTC` rather than `new Date("YYYY-MM-DD")` so the stored day
 * is the day that was typed, wherever the server runs.
 */
export function parseDateOfBirth(input: unknown, now: Date = new Date()): Date | null {
  return dateOfBirthRefusal(input, now) === null ? calendarDate(input) : null
}

/** What a birth date that is not a real past date is told. */
export const DOB_NOT_A_DATE = "Enter a real date of birth in YYYY-MM-DD form."
/** What an implausibly old birth date is told (older than `ACCOUNT_MAX_AGE`). */
export const DOB_TOO_OLD = "Enter your real date of birth."
/** What an age above `ACCOUNT_MAX_AGE` is told. */
export const AGE_TOO_OLD = "Enter your real age."

/**
 * Why this birth date is refused, or `null` when it may be stored. One reason
 * per rule, so a 114-year-old is not told Blend'n is 18+ (SCRUM-923).
 */
export function dateOfBirthRefusal(input: unknown, now: Date = new Date()): string | null {
  const date = calendarDate(input)
  // The future by the date in UTC: a mistyped tomorrow is no birth date yet, not somebody under 18.
  if (!date || date.getTime() > now.getTime()) return DOB_NOT_A_DATE
  const years = wholeYearsBetween(date, now)
  if (years < ACCOUNT_MIN_AGE) return ADULTS_ONLY
  return years > ACCOUNT_MAX_AGE ? DOB_TOO_OLD : null
}

/**
 * Whether a profile write says its person is under `ACCOUNT_MIN_AGE`: a real
 * birth date under it, or, when no birth date is sent, an age under it. The
 * date wins over the number, as it does in `ageFrom` and at the write. The
 * profile PUT locks the account on it (`stampUnder18`, lib/under-18-lock.ts; D-027).
 */
export function entersUnder18(input: { age?: number | null; dateOfBirth?: string }, now: Date = new Date()): boolean {
  if (input.dateOfBirth !== undefined) return dateOfBirthRefusal(input.dateOfBirth, now) === ADULTS_ONLY
  return typeof input.age === "number" && input.age < ACCOUNT_MIN_AGE
}

/** A `YYYY-MM-DD` that is a real calendar day, or `null`. Built with `Date.UTC`, not `new Date(string)`. */
function calendarDate(input: unknown): Date | null {
  if (typeof input !== "string") return null

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim())
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null

  const date = new Date(Date.UTC(year, month - 1, day))

  // Catches 31 February and friends: the constructor rolls them forward, so a
  // round-trip mismatch means it was never a real calendar date.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }

  return date
}

/* -------------------------------------------------------------------------- */
/* The band a room shows before a reveal (D-030, SCRUM-1384)                   */
/* -------------------------------------------------------------------------- */

export type AgeBand = "18-24" | "25-34" | "35-44" | "45+"

/** How many people who checked in at an event must share a band before any row there shows it. */
export const AGE_BAND_FLOOR = 3

/** Wide on purpose: a band says roughly how old, never who. Null under 18 and when unknown. */
export function ageBand(age: number | null): AgeBand | null {
  if (age === null || age < ACCOUNT_MIN_AGE) return null
  return age <= 24 ? "18-24" : age <= 34 ? "25-34" : age <= 44 ? "35-44" : "45+"
}

/** The bands at least `AGE_BAND_FLOOR` people share, from an event's age histogram. */
export function bandsShown(histogram: { age: number; people: number }[]): Set<AgeBand> {
  const counts = new Map<AgeBand, number>()
  for (const { age, people } of histogram) {
    const band = ageBand(age)
    if (band) counts.set(band, (counts.get(band) ?? 0) + people)
  }
  return new Set([...counts].filter(([, n]) => n >= AGE_BAND_FLOOR).map(([band]) => band))
}
