import { logger } from "@/lib/logger"
import { accountRefusal } from "@/lib/account-refusal"
import { NextRequest } from "next/server"
import bcrypt from "bcryptjs"
import {
  DUMMY_HASH,
  emailKeysFor,
  mobileAccountKey,
  refuseOverEmailLimits,
  refuseOverKnownPhoneDay,
  releaseKnownPhoneDay,
  releaseMobileAccountAttempt,
  settleSigninSuccess,
  SigninAccountLocked,
} from "@/lib/dashboard-signin-limits"
import { profileForSelfResponse } from "@/lib/self-profile"
import { db } from "@/lib/db"
import {
  accountBlockReason,
  signAccessToken,
  signRefreshToken,
  storeRefreshToken,
} from "@/lib/mobile-auth"
import {
  successResponse,
  validationErrorResponse,
  unauthorizedResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { signinSchema } from "@/lib/validations/auth"
import { isPhoneKnownDevice, phoneKnownDeviceProof, phoneLimitKey } from "@/lib/known-device"
import { clientNetworkFrom } from "@/lib/client-ip"
import { RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW } from "@/lib/constants"
import { rateLimit, createAuthRateLimit, networkLimit, rateLimitedResponse } from "@/lib/rate-limit"
import { storedCity } from "@/lib/location"
import { readJson } from "@/lib/api-input"

/**
 * The installation, when this sign-in carries a valid known-phone proof for the account as it stands now (its password
 * and its last sign-out everywhere are in the proof, so either change kills it). One read, and only when a proof is sent.
 */
async function knownPhoneFor(email: string, installationId?: string, proof?: string): Promise<string | null> {
  if (!installationId || !proof) return null
  const user = await db.user.findUnique({ where: { email }, select: { password: true, mobile_sessions_revoked_at: true } })
  if (!user) return null
  const subject = { email, installationId, password: user.password, sessionsRevokedAt: user.mobile_sessions_revoked_at }
  return isPhoneKnownDevice(subject, proof) ? phoneLimitKey(subject) : null
}

export async function POST(request: NextRequest) {
  /*
   * The address first, before the body is read: its minute, then its 15 minutes. A try the minute refuses spends only
   * the minute, and a try either refuses spends nothing of the account's.
   */
  const rateLimitResult =
    (await rateLimit(request, networkLimit("auth:signin:minute", RATE_LIMIT_WINDOW.SIGNIN_MINUTE, RATE_LIMIT_MAX_REQUESTS.SIGNIN_MINUTE))) ??
    (await rateLimit(request, createAuthRateLimit("signin")))
  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const body = await readJson(request)

    // Validate input
    const parsed = signinSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }

    const { email, password, deviceInfo } = parsed.data
    /*
     * A phone that has signed in to this account before skips the two per-email windows below, so a stranger's wrong
     * guesses cannot lock its owner out (owner ruling A-18 (1); the dashboard's cookie, lib/known-device.ts). The per-IP
     * limits above still apply, and the password is still checked.
     */
    const knownPhone = await knownPhoneFor(email, deviceInfo?.installationId, parsed.data.knownDevice)
    const accountKey = mobileAccountKey(email, knownPhone ?? undefined)

    /*
     * The account on this network (D-134), whether or not it exists: people who share an address do not share an
     * allowance. Before the account's wider windows, so a try refused here spends nothing of what the account has
     * on another network.
     */
    const onThisNetwork = await rateLimit(
      request,
      networkLimit(accountKey, RATE_LIMIT_WINDOW.SIGNIN, RATE_LIMIT_MAX_REQUESTS.SIGNIN_ACCOUNT)
    )
    if (onThisNetwork) return onThisNetwork

    /*
     * The account from any network: one count, however many addresses the
     * tries come from.
     *
     * Same shape as the per-address limit in `/api/auth/forgot-password`.
     * Deliberately looser than that one (10/15min vs 3/hr) because this is a
     * person mistyping their own password, not a mailbomb.
     */
    const perAccount = await rateLimit(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: 10,
      // The key `mobileAccountKey` names, so a right password and a reset can give it back (SCRUM-944 part 1).
      // A known phone counts in its own window: strangers' guesses cannot lock it, and its own still count.
      keyGenerator: () => accountKey,
    })
    if (perAccount) return perAccount

    /*
     * The same per-email windows as the dashboard sign-in, counted against the
     * same address, so a try at either door is held against one budget.
     */
    const emailKeys = emailKeysFor(email)
    try {
      // A known phone has its own day cap in place of the account's (security review of SCRUM-944).
      if (knownPhone) await refuseOverKnownPhoneDay(email, knownPhone)
      else await refuseOverEmailLimits(emailKeys)
    } catch (error) {
      if (error instanceof SigninAccountLocked) return rateLimitedResponse(error.maxRequests, error.resetAt)
      throw error
    }

    // Find user
    const user = await db.user.findUnique({
      where: { email },
      include: {
        profile: true,
      },
    })

    // Always a comparison, so an unknown address takes as long as a known one.
    const isValidPassword = await bcrypt.compare(password, user?.password ?? DUMMY_HASH)
    // The app is for attendees (SCRUM-198): any other account gets one answer and stays counted, whatever was typed. After
    // the comparison, so it takes as long.
    if (!user?.password || !isValidPassword || user.role !== "attendee") {
      // A refusal to a phone that holds a valid proof is its owner mistyping, a lifted proof, or an account that is no
      // longer an attendee's: worth seeing at the account level, since it is counted in the phone's windows, not the account's.
      if (knownPhone) logger.warn("Sign-in refused from a known phone", { userId: user?.id ?? null })
      return unauthorizedResponse("Invalid email or password")
    }
    // Every try but an attendee's right password stays counted, in every window of the account (SCRUM-944 part 1, owner row A-18).
    // A known phone took a slot only in its own window, so that is the one it gives back.
    const network = clientNetworkFrom(request.headers)
    if (knownPhone) await Promise.all([releaseMobileAccountAttempt(email, network, knownPhone), releaseKnownPhoneDay(email, knownPhone)])
    else await Promise.all([settleSigninSuccess(emailKeys), releaseMobileAccountAttempt(email, network)])

    /*
     * Checked after the password, deliberately.
     *
     * Refusing a suspended account before verifying the credential would turn
     * this route into an oracle: anyone could learn which addresses are
     * suspended without knowing a password. Suspension is not secret from the
     * person suspended, but it is not public either.
     *
     * A deleted account cannot reach here — deletion nulls `password`, so the
     * `!user.password` branch above already returned. The reason is handled
     * anyway rather than assumed, because that is a property of a different
     * file.
     */
    const blocked = accountBlockReason(user)
    if (blocked && blocked !== "deleted") return accountRefusal(blocked, user)
    if (blocked) return unauthorizedResponse("Invalid email or password")

    // Generate tokens
    const accessToken = signAccessToken(user.id, user.email)
    const refreshToken = signRefreshToken(user.id, user.email)

    // Store refresh token
    await storeRefreshToken(user.id, refreshToken, deviceInfo)

    const normalizedLocation = storedCity(user.profile?.location)

    return successResponse({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        // The same shape /auth/session returns. The app stores this object and
        // reads `image` off it to decide whether a reveal would show anything;
        // without it, someone with a photo was told to add one until the next
        // session check happened to overwrite the stored copy.
        image: user.image,
        profile: user.profile
          ? { ...profileForSelfResponse(user.profile), location: normalizedLocation }
          : null,
      },
      accessToken,
      refreshToken,
      // Kept by the app and sent with its next sign-in to this account (`knownDevice` above). Null without a secret.
      knownDevice: deviceInfo?.installationId
        ? phoneKnownDeviceProof({
            email,
            installationId: deviceInfo.installationId,
            password: user.password,
            sessionsRevokedAt: user.mobile_sessions_revoked_at,
          })
        : null,
    })
  } catch (error) {
    logger.error("Signin error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to sign in")
  }
}
