import { logger } from "@/lib/logger"
import { nameForRef } from "@/lib/conversation-identity"
import { refRoomBanRefusal } from "@/lib/room-ban"
import { NextRequest, after } from "next/server"
import { db } from "@/lib/db"
import { checkBlurPhoto, checkProfilePhoto, deleteReplacedBlur, moderateBlurPhoto, moderateProfilePhoto } from "@/lib/photos"
import { photoStatesFor, pulledPhotos, recordPhotoCheck } from "@/lib/photo-checks"
import { profileBadges } from "@/lib/profile-badges"
import {
  ADULTS_ONLY,
  ageFrom,
  datingAgeRefusal,
  entersUnder18,
  isAdult,
  mayDate,
  orientationAgeRefusal,
  parseDateOfBirth,
  stripDating,
} from "@/lib/age"
import { deriveInterestedIn, type Gender, type Orientation } from "@/lib/dating"
import { expertiseLabels, pruneExpertise } from "@/lib/expertise"
import { blockedEitherWay } from "@/lib/conversations"
import { friendOfferFor } from "@/lib/friend-offer"
import { identityForRef, nonEventRoomCard } from "@/lib/identity"
import { roomPseudonymOrNull } from "@/lib/anonymous-names"
import { citySlugFor, cityCatalogue } from "@/lib/cities"
import { profileForSelfResponse } from "@/lib/self-profile"
import { roomPersonFacts } from "@/lib/room-person-facts"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { accountRefusal } from "@/lib/account-refusal"
import { blockAccountNow } from "@/lib/account-blocklist"
import { evictUserSockets } from "@/lib/socket-server"
import { endStampedCheckIns, stampUnder18 } from "@/lib/under-18-lock"
import { userIdFromRef } from "@/lib/room-handle"
import { rateLimit, userLimit } from "@/lib/rate-limit"
import { changesTierB, normaliseLanguages, TIER_B_REFUSAL, writeTierB } from "@/lib/tier-b"
import {
  successResponse,
  validationErrorResponse,
  unauthorizedResponse,
  forbiddenResponse,
  errorResponse,
  notFoundResponse,
  serverErrorResponse,
  ErrorCode,
} from "@/lib/api-response"
import { signPairRefusal, updateProfileSchema } from "@/lib/validations/profile"
import { homeStateLabel, isHomeStateIn, languageLabels, listCountry, profileListsFor, signLabel, westernSignFor } from "@/lib/about-you"
import { locationToStore, storedCity } from "@/lib/location"
import { readJson } from "@/lib/api-input"
import { acquisitionSource } from "@/lib/product-events"
import { notifyFriendsHere } from "@/lib/room-friends"
import { screenUserText, textNotAllowedResponse } from "@/lib/moderation/user-text"

interface RouteParams {
  params: Promise<{ userId: string }>
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    /*
     * A room handle or a raw id (SCRUM-371). Resolved for every read below;
     * echoed as given in `id` and `profile.id` — `profiles.id` IS the user id,
     * so echoing only the top-level one would hand the real id back one level
     * down. Your own profile answers with your own id.
     */
    const { userId: ref } = await params
    // Get authenticated user
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }
    // A crew's, Blend's or board post's handle is a room card (SCRUM-864); see `GET /users/:id`.
    const card = await nonEventRoomCard(authUser.userId, ref)
    const userId = card ? card.userId : userIdFromRef(ref)
    // Banned from the room this handle came from: the chat's answer (`refRoomBanRefusal`).
    const banned = await refRoomBanRefusal(ref, authUser.userId)
    if (banned) return banned

    // Fetch user with profile
    const user = await db.user.findUnique({
      where: { id: userId },
      include: {
        profile: true,
        user_interests: {
          include: {
            category: true,
          },
        },
      },
    })

    if (!user) {
      return notFoundResponse("User not found")
    }

    const isSelf = authUser.userId === userId

    /*
     * `users/[userId]` checks this with the comment "someone you blocked could
     * keep reading your profile, which is most of what a block is for". This
     * route served a superset of that data and had no such check, so the block
     * was bypassed by changing `/users/` to `/profiles/` in the URL.
     */
    if (!isSelf && (await blockedEitherWay(authUser.userId, userId))) {
      return notFoundResponse("User not found")
    }

    /*
     * An allow-list, because a deny-list ships every column added later.
     *
     * This used to spread the whole `profiles` model and delete five fields,
     * which meant `gender`, `interested_in`, `goals`, `looking_for`,
     * `intent_default` and `reveal_by_default` all went to any authenticated
     * caller for any user id. `schema.prisma` says `gender`/`interested_in` are
     * collected **only** when intent includes dating, so that "less data is
     * held about people who had no reason to give it" -- and then this handed
     * both to strangers. Sexual orientation and stated dating intent for any
     * account on the platform.
     *
     * `users/[userId]` next door already selects explicitly. This now matches.
     */

    /*
     * Same gate as `users/[userId]` — `identityForRef`, so a room handle is
     * answered in its room's terms. This route serves a superset of that one,
     * so leaving it ungated would have made the other fix decorative.
     */
    const p = user.profile
    // Derived, so the number is true today rather than on the day they signed
    // up. See `ageFrom` in lib/age.ts — this is a read of the derived value,
    // never of `date_of_birth`, which is stripped from both branches below.
    const profileAge = ageFrom(p)

    const { room, identified, askedOnly } = card
      ? { room: null, identified: false, askedOnly: false }
      : await identityForRef(authUser.userId, ref)

    /*
     * A room card for somebody that room keeps anonymous — the same answer as
     * `GET /users/:ref`, for the same reason (see there and `IdentityScope`):
     * their pseudonym in that room, the roster's age band and new / regular
     * chip (`roomPersonFacts`), and nothing that is the same in every room. `work_field` and `expertise` go too: the Grid shows
     * a work field only past a small-room floor this route cannot apply, and
     * `blurPhoto` is one stored URL for every room they are in.
     */
    if (card || (room && !identified)) {
      // `pseudonym` only when the name IS a room pseudonym (SCRUM-1046): never for a crew's first name, never "Attendee".
      const pseudonym = card ? (card.pseudonym ? card.name : null) : await roomPseudonymOrNull(room!, userId)
      // The roster's band and chip, from the one helper; no age or city before a reveal (D-030).
      const { ageBand, tenure } = (await roomPersonFacts(authUser.userId, room, [userId])).get(userId)!
      return successResponse({
        id: ref,
        name: card ? card.name : (pseudonym ?? "Attendee"),
        ...(pseudonym !== null && { pseudonym }),
        profile: p ? { id: ref, age: null, onboarded: p.onboarded, location: null, ageBand, tenure } : null,
      })
    }

    const publicProfileFields = p && {
      id: ref,
      /*
       * No age or city for somebody this raw id does not name (D-030), and no band or chip: a raw id has no room to
       * count a band over (`personCardBody` on `/users/:id` answers the same). Keys kept, null, for installed builds.
       */
      age: identified ? profileAge : null,
      ...(!identified && { ageBand: null, tenure: null }),
      interests: p.interests,
      onboarded: p.onboarded,
      /*
       * Outside the identity gate on purpose — this is the whole reason it
       * exists as a separate column from `occupation`.
       *
       * "Works in design" is an attribute; "Principal Designer at Swiggy" is an
       * address. The coarse bucket is what a pseudonymous room can carry, and
       * the free text below stays behind the gate with the name and the photos.
       */
      work_field: p.work_field,
      /*
       * Outside the gate too, and for the same reason the line above is.
       *
       * "UX Research" is narrower than "Design" and still an attribute — it
       * describes a subject, not a person. That is exactly why the vocabulary
       * is curated and carries no seniority and no employer: had it been a text
       * box it would belong below, with the occupation.
       *
       * Labels, never slugs — a card must not render `design_ux_research`.
       */
      expertise: expertiseLabels(p.expertise),
      // Identifying free text, same rule as the name. Someone's employer and
      // their photographs single them out as surely as a name does.
      ...(identified
        ? {
            // Bio and orientation wait for an accepted request when only that request names them (A-32).
            ...(!askedOnly && { bio: p.bio }),
            occupation: p.occupation,
            education: p.education,
            photos: p.photos,
          }
        : {
            /*
             * The blurred half of "pseudonyms + blurred photos" — the state the
             * diagram on `private_conversations` describes.
             *
             * A stored derivative, never the real URL with a filter on it: a
             * blur applied in the app is undone by anyone who reads the payload,
             * and `photos` above is deliberately absent from this branch so
             * there is nothing to undo.
             *
             * One still. The app shows the main photo they chose and does not
             * cycle it — you cannot tell blurred frames apart, so motion there
             * reads as a rendering fault rather than a gallery.
             */
            blurPhoto: p.blur_photo,
          }),
      /*
       * Orientation, and only when *both* are true: they turned it on, and you
       * are someone who can already see who they are.
       *
       * Two gates rather than one because they answer different questions.
       * `show_orientation` is consent to show it at all — special-category data
       * under GDPR Article 9, so silence is not consent and the column defaults
       * false. `identified` is who to. A switch alone would publish it to any
       * caller holding a token, which is a wider audience than the person's own
       * name and photograph get, and that ordering is backwards.
       *
       * `gender` and `interested_in` stay withheld from everyone regardless.
       * They are matching inputs; the compatibility they compute surfaces as a
       * tag on a card, never as the values behind it.
       */
      ...(identified && !askedOnly && p.show_orientation ? { orientations: p.orientations } : {}),
      /*
       * Languages, home state and sign — labels, and only to somebody who can
       * see who this is. Before that they are Tier B (plan v2 §8.5): a card
       * shows one of them as a shared line in a room big enough to hide in,
       * never the set beside an age band and a chip.
       */
      ...(identified
        ? {
            languages: languageLabels(p.languages),
            home_state: homeStateLabel(p.home_state),
            sign: signLabel(p.sun_sign, p.sign_system),
          }
        : {}),
    }

    /*
     * Everything the owner may see about themselves: the whole row minus the
     * birth date, plus the derived age in place of the stored one.
     *
     * Destructured rather than re-listed so a new column reaches its owner
     * without a code change — the withholding is the deliberate part, and it
     * is one name long.
     */
    // `tier_b_changes` is the cooldown's ledger (lib/tier-b.ts), withheld with the birth date; `signup_source` is
    // analytics (SCRUM-1273), withheld so installed builds read the shape they always did; `under_18_since` is the
    // staff-side stamp (SCRUM-1169), withheld the same way.
    const { date_of_birth: _dob, tier_b_changes: _ledger, home_city_id: homeCityId, signup_source: _source, under_18_since: _stamp, ...selfProfileFields } = {
      ...p,
      age: profileAge,
      // The editor's prefill, never stored until they pick it (lib/about-you.ts).
      suggested_sun_sign: westernSignFor(p?.date_of_birth),
    }

    // Only for somebody this viewer may see, and never for themselves: the
    // offer to add a stranger as a friend would be a lookup (lib/friend-offer.ts).
    const friend = identified && !isSelf ? await friendOfferFor(authUser.userId, userId) : undefined
    /*
     * Badges, when the person shows them (`show_badges`, on unless turned off) and
     * to whoever may see who they are: the owner, or an identified viewer. Earned
     * from check-ins and derived here, never stored (lib/profile-badges.ts).
     */
    const badges = p && p.show_badges !== false && (isSelf || identified) ? await profileBadges(userId, p.shows_up_badge) : null
    // What you have earned, whether or not you show it: Me keeps the card when "Show my badges" is off (SCRUM-826). Yours only.
    const earnedBadges = isSelf && p ? (badges ?? (await profileBadges(userId, p.shows_up_badge))) : null
    // The owner's photos with the verdict on each: the ones up, then the ones moderation just pulled.
    const photoStates = isSelf && p ? await photoStatesFor(userId, p.photos) : null

    return successResponse({
      id: isSelf ? user.id : ref,
      email: isSelf ? user.email : undefined,
      // A room handle names its person by first name only (SCRUM-493).
      name: identified ? nameForRef(room, user.name) : "Attendee",
      ...(identified ? { image: user.image } : {}),
      // The join date only to somebody who may see who this is: before that it is a fingerprint (D-030).
      ...(identified && { createdAt: user.createdAt }),
      ...(friend && { friend }),
      profile: user.profile
        ? {
            /*
             * `selfProfileFields` rather than `user.profile`: the spread is a
             * deny-list, which is the exact pattern the comment above rejects
             * for the public branch. `date_of_birth` is the column that made
             * that concrete — added for the age gate, it would have started
             * appearing in this response the moment it was written, purely
             * because nothing here names its fields.
             *
             * Self still gets everything else, including the free text and the
             * dating fields the public branch withholds.
             */
            ...(isSelf ? { ...selfProfileFields, homeCitySlug: citySlugFor(await cityCatalogue(), homeCityId) } : publicProfileFields),
            location: identified ? storedCity(user.profile?.location) : null,
            ...(badges && { badges }),
            ...(earnedBadges && { earned_badges: earnedBadges }),
            ...(photoStates && { photo_states: photoStates }),
          }
        : null,
      interests: user.user_interests.map((ui) => ({
        id: ui.category.id,
        name: ui.category.name,
        slug: ui.category.slug,
        icon: ui.category.icon,
      })),
    })
  } catch (error) {
    logger.error("Get profile error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to get profile")
  }
}

/**
 * An age or birth date under 18 locks the account (D-027): stamped, no birth
 * date kept and no push token left (`stampUnder18`), refused from this
 * process's next request on, its sockets closed and its open check-ins ended.
 * It answers with the sentence a locked account reads at every entry.
 */
async function lockUnder18(userId: string) {
  const now = new Date()
  try {
    await stampUnder18(db, [userId], now)
  } catch (error) {
    logger.error("Could not lock an account under 18", { userId, error: error instanceof Error ? error.message : String(error) })
    throw error
  }
  blockAccountNow(userId)
  // Locked from here: what follows is logged when it fails, and the answer is still the lock's.
  try {
    evictUserSockets(userId)
    const checkIns = await endStampedCheckIns(db, now, [userId])
    if (checkIns.failed.length > 0) logger.error("Locked under 18: a check-in did not end", { userId, failed: checkIns.failed })
  } catch (error) {
    logger.error("Locked under 18: its sockets or check-ins were not closed", { userId, error: error instanceof Error ? error.message : String(error) })
  }
  return accountRefusal("under_18")
}

export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    const { userId } = await params

    // Get authenticated user
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    const limited = await rateLimit(request, userLimit("write", "profile-update", authUser.userId))
    if (limited) return limited

    // Users can only update their own profile
    if (authUser.userId !== userId) {
      return forbiddenResponse("Cannot update another user’s profile")
    }

    const body = await readJson(request)

    // Validate input
    const parsed = updateProfileSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }

    const {
      name, phone, age, dateOfBirth, location, bio, occupation, education, interests,
      photos: sentPhotos, blur_photo: sentBlur,
      goals, looking_for, onboarded, reveal_by_default,
      intent_default, gender, interested_in, work_field, expertise, show_orientation,
      push_enabled, show_online, read_receipts, share_location, friends_see_me_in_rooms,
      languages, home_state, sun_sign, sign_system, shows_up_badge, show_badges, homeCitySlug,
    } = parsed.data
    // Before anything is written: the request's other fields are not kept either.
    if (entersUnder18(parsed.data)) return await lockUnder18(userId)
    const signRefusal = signPairRefusal(parsed.data)
    if (signRefusal) return errorResponse(signRefusal, 400, "VALIDATION_ERROR")

    // A preview city is a fine home: someone in a city we have not opened yet still lives there.
    const catalogue = await cityCatalogue()
    const homeCity = homeCitySlug ? catalogue.cities.find((c) => c.slug === homeCitySlug && c.launchState !== "hidden") : null
    if (homeCitySlug && !homeCity) return errorResponse("That city isn’t available.", 400, "VALIDATION_ERROR")
    const homeCityData = homeCitySlug !== undefined ? { home_city_id: homeCity?.id ?? null } : {}

    /*
     * A home region from the account's own country (SCRUM-711): the home city
     * sent with this save, else the one on file. An account with no home city
     * keeps the schema's rule (any region we list), so installed builds, which
     * show India's states to everybody, still save.
     */
    if (typeof home_state === "string") {
      const cityId = homeCitySlug !== undefined ? (homeCity?.id ?? null) : (await db.profiles.findUnique({ where: { id: userId }, select: { home_city_id: true } }))?.home_city_id
      const country = listCountry(catalogue.cities.find((c) => c.id === cityId)?.country)
      if (country && !isHomeStateIn(country, home_state)) {
        return errorResponse(`Not a ${profileListsFor(country).regionWord} we list for your home city`, 400, "VALIDATION_ERROR")
      }
    }

    // What strangers read on the card is screened before anything is written (App Store 1.2).
    // `location` too: the free text the room card shows.
    const refusedText = screenUserText(userId, "profile", { name, bio, occupation, education, location })
    if (refusedText) return textNotAllowedResponse(refusedText.field, "That can’t go on your profile.")

    /*
     * A photo moderation pulled stays pulled (SCRUM-479). The app sends back
     * the list it last saw, so a save from a screen opened before the pull put
     * the photo back, on the profile and unchecked. Dropped, not refused: the
     * rest of the save is still what the person meant.
     *
     * ponytail: a pull landing between this read and the write below still
     * writes the URL back. Its object is already off the public bucket, so the
     * card shows nothing rather than the photo, and the next save drops it. A
     * conditional write on the photos read here closes it, if that is ever seen.
     */
    const pulled = await pulledPhotos([...(sentPhotos ?? []), ...(typeof sentBlur === "string" ? [sentBlur] : [])], userId)
    const photos = sentPhotos?.filter((u: string) => !pulled.has(u))
    const blur_photo = typeof sentBlur === "string" && pulled.has(sentBlur) ? undefined : sentBlur
    const normalizedLocation = await locationToStore(location)

    /*
     * One name for the labels, whichever key the request used.
     *
     * The singular is the deprecated shape (see `updateProfileSchema`) and it
     * loses to the array when a request somehow carries both — a client that
     * knows about `orientations` is the one whose intent we should follow. A
     * singular `null` means *clear it*, which is the empty array here.
     */
    const orientations =
      parsed.data.orientations ??
      (parsed.data.orientation !== undefined
        ? parsed.data.orientation
          ? [parsed.data.orientation]
          : []
        : undefined)

    /*
     * Dating is 18+, and this is one of the two places it can be written.
     *
     * The age that matters is the age *after* this request: someone sending
     * their age and their intent in one call — which is exactly what the
     * about-you screen does — must not be refused for a null they are in the
     * act of filling in.
     */
    /*
     * Validated in the schema, so a non-null string here always parses. Done
     * once because it is needed three times below: the gate, the demotion, and
     * the write.
     */
    const parsedDob = dateOfBirth !== undefined ? parseDateOfBirth(dateOfBirth) : null

    // `looking_for` too: "dating" there is gated like the intent (SCRUM-294).
    const touchesAgeGate =
      intent_default !== undefined ||
      looking_for !== undefined ||
      age !== undefined ||
      dateOfBirth !== undefined
    const touchesDating = gender !== undefined || orientations !== undefined
    // `interested_in` and the consent switch are gated on age too, and the
    // gate needs the stored age when the request does not carry one.
    const touchesOrientationGate = interested_in !== undefined || show_orientation !== undefined
    // `photos` joins the reasons to fetch: the moderation pass below only
    // checks URLs that are not already on the profile, so re-saving a profile
    // does not re-fetch and re-moderate the same three photos every time.
    /*
     * `work_field` and `expertise` join the reasons to fetch, and the condition
     * is `||` on BOTH: pruning needs the profile as it will be *after* this
     * request, and either half can arrive without the other. A request that
     * changes only the field must still drop specialisms the new field does not
     * own -- that is the whole case `pruneExpertise` exists for.
     */
    const touchesExpertise = work_field !== undefined || expertise !== undefined
    // Tier B facts: a change is stamped and rate-limited (step 10 review H1).
    const touchesTierB =
      languages !== undefined || home_state !== undefined || sun_sign !== undefined || work_field !== undefined
    // Finishing onboarding is gated on age (SCRUM-330), and needs to know whether it already happened.
    const finishesOnboarding = onboarded === true
    const existing =
      touchesAgeGate ||
      touchesDating ||
      touchesOrientationGate ||
      touchesExpertise ||
      touchesTierB ||
      finishesOnboarding ||
      photos !== undefined ||
      blur_photo !== undefined
        ? await db.profiles.findUnique({
            where: { id: userId },
            select: {
              onboarded: true,
              age: true,
              date_of_birth: true,
              under_18_since: true,
              intent_default: true,
              looking_for: true,
              gender: true,
              orientations: true,
              show_orientation: true,
              photos: true,
              blur_photo: true,
              work_field: true,
              expertise: true,
              languages: true,
              home_state: true,
              sun_sign: true,
              sign_system: true,
            },
          })
        : null

    // Stamped where this process has not heard of it yet: no age or birth date is written to a locked account.
    if (existing?.under_18_since && (age !== undefined || dateOfBirth !== undefined)) return await lockUnder18(userId)

    /*
     * Tier B (step 10 review H1; lib/tier-b.ts). Written by `writeTierB` below,
     * which compares, counts, stamps and writes under the row's lock — never
     * from this read, which another request may have overtaken. This read only
     * decides the create path: a profile that does not exist yet has nothing to
     * lock, nobody to protect, and gets its first answers stamped.
     */
    const firstTierB =
      !existing &&
      touchesTierB &&
      changesTierB({ languages, home_state, sun_sign, sign_system, work_field }, null)

    /*
     * Specialisms, against the field they will sit under.
     *
     * Both sides resolve to "what this request leaves behind", not "what it
     * sent": someone switching Design -> Finance sends no expertise at all, and
     * the stored slugs still have to go. Without this the card reads
     * "Finance & Banking - UX Psychology" indefinitely.
     */
    const effectiveWorkField = work_field !== undefined ? work_field : existing?.work_field
    const prunedExpertise = touchesExpertise
      ? pruneExpertise(
          expertise !== undefined ? expertise : existing?.expertise,
          effectiveWorkField
        )
      : undefined
    /*
     * The profile as it will be *after* this request, handed to `ageFrom` so
     * the gate applies the same precedence the read paths do — birth date over
     * stored number, whichever of the two this request happens to carry.
     *
     * Written as one source object rather than a chain of ternaries because
     * the precedence is the part that has to match `ageFrom` exactly: a gate
     * that reads the sent `age` while every reader derives from an existing
     * `date_of_birth` is a gate on a number nothing else believes.
     */
    const effectiveAge = ageFrom({
      date_of_birth: parsedDob ?? existing?.date_of_birth ?? null,
      age: age !== undefined ? age : (existing?.age ?? null),
    })

    /*
     * "Looking for: dating" is the same choice in free text. Onboarding offered
     * a 17-year-old the Dating card and this route stored it while refusing the
     * intent (SCRUM-294); same rule, same sentence.
     */
    const refusal =
      datingAgeRefusal(intent_default, effectiveAge) ?? datingAgeRefusal(looking_for, effectiveAge)
    if (refusal) return forbiddenResponse(refusal)
    const orientationRefusal = orientationAgeRefusal(
      { orientations, interested_in, show_orientation },
      effectiveAge
    )
    if (orientationRefusal) return forbiddenResponse(orientationRefusal)

    /*
     * Finishing onboarding needs an adult on file (SCRUM-330).
     *
     * Google and Apple create accounts with no age. The app holds them at "The
     * basics" until a birth date of 18+ is given; this is the same rule for any
     * client. Only the step from not-onboarded to onboarded is checked here; an
     * account known to be under 18 takes part nowhere, onboarded or not
     * (`participationDenial`, SCRUM-1169).
     */
    if (finishesOnboarding && !existing?.onboarded && !isAdult(effectiveAge)) {
      return forbiddenResponse(`${ADULTS_ONLY} Add your date of birth to finish.`)
    }

    /*
     * Lowering your age has to take the tag with it.
     *
     * Otherwise the gate is a one-time check at the moment of writing intent,
     * and the way past it is to set 25, tick dating, then set 15 — two requests
     * that are individually legal and leave a 15-year-old in the dating pool.
     * Stripped rather than refused: the age they are giving us is more likely
     * to be the true one, and refusing the correction is the wrong incentive.
     *
     * A new age or birth date under 18 locks the account before it gets here
     * (`lockUnder18`). What still arrives is an age cleared to `null` with no
     * birth date on file: unknown, which may not date either.
     */
    const demotedIntents =
      (age !== undefined || dateOfBirth !== undefined) &&
      intent_default === undefined &&
      existing?.intent_default?.length
        ? stripDating(existing.intent_default, effectiveAge)
        : null
    const stripsDating =
      demotedIntents !== null && demotedIntents.length !== existing?.intent_default.length
    // And from "looking for", on the same correction.
    const demotedLookingFor =
      (age !== undefined || dateOfBirth !== undefined) &&
      looking_for === undefined &&
      existing?.looking_for?.length
        ? stripDating(existing.looking_for, effectiveAge)
        : null
    const stripsLookingFor =
      demotedLookingFor !== null && demotedLookingFor.length !== existing?.looking_for.length
    /*
     * The same rule for orientation: an age that drops below 18 takes the
     * stored orientation, "interested in" and the consent to show them with
     * it. Otherwise "set 25, pick an orientation, set 15" leaves a child's
     * special-category data on the row (SCRUM-200).
     */
    const stripsOrientation =
      (age !== undefined || dateOfBirth !== undefined) &&
      !mayDate(effectiveAge) &&
      ((existing?.orientations?.length ?? 0) > 0 || existing?.show_orientation === true)

    /*
     * `interested_in` is derived from gender and orientation — but only when
     * the request did not supply it.
     *
     * Client-supplied always wins, and that precedence is the load-bearing
     * part. Two writers to one column with no ordering is exactly how someone's
     * hand-picked list gets silently replaced by a derived empty set on the
     * next save that happens to carry an orientation.
     *
     * Derivation returns null for every pair whose meaning is not settled —
     * "straight" plus "non-binary", "queer", "pansexual" — and null here means
     * *leave the column alone and let the app ask*, never "clear it".
     */
    const derivedInterestedIn =
      interested_in === undefined && touchesDating
        ? deriveInterestedIn(
            // The values *after* this request, so changing one of the pair
            // re-derives against the other rather than against nothing.
            (gender !== undefined ? gender : existing?.gender) as Gender | null | undefined,
            (orientations !== undefined ? orientations : existing?.orientations) as
              | Orientation[]
              | null
              | undefined
          )
        : null

    /*
     * The blurred photo is a copy of the primary one (SCRUM-476), so it is
     * judged against the primary this request leaves behind. Refused before
     * anything is sealed: a blur of no photo at all is a client bug.
     */
    const touchesBlur = photos !== undefined || blur_photo !== undefined
    const primaryBefore = existing?.photos?.[0] ?? null
    const primaryAfter = photos !== undefined ? (photos[0] ?? null) : primaryBefore
    const newBlur = typeof blur_photo === "string" && blur_photo !== existing?.blur_photo ? blur_photo : null
    if (newBlur && !primaryAfter) {
      return errorResponse("Add a photo before its blurred copy", 400, "no_photo")
    }

    /*
     * Written only as the caller's own small sealed upload, never a free URL:
     * that would let anyone point every viewer's card at any image. And never
     * outliving its photo — a new primary without a blur of its own, or no
     * photo at all, clears it. `undefined` leaves the column alone.
     *
     * Before the photos: sealing consumes an upload, so a refused blur must
     * not have used up the photos sent with it. A blur is cheap to make again.
     */
    let storedBlur: string | null | undefined
    if (newBlur) {
      const verdict = await checkBlurPhoto(newBlur, userId)
      if (!verdict.ok) return errorResponse(verdict.message, 400, verdict.code)
      storedBlur = verdict.url
      await recordPhotoCheck(verdict.url, userId, false)
      after(() => moderateBlurPhoto(verdict.url, userId))
    } else if (touchesBlur && (blur_photo === null || !primaryAfter || primaryAfter !== primaryBefore)) {
      storedBlur = null
    }

    /*
     * Every new photo is checked before it is stored.
     *
     * Nothing had ever checked a profile photo. `checkImageContent` was wired
     * to chat media and never to profiles, so the one image a stranger sees on
     * a match card was the one image nobody screened.
     *
     * Only URLs that are not already on the profile are checked: re-saving a
     * profile is the commonest write there is, and it must not re-fetch and
     * re-moderate the same three photos every time. Concurrently, not in
     * series -- six photos is one round trip, not six.
     */
    // The sealed copy of each new photo, by the URL the client sent (SCRUM-425).
    let sealedFor = new Map<string, string>()
    if (photos !== undefined && photos.length > 0) {
      const alreadyOnProfile = new Set(existing?.photos ?? [])
      // Once each: a URL listed twice is one photo, and its source is gone after one seal.
      const fresh = [...new Set(photos.filter((u: string) => !alreadyOnProfile.has(u)))]

      if (fresh.length > 0) {
        const verdicts = await Promise.all(
          fresh.map((u: string) => checkProfilePhoto(u, userId))
        )
        const bad = verdicts.find((v) => !v.ok)
        if (bad && !bad.ok) {
          return errorResponse(bad.message, 400, bad.code)
        }

        const sealed = verdicts.flatMap((v) => (v.ok ? [v.url] : []))
        sealedFor = new Map(fresh.map((u: string, i: number) => [u, sealed[i]]))

        /*
         * Recorded as unchecked now; the vendor check runs after the
         * response and upgrades or pulls the photo. The person's spinner
         * used to wait on OpenAI fetching and scoring the image, with no
         * deadline, on the one write that makes a photo appear.
         */
        await Promise.all(sealed.map((u: string) => recordPhotoCheck(u, userId, false)))
        after(() => Promise.all(sealed.map((u: string) => moderateProfilePhoto(u, userId))))
      }
    }
    const storedPhotos = photos?.map((u: string) => sealedFor.get(u) ?? u)


    // Tier B first, under its row lock: refused means nothing below is written either.
    if (touchesTierB && existing) {
      const tierB = await writeTierB(userId, { languages, home_state, sun_sign, sign_system, work_field })
      if (tierB === "refused") return errorResponse(TIER_B_REFUSAL, 429, ErrorCode.RATE_LIMITED)
    }

    // Update user record (name and/or primary photo)
    const userUpdate: Record<string, unknown> = {}
    if (name !== undefined) userUpdate.name = name
    /*
     * `User.image` is a MIRROR of the chosen primary photo, not a second
     * opinion about it.
     *
     * Two columns held a face and the surfaces disagreed: the match card read
     * `photos[0] ?? user.image`, conversations read `user.image` alone. A
     * Google avatar therefore counted as a face in some places and not others,
     * and it had never been through moderation anywhere.
     *
     * The clearing half is the part that was missing. This only ever SET the
     * column, so deleting every photo left the old image rendering on DM
     * avatars forever.
     */
    if (storedPhotos !== undefined) userUpdate.image = storedPhotos[0] ?? null
    if (Object.keys(userUpdate).length > 0) {
      await db.user.update({
        where: { id: userId },
        data: userUpdate,
      })
    }

    // Matching v2's switches (lib/about-you.ts). Absent means unchanged.
    const aboutYou = {
      ...(shows_up_badge !== undefined && { shows_up_badge }),
      ...(show_badges !== undefined && { show_badges }),
    }
    /*
     * A new profile's first Tier B answers, on the create path only: an
     * existing row's are written by `writeTierB` above and never here.
     */
    const firstAnswers = {
      ...(languages !== undefined && { languages: normaliseLanguages(languages) }),
      ...(home_state !== undefined && { home_state }),
      ...(sun_sign !== undefined && { sun_sign, sign_system }),
      ...(work_field !== undefined && { work_field }),
      ...(firstTierB && { tier_b_changed_at: new Date() }),
    }

    // Update or create profile
    // For `room:friends` below: was this person listed as "Friends here" before this save?
    const switches = friends_see_me_in_rooms !== undefined || show_online !== undefined
    const before = switches
      ? await db.profiles.findUnique({ where: { id: userId }, select: { friends_see_me_in_rooms: true, show_online: true } })
      : null
    await db.profiles.upsert({
      // An age or birth date is never written over a stamp set since `existing` was read: the write fails instead.
      where: { id: userId, ...((age !== undefined || dateOfBirth !== undefined) && { under_18_since: null }) },
      create: {
        id: userId,
        /*
         * Spread, like every field below it.
         *
         * These seven were the only ones in this object still passing a bare
         * optional, and under `strictUndefinedChecks` an explicit `undefined`
         * is a runtime error rather than "use the column default". The `update`
         * branch was fully converted and this one was not.
         *
         * That broke **every** profile write, not just the ones creating a row:
         * Prisma validates both branches of an `upsert` before it runs, so an
         * invalid `create` fails an update that would never have touched it.
         * The effect was that onboarding could not be completed and no profile
         * could be edited — signup worked, and then the account was stuck.
         */
        ...(name !== undefined && { name }),
        ...(phone !== undefined && { phone }),
        // The derived number when a date came with the request, so the stored
        // column stays a usable fallback and the dashboard keeps reading true.
        ...(parsedDob
          ? { age: effectiveAge, date_of_birth: parsedDob }
          : age !== undefined && { age }),
        ...(normalizedLocation !== undefined && { location: normalizedLocation }),
        ...(bio !== undefined && { bio }),
        ...(occupation !== undefined && { occupation }),
        ...(education !== undefined && { education }),
        interests: interests || [],
        photos: storedPhotos || [],
        ...(storedBlur !== undefined && { blur_photo: storedBlur }),
        goals: goals || [],
        looking_for: looking_for || [],
        onboarded: onboarded ?? false,
        ...(reveal_by_default !== undefined && { reveal_by_default }),
        ...homeCityData,
        // Conditional for the same reason as the four switches below: absent
        // must mean "unset", not "cleared". Writing `[]` here would look
        // identical to someone deliberately choosing nothing.
        ...(intent_default !== undefined && { intent_default }),
        ...(gender !== undefined && { gender }),
        ...(interested_in !== undefined && { interested_in }),
        ...(derivedInterestedIn !== null && { interested_in: derivedInterestedIn }),
        ...(orientations !== undefined && { orientations }),
        /*
         * Consent to show the labels, and it had never been written.
         *
         * The column, the validator, the two read gates and the switch on the
         * onboarding screen all shipped; this line did not. So turning the
         * switch on returned 200 and changed nothing, and the field stayed
         * false for everybody — which is the exact state the switch was added
         * to end, where orientation is collected, feeds `deriveInterestedIn`,
         * and is shown to nobody.
         *
         * It failed in the safe direction, which is why nothing caught it: no
         * data was over-exposed, the feature was simply inert. Found by sending
         * `show_orientation: true` to staging and reading `false` back.
         */
        ...(show_orientation !== undefined && { show_orientation }),
        // Tier B, first answers (`firstAnswers`).
        ...(prunedExpertise !== undefined && { expertise: prunedExpertise }),
        // Omitted rather than defaulted: the column defaults to true, which is
        // what the settings screen has always claimed, so nobody's apparent
        // settings change on the day these start being honoured.
        ...(push_enabled !== undefined && { push_enabled }),
        ...(show_online !== undefined && { show_online }),
        ...(read_receipts !== undefined && { read_receipts }),
        ...(share_location !== undefined && { share_location }),
        ...(friends_see_me_in_rooms !== undefined && { friends_see_me_in_rooms }),
        ...aboutYou,
        ...firstAnswers,
      },
      update: {
        ...(name !== undefined && { name }),
        ...(phone !== undefined && { phone }),
        ...(age !== undefined && { age }),
        // Same reasoning as the create branch: a date written here also
        // refreshes the number beside it, so the two never disagree on the day
        // they are set.
        ...(parsedDob && { date_of_birth: parsedDob, age: effectiveAge }),
        ...(normalizedLocation !== undefined && { location: normalizedLocation }),
        ...(bio !== undefined && { bio }),
        ...(occupation !== undefined && { occupation }),
        ...(education !== undefined && { education }),
        ...(interests !== undefined && { interests }),
        ...(storedPhotos !== undefined && { photos: storedPhotos }),
        ...(storedBlur !== undefined && { blur_photo: storedBlur }),
        ...(goals !== undefined && { goals }),
        ...(looking_for !== undefined && { looking_for }),
        ...(stripsLookingFor && { looking_for: demotedLookingFor! }),
        ...(onboarded !== undefined && { onboarded }),
        // A suggestion the room re-asks by way of a tap — check-in still
        // creates the row with `revealed: false` whatever this says.
        ...(reveal_by_default !== undefined && { reveal_by_default }),
        ...homeCityData,
        ...(intent_default !== undefined && { intent_default }),
        // Only when an age change has invalidated a tag they already had.
        ...(stripsDating && { intent_default: demotedIntents! }),
        ...(stripsOrientation && { orientations: [], interested_in: [], show_orientation: false }),
        ...(gender !== undefined && { gender }),
        ...(interested_in !== undefined && { interested_in }),
        // Only when the request did not supply it — client-supplied wins, and
        // a null derivation leaves the column alone rather than clearing it.
        ...(derivedInterestedIn !== null && { interested_in: derivedInterestedIn }),
        ...(orientations !== undefined && { orientations }),
        /*
         * Consent to show the labels, and it had never been written.
         *
         * The column, the validator, the two read gates and the switch on the
         * onboarding screen all shipped; this line did not. So turning the
         * switch on returned 200 and changed nothing, and the field stayed
         * false for everybody — which is the exact state the switch was added
         * to end, where orientation is collected, feeds `deriveInterestedIn`,
         * and is shown to nobody.
         *
         * It failed in the safe direction, which is why nothing caught it: no
         * data was over-exposed, the feature was simply inert. Found by sending
         * `show_orientation: true` to staging and reading `false` back.
         */
        ...(show_orientation !== undefined && { show_orientation }),
        // No Tier B here: `writeTierB` wrote it under the row's lock.
        // Also when only the FIELD moved -- see `prunedExpertise` above.
        ...(prunedExpertise !== undefined && { expertise: prunedExpertise }),
        ...(push_enabled !== undefined && { push_enabled }),
        ...(show_online !== undefined && { show_online }),
        ...(read_receipts !== undefined && { read_receipts }),
        ...(share_location !== undefined && { share_location }),
        ...(friends_see_me_in_rooms !== undefined && { friends_see_me_in_rooms }),
        ...aboutYou,
        updated_at: new Date(),
      },
    })

    // Either switch moved a person into or out of their friends' "Friends here": tell the
    // friends who are at the same event (and nobody when they were hidden both before and after).
    if (switches) {
      const was = before?.friends_see_me_in_rooms === true && before.show_online === true
      const now = (friends_see_me_in_rooms ?? before?.friends_see_me_in_rooms) === true && (show_online ?? before?.show_online ?? true) === true
      if (was || now) void notifyFriendsHere(userId, { force: true })
    }

    // Where the account came from (SCRUM-1273): the first source the app sends wins, and an unknown one is none.
    // After the save has committed, so a failure here is logged, never a 500 for a save that worked.
    const source = acquisitionSource((body as { source?: unknown }).source)
    if (source) {
      await db.profiles
        .updateMany({ where: { id: userId, signup_source: null }, data: { signup_source: source } })
        .catch((error) => logger.warn("signup source not recorded", { error: error instanceof Error ? error.message : String(error) }))
    }

    // The blur this write replaced or cleared leaves storage once moderation has passed it (SCRUM-520).
    // `storedBlur` is set only to a freshly sealed URL or null, so it is never the old one.
    const replacedBlur = existing?.blur_photo
    if (storedBlur !== undefined && replacedBlur) {
      after(() => deleteReplacedBlur(replacedBlur, userId))
    }

    // Fetch updated user with profile
    const user = await db.user.findUnique({
      where: { id: userId },
      include: {
        profile: true,
        user_interests: {
          include: {
            category: true,
          },
        },
      },
    })

    return successResponse({
      id: user!.id,
      email: user!.email,
      name: user!.name,
      image: user!.image,
      /*
       * Shaped, not raw. This is the eighth place the whole `profiles` row was
       * being spread into a response, and the only one neither #220 nor #221
       * found — because both were looking at read paths, and this is the
       * *write* path returning what it just wrote.
       *
       * It was caught by making a real PUT to staging and reading the body.
       */
      // `location` as every read gives it: never coordinates, even ones this save kept because the lookup failed (SCRUM-1229).
      profile: { ...profileForSelfResponse(user!.profile), location: storedCity(user!.profile?.location), homeCitySlug: citySlugFor(catalogue, user!.profile?.home_city_id) },
      interests: user!.user_interests.map((ui) => ({
        id: ui.category.id,
        name: ui.category.name,
        slug: ui.category.slug,
        icon: ui.category.icon,
      })),
    })
  } catch (error) {
    logger.error("Update profile error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to update profile")
  }
}
