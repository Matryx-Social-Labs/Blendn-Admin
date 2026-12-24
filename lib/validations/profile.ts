import { z } from "zod"
import { httpsUrl } from "@/lib/https-url"

import { ACCOUNT_MAX_AGE, ADULTS_ONLY, AGE_TOO_OLD, dateOfBirthRefusal, stripDating } from "@/lib/age"
import { isExpertise, MAX_EXPERTISE } from "@/lib/expertise"
import { isWorkField } from "@/lib/work-fields"
import { isHomeState, isLanguage, isSign, MAX_LANGUAGES, SIGN_SYSTEMS } from "@/lib/about-you"

/** Mirrors the `connection_intent` enum in prisma/schema.prisma. */
export const CONNECTION_INTENTS = ["dating", "networking", "friendship", "just_here"] as const

/**
 * "Just here for the event" is exclusive — it cannot be combined.
 *
 * It means "I am not looking to connect", so pairing it with `dating` or
 * `networking` is not a preference, it is a contradiction. The per-event screen
 * enforced this and `about-you` did not, so a real account ended up holding all
 * four at once — which `effectiveIntents` then had to interpret, and which the
 * damping in `lib/matching.ts` reads as a signal it is not.
 *
 * Enforced here rather than on either screen. Two clients agreeing is not a
 * rule; it is two clients that happen to agree until somebody writes a third,
 * or calls the API directly.
 */
export function intentsAreCoherent(intents: readonly string[]): boolean {
  return !(intents.includes("just_here") && intents.length > 1)
}

export const intentArray = z
  .array(z.enum(CONNECTION_INTENTS))
  .max(4)
  .refine(intentsAreCoherent, {
    message: "\"Just here for the event\" cannot be combined with anything else",
  })
  // After the rule above, so the same requests are refused as before.
  .transform((intents) => stripDating(intents))

/** Mirrors the gender values the dating compatibility table understands. */
export const GENDERS = ["woman", "man", "non_binary", "prefer_not_to_say"] as const

export const updateProfileSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  phone: z.string().max(20).optional().nullable(),
  // An age under 18 passes here and locks the account in the route (`entersUnder18`, D-027).
  age: z.number().int().min(0, AGE_TOO_OLD).max(ACCOUNT_MAX_AGE, AGE_TOO_OLD).optional().nullable(),

  /*
   * Birth date as `YYYY-MM-DD`. Write-only — no route returns it.
   *
   * Supersedes `age`, which is a snapshot that starts decaying the day it is
   * taken: someone who signs up at 17 is refused every 18+ event a year later
   * because the column still says 17. `lib/age.ts` explains the precedence.
   *
   * `age` stays accepted rather than being removed, because every row written
   * before this column existed has one and a number cannot be turned back into
   * a date. New clients should send this; old ones keep working.
   *
   * Refused rather than coerced when it is not a real past date or implies an
   * age over ACCOUNT_MAX_AGE: returning `null` from here would be
   * indistinguishable from "not sent", so a typo would silently store nothing
   * and the person would be told their profile saved. A real date under 18
   * passes here and locks the account in the route (`entersUnder18`, D-027).
   *
   * Not nullable: clearing a birth date has no use case, and the accepted way
   * to change one is to send the right one.
   */
  dateOfBirth: z
    .string()
    .superRefine((value, ctx) => {
      const message = dateOfBirthRefusal(value)
      if (message && message !== ADULTS_ONLY) ctx.addIssue({ code: "custom", message })
    })
    .optional(),
  location: z.string().max(200).optional().nullable(),
  // Where the person goes out normally, from `GET /events/cities`; null clears it. City level, the owner's only.
  homeCitySlug: z.string().min(1).max(64).optional().nullable(),
  bio: z.string().max(500).optional().nullable(),
  occupation: z.string().max(100).optional().nullable(),
  education: z.string().max(100).optional().nullable(),
  interests: z.array(z.string()).optional(),
  photos: z.array(httpsUrl()).max(6).optional(),
  /*
   * The tiny copy of `photos[0]` shown to viewers who have not earned the real
   * one. `createBlurDerivative` makes it client-side at 40px; the PUT stores it
   * only as the caller's own small sealed upload, moderates it like a photo, and
   * serves it only in the unrevealed branch (SCRUM-476).
   *
   * Nullable so it can be cleared. The byte ceiling keeps it a blur; it is
   * moderated because nothing proves it is a blur *of their photo* — it could be
   * any small image, which is why it is screened like one.
   */
  blur_photo: httpsUrl().nullish(),
  goals: z.array(z.string()).optional(),
  looking_for: z
    .array(z.string())
    .transform((choices) => stripDating(choices))
    .optional(),
  onboarded: z.boolean().optional(),

  /*
   * What this person is generally open to, settable from the profile at last.
   *
   * The column has existed since the matchmaking migration and its own schema
   * comment calls it "the default, not the truth" — but the only write path was
   * `PUT /events/:id/matches/preferences` with `remember: true`, which 403s
   * without an existing check-in. So a stable, person-level fact could only be
   * recorded after checking into an event, and the app was forced to ask at
   * check-in for no better reason than that. Per-event override stays where it
   * is; this is the default underneath it.
   */
  intent_default: intentArray.optional(),

  /*
   * `gender`, `interested_in`, `orientations`, `orientation` and
   * `show_orientation` are not here on purpose: they were asked for dating,
   * which is not offered (D-002). Installed builds still send them beside
   * other fields; an unknown key is dropped, so the rest of the save stands.
   */

  /**
   * How you would *like* to enter a room: named, or as a pseudonym.
   *
   * ## Why this is settable now, when it deliberately was not
   *
   * The rule being protected is **revealing must be a deliberate act in the
   * room**, and the old enforcement was to make this field unwritable — so the
   * only way to be named was to tap it, per event, every time.
   *
   * That protected the rule and broke the product. Someone who is happy to be
   * seen had to re-answer the same question at every door, and someone who
   * wanted to stay anonymous was never told what state they were in.
   *
   * The rule is now enforced where it belongs, in three places that did not
   * exist when the field was locked:
   *
   *  1. **This is a suggestion, not an application.** Check-in already returns
   *     it as `revealSuggestion` and creates the row with `revealed: false`
   *     regardless. Being named still takes a tap, every time.
   *  2. **A warning the first time.** Entering a room publicly shows what that
   *     means before it happens, once.
   *  3. **A banner, always.** The room says which state you are in for as long
   *     as you are in it, so "flipped it once and forgot" stops being possible.
   *
   * A setting nobody can see is worse than a setting with a warning on it. The
   * old design had the first; this has the second.
   *
   * Still defaults false. Anonymous remains what happens when you do nothing.
   */
  reveal_by_default: z.boolean().optional(),

  /*
   * Coarse field of work — a slug the server owns, never free text.
   *
   * Validated against the list rather than as a string, because
   * `profiles.interests` is the counter-example sitting in the same table:
   * free text, so "Software" and "software engineering" never match, and the
   * fix was two PRs. `GET /api/mobile/work-fields` serves the same list, so a
   * client cannot invent a nineteenth value and discover it silently stored.
   *
   * Nullable: clearing it has to be possible, and unlike the four preference
   * booleans there is no sensible default to fall back to.
   */
  work_field: z
    .string()
    .refine(isWorkField, { message: "Not a recognised field of work" })
    .optional()
    .nullable(),

  /**
   * What they do within that field — curated slugs, never free text.
   *
   * Validated for *existence* here and for *ownership* at the route, because
   * ownership depends on the `work_field` this same request may be changing:
   * `pruneExpertise` is the only place that knows what the profile will look
   * like afterwards. A schema-level cross-field refine would have to duplicate
   * that and would still be blind to the stored value when only the field moves.
   *
   * Capped here as well as in `pruneExpertise` — the cap is cheap and a
   * thousand-element array should be refused at the edge, not silently
   * truncated in the middle.
   */
  expertise: z
    .array(z.string().refine(isExpertise, { message: "Not a recognised specialism" }))
    .max(MAX_EXPERTISE, `Pick at most ${MAX_EXPERTISE}`)
    .optional(),

  // Settings the app has always shown and never stored. Four switches with no
  // columns behind them meant every toggle read ON regardless of what anyone
  // chose.
  push_enabled: z.boolean().optional(),
  show_online: z.boolean().optional(),
  read_receipts: z.boolean().optional(),
  share_location: z.boolean().optional(),
  /** Off unless they turn it on: friends are pseudonyms in a room by default. */
  friends_see_me_in_rooms: z.boolean().optional(),

  /*
   * Matching v2, display only (lib/about-you.ts). Curated slugs, refused when
   * unknown rather than dropped: a save that silently stores nothing is the
   * failure `work_field` above was written to avoid.
   */
  languages: z
    .array(z.string().refine(isLanguage, { message: "Not a recognised language" }))
    .max(MAX_LANGUAGES, `Pick at most ${MAX_LANGUAGES}`)
    .refine((l) => new Set(l).size === l.length, { message: "Each language once" })
    .optional(),
  home_state: z
    .string()
    .refine(isHomeState, { message: "Not a recognised state or territory" })
    .optional()
    .nullable(),
  /*
   * Opt-in: both or neither. `null` for both is how a person takes their sign
   * off; a sign without its calendar is refused, because "Leo" and "Simha"
   * are the same slug and only `sign_system` says which one they meant.
   */
  sun_sign: z
    .string()
    .refine(isSign, { message: "Not a recognised sign" })
    .optional()
    .nullable(),
  sign_system: z.enum(SIGN_SYSTEMS as [string, ...string[]]).optional().nullable(),
  /** "Shows up" on your card. Off unless turned on. */
  shows_up_badge: z.boolean().optional(),
  /** Every badge from check-ins on your card. On unless turned off. */
  show_badges: z.boolean().optional(),
})

/**
 * A sign and its calendar travel together: both set, both null, or neither
 * sent. Checked by the route (a refine here would hide `.shape`, which the
 * OpenAPI coverage test reads); `profiles_sign_shape` holds it in the table.
 */
export function signPairRefusal(p: { sun_sign?: string | null; sign_system?: string | null }): string | null {
  const sent = (v: unknown) => v !== undefined
  if (sent(p.sun_sign) !== sent(p.sign_system) || (p.sun_sign == null) !== (p.sign_system == null)) {
    return "Send sun_sign and sign_system together: both set, or both null to take your sign off"
  }
  return null
}

export const addInterestsSchema = z.object({
  categoryIds: z.array(z.string().uuid("Invalid category ID")).min(1, "At least one category is required"),
})

export const removeInterestsSchema = addInterestsSchema

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>
export type AddInterestsInput = z.infer<typeof addInterestsSchema>
export type RemoveInterestsInput = z.infer<typeof removeInterestsSchema>
