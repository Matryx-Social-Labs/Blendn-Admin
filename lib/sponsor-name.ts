import { clip } from "./utils"

/** The longest brand name the dashboard takes (`brandSchema`, `lib/sponsor-actions.ts`). */
export const SPONSOR_NAME_MAX = 120

/**
 * What a brand name loses before a room shows it: control characters, bidi
 * marks and overrides, zero-width spaces and `]`. Not ZWJ or ZWNJ (U+200D,
 * U+200C), which Indic scripts and emoji sequences are written with.
 */
const UNSHOWN = /[\p{Cc}\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\]]/gu

/**
 * A brand's name as a room shows it beside a sponsored message
 * (`metadata.sponsor_name`, the socket's `sponsorName`; SCRUM-1072): one line,
 * single spaces, nothing invisible, at most `SPONSOR_NAME_MAX`. Undefined when
 * nothing visible is left, so the field is absent rather than empty and the app
 * says "Partner".
 */
export function roomSponsorName(name: string | null | undefined): string | undefined {
  const clean = (name ?? "").replace(/\s/g, " ").replace(UNSHOWN, "").replace(/ +/g, " ").trim()
  return /[^\u200C\u200D ]/u.test(clean) ? clip(clean, SPONSOR_NAME_MAX) : undefined
}

/**
 * The normalised form of a brand name, used to catch duplicates.
 *
 * ## What this is for, and what it is emphatically not for
 *
 * An organiser types a sponsor free-hand, exactly as they type a venue that is
 * not on the platform. Ten organisers typing "Red Bull", "RedBull" and
 * "Red-Bull" produce ten rows, and when the real company arrives to claim, the
 * reviewer has ten to reconcile and the picker shows ten identical entries.
 *
 * So this is a **search key**: it drives the picker's "did you mean" and the
 * per-org uniqueness index.
 *
 * It is **never an identity**. "AT&T" and "ATT" collapse to the same key, and so
 * would an unrelated three-letter brand. Nothing may auto-merge on it, and the
 * merge UI shows full names, websites and claim status precisely so a human is
 * not deciding from this string.
 *
 * Unicode is folded via NFKD so "Café" and "Cafe" match — an organiser typing
 * on a phone keyboard will produce both.
 */
export function normaliseSponsorName(name: string): string {
  return name
    .normalize("NFKD")
    // Strip combining marks left behind by the decomposition (é → e + ´).
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    // Everything that is not a letter or digit, in any script. `&`, spaces,
    // hyphens and punctuation all disappear, which is the whole point.
    .replace(/[^\p{L}\p{N}]+/gu, "")
}

/**
 * Whether two names are the same brand as far as the duplicate check is
 * concerned. A convenience so call sites do not re-derive the rule.
 */
export function isSameSponsorName(a: string, b: string): boolean {
  const ka = normaliseSponsorName(a)
  // Two names that both normalise to nothing ("!!!" and "???") are not "the
  // same brand" — they are both unusable, and saying they match would let one
  // block the other from being created.
  return ka.length > 0 && ka === normaliseSponsorName(b)
}
