import {
  ACCOUNT_MAX_AGE,
  ADULTS_ONLY,
  AGE_TOO_OLD,
  DOB_NOT_A_DATE,
  DOB_TOO_OLD,
  dateOfBirthRefusal,
  DATING_MIN_AGE,
  entersUnder18,
  ageFrom,
  datingAgeRefusal,
  mayDate,
  mayParticipate,
  minAgeRefusal,
  FINISH_ONBOARDING,
  participationDenial,
  UNDER_18_ACCOUNT,
  parseDateOfBirth,
  stripDating,
} from "@/lib/age"
import { updateProfileSchema } from "@/lib/validations/profile"
import { COMPANY } from "@/lib/company"

/**
 * The age rules, and the one that JavaScript gets wrong for free.
 *
 * `profiles.age` is nullable and every OAuth account is created without one, so
 * the naive `age < 18` is `null < 18` — which is `true`, meaning the unknown
 * case sails through the check written to stop it. That single coercion is why
 * these are functions rather than inline comparisons at five call sites.
 */

describe("dating is 18+", () => {
  it("admits an adult", () => {
    expect(mayDate(DATING_MIN_AGE)).toBe(true)
    expect(mayDate(34)).toBe(true)
  })

  it("refuses someone below the line", () => {
    expect(mayDate(17)).toBe(false)
    expect(mayDate(13)).toBe(false)
  })

  it("refuses an unknown age rather than treating it as adult", () => {
    // The case the whole file exists for.
    expect(mayDate(null)).toBe(false)
    expect(mayDate(undefined)).toBe(false)
  })

  it("does not coerce null into a passing comparison", () => {
    // `null < 18` is false and `null >= 18` is false, so which comparison you
    // write decides whether an unknown age is admitted. Pinned explicitly
    // because it is the exact bug this replaces.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((null as any) < DATING_MIN_AGE).toBe(true)
    expect(mayDate(null)).toBe(false)
  })
})

describe("datingAgeRefusal", () => {
  it("says nothing when dating was not asked for", () => {
    expect(datingAgeRefusal(["networking", "friendship"], 15)).toBeNull()
    expect(datingAgeRefusal([], 15)).toBeNull()
    expect(datingAgeRefusal(undefined, 15)).toBeNull()
  })

  it("allows an adult to pick dating", () => {
    expect(datingAgeRefusal(["dating", "networking"], 30)).toBeNull()
  })

  it("refuses a 17-year-old and names the rule", () => {
    const refusal = datingAgeRefusal(["dating"], 17)
    expect(refusal).toMatch(/18\+/)
  })

  it("asks for an age rather than stating a rule the user cannot check", () => {
    // Two different refusals because they need two different actions: one
    // person adds their age, the other cannot proceed at all.
    expect(datingAgeRefusal(["dating"], null)).toMatch(/add your age/i)
    expect(datingAgeRefusal(["dating"], 17)).not.toMatch(/add your age/i)
  })

  it("catches dating anywhere in the list, not just first", () => {
    expect(datingAgeRefusal(["networking", "just_here", "dating"], 16)).not.toBeNull()
  })
})

describe("stripDating", () => {
  it("leaves an adult's intents alone", () => {
    expect(stripDating(["dating", "networking"], 25)).toEqual(["dating", "networking"])
  })

  it("removes only the gated tag, keeping the rest", () => {
    // Someone under 18 is still here to make friends. Dropping the whole array
    // would erase a choice they are entitled to make.
    expect(stripDating(["dating", "friendship"], 16)).toEqual(["friendship"])
  })

  it("strips on an unknown age", () => {
    expect(stripDating(["dating"], null)).toEqual([])
  })

  it("returns a copy rather than mutating the input", () => {
    // It is called on a row read straight out of Prisma; mutating that would
    // change what gets written back a few lines later.
    const original: string[] = ["dating", "networking"]
    stripDating(original, 15)
    expect(original).toEqual(["dating", "networking"])
  })
})

describe("an event with a minimum age", () => {
  it("says nothing for the events that have no restriction", () => {
    // Which is nearly all of them, so this is the hot path.
    expect(minAgeRefusal(15, null)).toBeNull()
    expect(minAgeRefusal(null, null)).toBeNull()
    expect(minAgeRefusal(null, undefined)).toBeNull()
  })

  it("admits someone exactly at the line", () => {
    expect(minAgeRefusal(18, 18)).toBeNull()
  })

  it("refuses someone below it, quoting the event's own number", () => {
    expect(minAgeRefusal(17, 21)).toBe("This event is 21+.")
  })

  it("refuses an unknown age and says what to do about it", () => {
    // Refused at the door even though the listing tolerates an unknown age:
    // hiding every restricted event from every OAuth account would empty their
    // feed, whereas this costs one tap and names the fix.
    expect(minAgeRefusal(null, 18)).toMatch(/add your age/i)
  })
})

/* -------------------------------------------------------------------------- */
/* Where the age comes from                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The rules above are only as good as the number they are given, and that
 * number used to be captured at signup — wrong the next day, and wrong in the
 * direction that matters. Someone who signs up at 17 stays 17 in the table
 * forever, so `minAgeRefusal` keeps refusing them a year later.
 *
 * The birthday boundary is the whole test. Everything else is bookkeeping.
 */

// Fixed so the boundary cases are stable, and mid-year so tests can step either
// side of a birthday without crossing a year end. Before 10:00Z, so 16 June has
// not begun anywhere yet.
const NOW = new Date("2026-06-15T09:00:00.000Z")

describe("ageFrom — the birthday boundary", () => {
  it("counts whole years, not calendar-year differences", () => {
    expect(ageFrom({ date_of_birth: "2008-06-15" }, NOW)).toBe(18)
  })

  it("is still 17 the day before the 18th birthday", () => {
    // The one that matters. Subtracting year numbers alone calls this 18 and
    // lets a 17-year-old past `minAgeRefusal`.
    expect(ageFrom({ date_of_birth: "2008-06-16" }, NOW)).toBe(17)
  })

  it("is 18 the day after", () => {
    expect(ageFrom({ date_of_birth: "2008-06-14" }, NOW)).toBe(18)
  })

  it("does not turn someone 18 on the 1st of January of their 18th year", () => {
    expect(ageFrom({ date_of_birth: "2008-12-31" }, NOW)).toBe(17)
  })

  it("handles a 29 February birthday in a non-leap year", () => {
    expect(ageFrom({ date_of_birth: "2008-02-29" }, NOW)).toBe(18)
  })
})

describe("a birthday counts from its first hour anywhere (SCRUM-1648)", () => {
  // Born 16 June 2008. The date begins in the first time zone, UTC+14, at 10:00Z on the 15th.
  const BORN = "2008-06-16"

  it.each([
    ["a second before it begins anywhere", "2026-06-15T09:59:59Z", 17, ADULTS_ONLY],
    ["as it begins in the first time zone", "2026-06-15T10:00:00Z", 18, null],
    ["at 00:10 in India", "2026-06-15T18:40:00Z", 18, null],
    ["at 23:50 in Vancouver", "2026-06-17T06:50:00Z", 18, null],
  ])("%s", (_, at, age, refusal) => {
    const now = new Date(at)
    expect(ageFrom({ date_of_birth: BORN }, now)).toBe(age)
    expect(dateOfBirthRefusal(BORN, now)).toBe(refusal)
    expect(parseDateOfBirth(BORN, now) === null).toBe(refusal !== null)
    expect(entersUnder18({ dateOfBirth: BORN }, now)).toBe(refusal !== null)
  })

  it("does not make tomorrow's date a birth date, or its writer under 18", () => {
    const now = new Date("2026-06-15T10:00:00Z")
    expect(dateOfBirthRefusal("2026-06-16", now)).toBe(DOB_NOT_A_DATE)
    expect(entersUnder18({ dateOfBirth: "2026-06-16" }, now)).toBe(false)
    expect(dateOfBirthRefusal("2026-06-15", now)).toBe(ADULTS_ONLY)
  })

  it("is the same day for an event's own minimum age", () => {
    const at = (time: string) => minAgeRefusal(ageFrom({ date_of_birth: "2005-06-16" }, new Date(`2026-06-15T${time}Z`)), 21)
    expect(at("09:59:59")).not.toBeNull()
    expect(at("10:00:00")).toBeNull()
  })
})

describe("ageFrom — falling back to the stored number", () => {
  it("uses the stored age when there is no date", () => {
    // Every row written before the column existed. A number cannot be turned
    // back into a date, so it stands until the person re-enters their birthday.
    expect(ageFrom({ age: 24 }, NOW)).toBe(24)
  })

  it("prefers the date over the stored number when both exist", () => {
    // The stored number is the stale one by construction.
    expect(ageFrom({ date_of_birth: "2000-01-01", age: 3 }, NOW)).toBe(26)
  })

  it("falls back when the date is corrupt", () => {
    expect(ageFrom({ date_of_birth: "not-a-date", age: 30 }, NOW)).toBe(30)
  })

  it("never returns a negative age for a future date", () => {
    // A negative age satisfies every `age >= minAge` comparison in this file.
    expect(ageFrom({ date_of_birth: "2099-01-01", age: 30 }, NOW)).toBe(30)
  })
})

describe("ageFrom — when we genuinely do not know", () => {
  it("is null, which the rules above already refuse", () => {
    expect(ageFrom({}, NOW)).toBeNull()
    expect(ageFrom(null, NOW)).toBeNull()
    expect(mayDate(ageFrom(null, NOW))).toBe(false)
  })

  it("is null rather than zero", () => {
    // Zero is younger than every min_age and would hide every restricted event
    // from OAuth accounts — the failure the discovery filter avoids on purpose.
    expect(ageFrom({ age: Number.NaN }, NOW)).toBeNull()
  })
})

describe("parseDateOfBirth", () => {
  it("stores the day that was typed, wherever the server runs", () => {
    // `new Date("2000-03-09")` is UTC midnight, which is the 8th in the
    // Americas. Built with Date.UTC so the calendar day survives.
    const d = parseDateOfBirth("2000-03-09", NOW)!
    expect([d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]).toEqual([2000, 2, 9])
  })

  it("rejects dates that do not exist", () => {
    // The constructor rolls 31 February forward; the round-trip check catches it.
    expect(parseDateOfBirth("2001-02-31", NOW)).toBeNull()
    expect(parseDateOfBirth("2001-13-01", NOW)).toBeNull()
  })

  it("rejects anything that is not YYYY-MM-DD", () => {
    expect(parseDateOfBirth("09/03/2000", NOW)).toBeNull()
    expect(parseDateOfBirth("2000-3-9", NOW)).toBeNull()
    expect(parseDateOfBirth(20000309, NOW)).toBeNull()
    expect(parseDateOfBirth(null, NOW)).toBeNull()
  })

  it("holds the account floor at 18", () => {
    // Blend'n is 18+ (SCRUM-330): a birth date under it is a person the
    // product no longer admits.
    const eighteenToday = `${NOW.getUTCFullYear() - 18}-${String(NOW.getUTCMonth() + 1).padStart(2, "0")}-${String(NOW.getUTCDate()).padStart(2, "0")}`
    const eighteenTomorrow = new Date(Date.UTC(NOW.getUTCFullYear() - 18, NOW.getUTCMonth(), NOW.getUTCDate() + 1))
      .toISOString()
      .slice(0, 10)
    expect(parseDateOfBirth(eighteenToday, NOW)).not.toBeNull()
    expect(parseDateOfBirth(eighteenTomorrow, NOW)).toBeNull()
    expect(parseDateOfBirth("2013-06-15", NOW)).toBeNull()
  })

  it("rejects the future and the implausible", () => {
    expect(parseDateOfBirth("2030-01-01", NOW)).toBeNull()
    expect(parseDateOfBirth("1850-01-01", NOW)).toBeNull()
  })

  it("holds the account ceiling (SCRUM-923: 1912 was accepted as 114)", () => {
    const born = (yearsAgo: number, dayOffset = 0) =>
      new Date(Date.UTC(NOW.getUTCFullYear() - yearsAgo, NOW.getUTCMonth(), NOW.getUTCDate() + dayOffset))
        .toISOString()
        .slice(0, 10)
    expect(parseDateOfBirth(born(ACCOUNT_MAX_AGE), NOW)).not.toBeNull()
    // The day after turning ACCOUNT_MAX_AGE + 1 is already over the line.
    expect(parseDateOfBirth(born(ACCOUNT_MAX_AGE + 1), NOW)).toBeNull()
    expect(parseDateOfBirth("1912-06-15", NOW)).toBeNull()
  })
})

describe("each refusal of a birth date names its own reason (SCRUM-923)", () => {
  it("says which rule was broken, and nothing else", () => {
    expect(dateOfBirthRefusal("1995-06-15", NOW)).toBeNull()
    expect(dateOfBirthRefusal("2013-06-15", NOW)).toBe(ADULTS_ONLY)
    expect(dateOfBirthRefusal("1912-06-15", NOW)).toBe(DOB_TOO_OLD)
    expect(dateOfBirthRefusal("2030-01-01", NOW)).toBe(DOB_NOT_A_DATE)
    expect(dateOfBirthRefusal("2001-02-31", NOW)).toBe(DOB_NOT_A_DATE)
    expect(dateOfBirthRefusal("15/06/1995", NOW)).toBe(DOB_NOT_A_DATE)
  })

  it("is what the profile and signup schemas return", () => {
    const msg = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues[0]?.message
    expect(msg(updateProfileSchema.safeParse({ dateOfBirth: "1912-06-15" }))).toBe(DOB_TOO_OLD)
    // Under 18 is not the schema's: the route locks the account on it (`entersUnder18`, D-027).
    expect(updateProfileSchema.safeParse({ dateOfBirth: "2013-06-15" }).success).toBe(true)
    expect(updateProfileSchema.safeParse({ age: 15 }).success).toBe(true)
    expect(msg(updateProfileSchema.safeParse({ age: -1 }))).toBe(AGE_TOO_OLD)
    expect(msg(updateProfileSchema.safeParse({ age: ACCOUNT_MAX_AGE + 1 }))).toBe(AGE_TOO_OLD)
    expect(msg(updateProfileSchema.safeParse({ dateOfBirth: "nope" }))).toBe(DOB_NOT_A_DATE)
  })
})

describe("the profile write holds the same ceiling (SCRUM-923)", () => {
  it("refuses an age or a birth date past ACCOUNT_MAX_AGE", () => {
    expect(updateProfileSchema.safeParse({ age: ACCOUNT_MAX_AGE }).success).toBe(true)
    expect(updateProfileSchema.safeParse({ age: ACCOUNT_MAX_AGE + 1 }).success).toBe(false)
    expect(updateProfileSchema.safeParse({ dateOfBirth: "1912-06-15" }).success).toBe(false)
  })
})

describe("free-text dating is caught however it is written (SCRUM-294, security review)", () => {
  // `looking_for` is free text: an exact match after trim and lowercase let
  // look-alikes through for a minor, and failed to strip them on an age drop.
  const variants = ["DATİNG", "dat​ing", "ｄａｔｉｎｇ", "dáting", "casual dating", "Dating!"]

  it.each(variants)("refuses %j under 18", (value) => {
    expect(datingAgeRefusal([value], 17)).toBe("Dating is for 18+ only. Your other choices are fine.")
  })

  it.each(variants)("strips %j when the age is under 18", (value) => {
    expect(stripDating([value, "travel"], 16)).toEqual(["travel"])
  })

  it("does not mistake a word that merely contains it", () => {
    expect(datingAgeRefusal(["updating my photos", "candidates"], 17)).toBeNull()
  })
})

describe("mayParticipate (SCRUM-331)", () => {
  const years = (n: number) => {
    const d = new Date()
    d.setUTCFullYear(d.getUTCFullYear() - n)
    return d
  }

  const profile = (p: { onboarded: boolean; age?: number | null; date_of_birth?: Date | null; under_18_since?: Date | null }) => ({
    age: null,
    date_of_birth: null,
    under_18_since: null,
    ...p,
  })

  it("lets an onboarded profile with no age take part — from before age was asked", () => {
    expect(mayParticipate(profile({ onboarded: true }))).toBe(true)
    expect(mayParticipate(profile({ onboarded: true, age: 30 }))).toBe(true)
  })

  it("refuses a known age under 18, onboarded or not (SCRUM-1169)", () => {
    expect(mayParticipate(profile({ onboarded: true, age: 16 }))).toBe(false)
    expect(mayParticipate(profile({ onboarded: true, date_of_birth: years(17) }))).toBe(false)
    expect(mayParticipate(profile({ onboarded: false, age: 17 }))).toBe(false)
  })

  it("refuses a stamped account whatever its age says (SCRUM-1169)", () => {
    expect(mayParticipate(profile({ onboarded: true, under_18_since: new Date() }))).toBe(false)
    expect(mayParticipate(profile({ onboarded: true, age: 30, under_18_since: new Date() }))).toBe(false)
  })

  it("lets a profile still in onboarding take part only with an adult age on file", () => {
    expect(mayParticipate(profile({ onboarded: false, age: 18 }))).toBe(true)
    expect(mayParticipate(profile({ onboarded: false, age: 25 }))).toBe(true)
    expect(mayParticipate(profile({ onboarded: false }))).toBe(false)
  })

  it("reads the age from the birth date first, as every age rule does", () => {
    // A stored 30 that the birth date contradicts is not an adult.
    expect(mayParticipate(profile({ onboarded: false, age: 30, date_of_birth: years(16) }))).toBe(false)
    expect(mayParticipate(profile({ onboarded: false, date_of_birth: years(25) }))).toBe(true)
  })

  it("says no when there is no profile at all", () => {
    expect(mayParticipate(null)).toBe(false)
    expect(mayParticipate(undefined)).toBe(false)
  })

  describe("which refusal (SCRUM-1169): the one place the callers ask", () => {
    const minor = { kind: "age", message: UNDER_18_ACCOUNT, unknownAge: false }
    const unfinished = { kind: "unfinished", message: FINISH_ONBOARDING }

    it("a known under-18 or a stamped account is told adults only, as a known age (AGE_RESTRICTED)", () => {
      expect(participationDenial(profile({ onboarded: true, age: 16 }))).toEqual(minor)
      expect(participationDenial(profile({ onboarded: false, date_of_birth: years(16) }))).toEqual(minor)
      expect(participationDenial(profile({ onboarded: true, under_18_since: new Date() }))).toEqual(minor)
      expect(participationDenial(profile({ onboarded: false, age: 25, under_18_since: new Date() }))).toEqual(minor)
    })

    it("an unfinished adult-or-unknown account is told to finish, exactly as before (PROFILE_INCOMPLETE)", () => {
      expect(participationDenial(profile({ onboarded: false }))).toEqual(unfinished)
      expect(participationDenial(null)).toEqual(unfinished)
    })

    it("nobody else is refused", () => {
      expect(participationDenial(profile({ onboarded: true }))).toBeNull()
      expect(participationDenial(profile({ onboarded: false, age: 25 }))).toBeNull()
    })
  })
})

describe("the sentence a blocked under-18 account reads (SCRUM-1169)", () => {
  it("says adults only first, then where to write", () => {
    expect(UNDER_18_ACCOUNT.startsWith(ADULTS_ONLY)).toBe(true)
    expect(UNDER_18_ACCOUNT).toContain(COMPANY.grievance.email)
  })

  it("never reads as a fixable missing age to the installed app (/add your (age|date of birth)/i offers Add your age)", () => {
    expect(UNDER_18_ACCOUNT).not.toMatch(/add your (age|date of birth)/i)
  })
})

describe("entersUnder18 — what the profile PUT locks an account on (D-027)", () => {
  it("is an age under 18, or a real birth date under 18", () => {
    expect(entersUnder18({ age: 17 }, NOW)).toBe(true)
    expect(entersUnder18({ age: 0 }, NOW)).toBe(true)
    expect(entersUnder18({ dateOfBirth: "2009-06-16" }, NOW)).toBe(true) // 17, a day short of 18
    expect(entersUnder18({ dateOfBirth: "2013-06-15" }, NOW)).toBe(true)
  })

  it("is not an adult, an unknown, a too-old date, or something that is not a date", () => {
    expect(entersUnder18({ age: 18 }, NOW)).toBe(false)
    expect(entersUnder18({ dateOfBirth: "2008-06-15" }, NOW)).toBe(false) // 18 today
    expect(entersUnder18({ age: null }, NOW)).toBe(false)
    expect(entersUnder18({}, NOW)).toBe(false)
    expect(entersUnder18({ dateOfBirth: "1912-06-15" }, NOW)).toBe(false)
    expect(entersUnder18({ dateOfBirth: "2030-01-01" }, NOW)).toBe(false)
    expect(entersUnder18({ dateOfBirth: "15/06/2012" }, NOW)).toBe(false)
  })

  it("reads the birth date over the age when both are sent, as every age rule does", () => {
    expect(entersUnder18({ age: 30, dateOfBirth: "2013-06-15" }, NOW)).toBe(true)
    expect(entersUnder18({ age: 0, dateOfBirth: "1995-06-15" }, NOW)).toBe(false)
  })
})
