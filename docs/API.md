# Blendn Mobile API Reference

Base URL: `/api/mobile` (or `/api/mobile/v1` with versioning)

All endpoints require `Authorization: Bearer <access_token>` unless noted.

## Response Format

```json
// Success
{ "success": true, "data": { ... } }

// Error
{ "success": false, "error": "Message", "errorCode": "ERROR_CODE" }

// Validation Error
{ "success": false, "error": "Validation failed", "errorCode": "VALIDATION_FAILED", "errors": [{ "field": "email", "message": "Required" }] }
```

Error codes: `MODERATION_UNAVAILABLE` (503, a busy event room while moderation is down; see *Moderation (pre-emit)*), `VALIDATION_FAILED`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `SERVER_ERROR`, `EVENT_FULL`, `EVENT_NOT_STARTED`, `EVENT_ENDED`, `OUT_OF_RANGE`, `ALREADY_CHECKED_IN`, `STORAGE_UNAVAILABLE`, `USER_MUTED`, `USER_BANNED`, `CHAT_LOCKED`, `NOT_CHECKED_IN`, `SPAM_BLOCKED`, `NOT_LIVE`, `EVENT_LIVE_HERE`, `PLUS_REQUIRED`, `NO_CHECK_IN_AREA`, `GPS_TOO_VAGUE` (those five: Go Live, below), `ACCOUNT_DELETED`, `SESSION_REVOKED_ELSEWHERE`, `PASSWORD_RESET`, and from the middleware `UPDATE_REQUIRED` (426) and `MAINTENANCE` (503); see *Why an account was refused or a session ended*. The body can also carry **`reasonCode`** (`ACCOUNT_SUSPENDED`, `ACCOUNT_STAFF`, `ACCOUNT_DELETED`, `SESSION_REVOKED_ELSEWHERE`, `PASSWORD_RESET`, `AGE_UNKNOWN`, `PROFILE_INCOMPLETE`, `EVENT_CANCELLED`, `SPAM_BURST`, `SPAM_LINKS`) beside an `errorCode` that keeps its old value

A refusal that names no specific code carries the one its status stands for:
401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 409 `CONFLICT`,
429 `RATE_LIMITED`, 5xx `SERVER_ERROR` (SCRUM-324). A bare 400 or 422 has no
default, because it covers too many different mistakes to name one.

**Bad input is a 4xx, never a 500** (SCRUM-430, SCRUM-433). Each was a 500
until 2026-09: Postgres refused the uuid cast, or `request.json()` threw, and
the route's catch-all called the caller's mistake an outage.

- A path id that is not a UUID answers `400` "Invalid … ID format". The
  handlers that already answered one `404` for malformed and unknown alike keep
  it: room leave, mute and report, the rating GET, and friend requests.
- A `before` or `cursor` that cannot be one answers `400` "Invalid cursor". An
  empty one is no cursor.
- A required body that is not JSON answers `400`: `VALIDATION_FAILED` from the
  route's schema, or its own missing-field `400`.
- An optional body (reveal, leaving a DM, Lobby requests, marking notifications
  read, mute) is the default when absent, and a `400` when present but not
  JSON. A truncated body never takes the default.
- A `limit`, `offset` or `page` that is not a whole number falls back to the
  route's default, and is held to its bounds.
- A NUL byte (`%00` in a URL, `\u0000` in a body) answers `400`: Postgres text
  cannot hold one, and nothing legitimate sends one (SCRUM-434).
- A URL field (`mediaUrl`, `photos`, `blur_photo`, an event's `cover_image_url` and
  `external_link`) must start with `https://`: `javascript:`, `data:` and plain
  `http:` answer `400` (SCRUM-956).

---

## Authentication

| Method | Endpoint | Description | Rate Limit |
|--------|----------|-------------|------------|
| POST | `/auth/signup` | Register with email/password | 3/hr |
| POST | `/auth/signin` | Login with email/password | 5/15min per IP; 10/15min per email, wrong passwords only, cleared by a password reset (SCRUM-944) |
| POST | `/auth/google` | Google OAuth login | 10/15min |
| POST | `/auth/apple` | Apple Sign In | 10/15min |
| POST | `/auth/refresh` | Refresh access token | 20/15min per account on one network address; 10,000/15min per network address. A 429 does not end the session: keep both tokens and try again after `retryAfter` |
| GET | `/auth/session` | Get current session info, with `signInMethod` | - |
| POST | `/auth/signout` | Revoke refresh token (none given: every phone session) | - |

Password reset is **not** under `/api/mobile`. See [Password reset](#password-reset) below.

### POST /auth/signup
```json
{ "email": "string", "password": "string", "name": "string", "age": 29 }
```
Returns **201**: `{ accessToken, refreshToken, user: { id, email, name, profile } }`

`name` and `age` are **required**, and `age` must be **18 or over**: Blend'n is
18+ (SCRUM-330). A missing age or one under 18 is **400** with
`errors: [{ field: "age", message: "…Blend'n is for people 18 and over." }]`,
and no account is written. Google and Apple create profiles without an age;
those accounts cannot finish onboarding until a date of birth of 18+ is on file
(see `PUT /profiles/:userId`). Accounts made before the ruling keep whatever age
they have; one known to be under 18 takes part nowhere (see *Taking part* under
`PUT /profiles/:userId`). Prefer
`dateOfBirth` on `PUT /profiles/:userId` over this `age` — see *The age is
derived, never remembered* below for why the number alone is not enough.

`profile` is returned so the client can decide where to route without a second
call — it carries `onboarded`, which is what that decision reads.

**The address is stored lowercase.** One inbox is one account whatever its
case: `Priya@Example.com` is saved as `priya@example.com`, and `user.email` in
the response is the lowercase form. A second signup in another case gets the
same **409** as any taken address. `signin`, Google, Apple, the dashboard and
password reset all lowercase what they are given too (SCRUM-328).

**One inbox, one account, and a suspended person cannot sign up again**
(SCRUM-1172). An address is compared as one inbox: lower case, without a
`+tag`, and for Gmail without dots (`googlemail.com` is `gmail.com`), by the
SQL function `identity_email`. One that any account already holds gets the
same **409** `CONFLICT` "Email already registered" as the exact address, and no
account is written, whoever holds it. Google and Apple, which prove the inbox,
answer a new account for an inbox a suspended account holds with the suspended
**403** below.

**Password rules.** At least **12 characters**, and rejected if it is an obvious
choice (`password1234` is twelve characters and fails) or built from the local
part of the address. This is `checkPassword` in `lib/password.ts`, the same
function `/api/auth/reset-password` runs — so a password accepted here can
always be reset to something similar. A shorter minimum here would mean users
setting passwords they could never restore.

### POST /auth/signin
```json
{ "email": "string", "password": "string", "deviceInfo": { "installationId": "uuid" }, "knownDevice": "string" }
```
Returns: `{ accessToken, refreshToken, knownDevice, user: { id, email, name, profile } }`

**Known device (owner ruling A-18 (1)).** `knownDevice` is a signed proof that this installation signed in to this
account; it is returned only when the sign-in sent `deviceInfo.installationId`, otherwise `null`. Keep it, and send it
with the next sign-in to the same address from the same installation: that sign-in is counted in the phone's own window
(10 in 15 minutes, and 50 a day) instead of the account's and the per-email windows, so strangers' wrong guesses cannot
lock its owner out while the phone's own still count, and each one is logged against the account. The per-IP limit still applies and the password is still checked. The proof dies
with a password change and with "sign out of every device"; one for another address or installation, or a forged one,
is ignored.

**Installation (A-18 (2)).** `deviceInfo.installationId` is a UUID the app makes once per install. The refresh session
keeps it through every rotation; send the same value as `installationId` on **every** `POST /auth/refresh`. A bound
session answers only that value, for a live token and for a replay inside the 20-minute grace alike; from another
installation it is treated as theft and every session ends; naming none, that one token is refused and nothing else
ends. A session that recorded no installation (an older app) keeps the old rule; only a sign-in (password, signup,
Google, Apple) binds one, never a refresh. Keep `installationId` in SecureStore beside the tokens, with the same options,
so a reinstall that keeps the tokens keeps the id too. The binding protects a token that leaks on its own (a
response log, a crash report), not a captured request body, which carries both, or a phone whose storage is read.

An account created through Google or Apple has no password and returns the same
generic `401` as a wrong password — deliberately, so the response is not an
account-existence oracle.

### A staff account

The app is for attendees. Organizers, venue owners, sponsors and admins sign in
at the dashboard; an operator app is planned for after the launch. `signin`,
`google`, `apple`, `refresh` and `session` return **403** for any account whose role is
not `attendee`, checked after the password so the route is not an oracle:

```json
{ "success": false, "error": "This app is for attendees. Organizers, venue owners and sponsors sign in at the dashboard." }
```

A staff session that existed before this rule ends at its next refresh — at
most one access-token lifetime (15 minutes) after deploy.

A removal that takes somebody's last organisation membership makes them an
`attendee` again (an admin stays an admin), and these routes then answer them as
one. A membership of any other organisation, a suspended one too, keeps the role
and the 403.

### A suspended account

Every route that issues a token — `signin`, `google`, `apple`, `refresh` and
`session` — returns **403** with a message naming the suspension, its category
and the address to appeal to. The client should show it rather than treating 403
as a generic failure: a silent refusal to sign in is indistinguishable from a bug.

```json
{ "success": false, "error": "This account has been suspended. Reason: harassment. To appeal, write to grievance@blendn.app.", "errorCode": "FORBIDDEN", "reasonCode": "ACCOUNT_SUSPENDED" }
```

The category is one of a fixed list (`SUSPENSION_CATEGORIES`, `lib/suspension.ts`):
the reason of the report the account was suspended from, else "breaking our
community guidelines". It is only sent to the account's owner — after the
password, a verified Google or Apple token, that account's refresh token, or an
authenticated request. `accountRefusal("suspended")` with no owner sends the
generic sentence: "This account has been suspended. Contact support@blendn.app
if you think that's a mistake."

On `signin` it is checked **after** the password, so the response cannot be used
to discover which addresses are suspended. `google` and `apple` also answer it
when they would create an account for the same inbox as a suspended one (see
`POST /auth/signup`).

On `refresh` it is answered even for the token the suspension **revoked** — which
is every live token, since suspending revokes them all. A token we signed, not
expired, whose stored row was revoked at or after the account's `suspended_at`
gets the 403 above; nothing is issued. Every other refused token gets `401` and
learns nothing about the account: one revoked earlier (sign-out, a killed token
family), a staff or deleted account's revoked token, a forged or expired one.
Before this (SCRUM-290) the revocation was checked first, so a suspended phone got
`401` and could only say "You were signed out".

Suspending also revokes the account's
refresh tokens, so an existing session stops working within one 15-minute access
token — `getAuthenticatedUser` verifies the JWT without a database read, and
adding one there would cost a query on every mobile request to shorten that
window.

A deleted account is told nothing at a **password** sign-in: the generic 401
it always was, so deletion is never confirmed to a caller who only has an
address. Google, Apple, `session` and a signed refresh token say
`ACCOUNT_DELETED` (below).

### Why an account was refused or a session ended (Flow 15)

**Backward compatibility is the rule.** Builds in the field match on a response's
`errorCode` and its sentence (`FORBIDDEN` plus the sentence is what they show for
a suspended or staff account; `AGE_RESTRICTED` and `FORBIDDEN` drive the check-in
and Go Live sheets). So an `errorCode` that already existed **never changes**, and
the reason goes in a separate body field, **`reasonCode`**. A client that knows it
reads `reasonCode ?? errorCode`. The sentences are unchanged too. Only where a
response had nothing but the default 401 code (which no installed build reads) is
the new code in `errorCode` as well, and `reasonCode` repeats it.

| Where | Status | `errorCode` | `reasonCode` | Sentence (unchanged) |
|---|---|---|---|---|
| `signin`, `google`, `apple`, `refresh`, `session` | 403 | `FORBIDDEN` | `ACCOUNT_SUSPENDED` | "This account has been suspended. Reason: <category>. To appeal, write to grievance@blendn.app." (starts as before) |
| the same five | 403 | `FORBIDDEN` | `ACCOUNT_STAFF` | "This app is for attendees. Organizers, venue owners and sponsors sign in at the dashboard." |
| the same five, an account stamped as known to be under 18 | 403 | `FORBIDDEN` | `AGE_RESTRICTED` | "Blend’n is for people 18 and over. If your date of birth is wrong, write to grievance@blendn.app." |
| `google`, `apple` | 401 | `ACCOUNT_DELETED` | `ACCOUNT_DELETED` | "Account not found" |
| `session` | 404 | `NOT_FOUND` | `ACCOUNT_DELETED` | "User not found" |
| `refresh`, a signed unexpired token of a deleted account | 401 | `ACCOUNT_DELETED` | `ACCOUNT_DELETED` | "Invalid or expired refresh token" |
| `refresh`, a session a password reset or change ended | 401 | `PASSWORD_RESET` | `PASSWORD_RESET` | "Invalid or expired refresh token" |
| `refresh`, a session `signout` with no token ended (every phone) | 401 | `SESSION_REVOKED_ELSEWHERE` | `SESSION_REVOKED_ELSEWHERE` | "Invalid or expired refresh token" |

**One `errorCode` did change.** The deleted-account 401s (`google` / `apple`
"Account not found", `refresh` for a deleted account) used to carry the default
`UNAUTHORIZED` and now carry `ACCOUNT_DELETED`, and `session`'s 404 keeps
`NOT_FOUND`. No installed build reads `UNAUTHORIZED` on these (checked against the
app in the field: it matches `FORBIDDEN`, `AGE_RESTRICTED`, `NOT_FOUND` elsewhere,
`RATE_LIMITED` and a few room codes), so nothing it does depends on the old value.

`signin` with a password never says `ACCOUNT_DELETED`: it is the generic 401
`UNAUTHORIZED` "Invalid email or password", so it still confirms nothing. A
forged or expired refresh token learns no reason: `UNAUTHORIZED`, no `reasonCode`. Signing
out **one** device, a rotation and an old token with no recorded reason are also
plain `UNAUTHORIZED`.

The reason is stored on the revoked `mobile_refresh_tokens` row
(`revoked_reason`: `password_reset` | `signout_all`), written by
`endPhoneSessions` (`lib/session-end.ts`) for a password reset or change and for
Settings' sign-out of every phone. `POST /auth/signout` with **no**
`refreshToken` takes that same path, which means it now also refuses the
account's earlier access tokens and closes its live sockets, as the other
"all phones" callers always did. A token revoked that way and presented again
after the reuse grace is **not** read as theft (it used to revoke every session
opened since).

The row is kept until the token's own `expires_at` (the hourly sweep of revoked
rows leaves any row that carries a reason), so a phone that comes back a day
later is still told why. `revoked_reason` is limited by a CHECK to those two
values. A refresh and a sign-out-everywhere are serialised on the account's row
(`FOR SHARE` against `FOR NO KEY UPDATE`): a refresh in flight can never leave a
live session behind a sign-out, and sign-out reads its stamp only once it holds
the lock, so no access token issued before the commit outlives it.

A token that was already rotated out (revoked, no reason, still inside the reuse
grace) is ended too: `endPhoneSessions` also stamps the reason on revoked,
unexpired rows, and the refresh refuses, under the lock, any token whose row was
created at or before the account's `mobile_sessions_revoked_at`. A replay after a
sign-out-everywhere or a password reset is therefore a 401 with the reason and
mints no session; a token issued after the sign-out refreshes normally.

An account suspended, deleted, stamped under 18 or signed out in the last twenty minutes is turned
away at `GET /auth/session` earlier still, as a bare 401 "Invalid or expired
token" (`lib/account-blocklist.ts`); the refresh that follows says why.

**`GET /auth/session` also returns `signInMethod`**: `"password" | "google" |
"apple"`. The tokens do not carry how this phone signed in, so it answers for the
account: `password` when it has one, else the provider linked most recently.
And `appleLinked` (boolean, additive): Sign in with Apple is linked, whatever
`signInMethod` says. An account made with Apple that later set a password reads
`signInMethod: "password"` and `appleLinked: true`; the app fetches an Apple
`authorizationCode` before `DELETE /account` whenever `appleLinked` is true.

**Socket handshake.** `io` refuses a mobile token whose account is not live with
`Error("Authentication required")` and `error.data.code` of `ACCOUNT_SUSPENDED`,
`ACCOUNT_STAFF`, `ACCOUNT_DELETED` or `AGE_RESTRICTED` (stamped as known to be under 18).
A phone signed out everywhere is refused with the same message and no code. A socket
already open when its account is deleted, suspended or stamped is closed by the
server: at once when a route in the server made the change, and at the server's next
read of its blocked-accounts set when another process did
(`scripts/under-18-accounts.ts`). The server re-reads that set every 30 seconds
whether or not a request arrives.

**Update required.** The app sends `X-App-Version` (native only). When
`MOBILE_MIN_APP_VERSION` is set and the header is a plain dotted version
(`1.4.0`, up to four numbers) below it, any `/api/mobile` request is refused
before its route runs:

```json
HTTP 426
{ "success": false, "error": "This version of Blendn is no longer supported. Update the app to continue.", "errorCode": "UPDATE_REQUIRED" }
```

A missing header (every installed build, and the web), `unknown` or an
unparsable one is **never** refused; neither is a preflight. Unset: no minimum.
A `MOBILE_MIN_APP_VERSION` that is not a version enforces nothing and logs a warning once.

**Update required, by build number** (SCRUM-851). Every TestFlight build says
`1.0.0`, so a single broken build cannot be retired by version. The app also
sends `X-App-Build` (the store build number, a plain integer) and
`X-App-Platform` (`ios` or `android`; absent, the platform is read from the
user agent). When `MOBILE_MIN_APP_BUILD_IOS` / `MOBILE_MIN_APP_BUILD_ANDROID`
is set and the build is below the platform's minimum, the request is refused
with the same 426 `UPDATE_REQUIRED`. A missing or non-integer header, an
unknown platform, or an unset or invalid minimum is **never** refused.

**Maintenance.** With `MAINTENANCE_MODE=1` (or `true`) every `/api/mobile`
request is refused before its route runs, whatever the version:

```json
HTTP 503   Retry-After: 300
{ "success": false, "error": "Blendn is down for maintenance. Try again shortly.", "errorCode": "MAINTENANCE", "retryAfter": 300 }
```

`MAINTENANCE_RETRY_AFTER_SECONDS` sets the wait (default 300, at most 3600; a
non-number or non-positive value is the default). Unset: off. `/api/health`
(Railway's healthcheck), the dashboard and the socket handshake are never
affected; they do not pass through the mobile gate. Both gates are in
`middleware.ts` through `lib/mobile-gate.ts`, and `X-App-Version` and `X-Channel-Set` are in
`Access-Control-Allow-Headers`.

**At the door.** Two refusals a person can fix now say so in `reasonCode`, with
`errorCode` and the sentence exactly as before: `reasonCode: "PROFILE_INCOMPLETE"`
beside `errorCode: "FORBIDDEN"` (onboarding unfinished and no adult age on file),
and `reasonCode: "AGE_UNKNOWN"` beside `errorCode: "AGE_RESTRICTED"` (an age that is
**not on file**; `GET /events/:eventId` never refused an unknown age, and still does
not). On check-in, Go Live, RSVP, favourite/interest and the Lobby. A known age
below the line has no `reasonCode`. **`reasonCode` is on the event doors only**: the
messaging and friend routes (conversations, message requests, friend requests and
invites) answer the same unfinished-profile 403 with `FORBIDDEN` and no
`reasonCode`, and the regulars opt-in answers `AGE_RESTRICTED` with none; nothing
has been rolled out to them. An account **known to be under 18** (SCRUM-1169) is
the exception on every route that takes part, the messaging ones included:
`errorCode` and `reasonCode` both `AGE_RESTRICTED`, sentence “Blend’n is for people 18 and over. If your date of birth is wrong, write to grievance@blendn.app.”.


### Password reset

Mobile clients call the shared web endpoints; there is no `/api/mobile` twin.

| Method | Endpoint | Description | Rate Limit |
|--------|----------|-------------|------------|
| POST | `/api/auth/forgot-password` | Request a reset link | 5/15min per IP, 3/hr per address |
| POST | `/api/auth/reset-password` | Set a new password with the token. Answers `{ ok, audience, app }`: `audience` is `attendee` or `dashboard`; `app` is `{ deepLink, appStoreUrl, playStoreUrl }` for an attendee (the store URLs are null until `APP_STORE_LISTED` / `PLAY_LISTED` is `true`), null otherwise | 10/15min |
| GET | `/api/auth/reset-password?token=` | Does the link still work? `{ valid }`, plus `audience` (`attendee` or `dashboard`) on a live link only; consumes nothing; one answer for used, expired, tampered or erased (SCRUM-461) | 30/15min |

**The reset page's "done" depends on whose account it was (SV15).** An attendee's
account lives on the phone and the dashboard refuses it, so `/reset-password`
shows "Open Blend'n" (`blendn://`, with the App Store and Google Play listings
as the fallback once those are public) and does **not** send them to `/login`.
Every dashboard role (`app_admin`, `organizer`, `venue_owner`, `sponsor`) keeps
the sign-in link and the redirect.

`forgot-password` always responds `{ ok: true }` with the same message whether or
not the address exists. The emailed link opens the **web** reset page in the
browser; there is no deep link into the app. Completing a reset revokes every
`mobile_refresh_tokens` row for that user, so all devices are signed out.

---

## Identity

Two names for one person, and which you get depends on where you are.

**`interestedPreview` was removed.** It returned `user.image` — real
photographs — for everyone who had favourited an event, to any authenticated
caller, with no identity gate. Unlike the roster, favouriting has no check-in,
no pseudonym and no reveal: it is a private act, and nobody who used it consented
to being shown. It was also harvestable by topic — favourite an event, ask for
the preview, collect faces of everyone else interested in that category.
`favoriteCount` is the social proof, and it was always on the payload.
`interestedPreviewLimit` is still accepted and ignored so builds in the field do
not 400 on the events list.

| Surface | You see |
|---|---|
| Event chat, participants, attendee list, sockets | **Pseudonym** — "Cosmic Panda" (the attendee list and `/participants` name, with a photo, only a person you may recognise in that room: they revealed in it, or a friend who allows it) |
| Direct messages, message requests | Real name and photo — the **sender's**, to the person asked; the person asked stays an id to the sender until they accept (SCRUM-182) |

The pseudonym is one per person per event, stable for the whole event and across
check-out and check-in, and **different at every event** — there is no
cross-event identity. It lives on `chat_group_members.anonymous_name` and
survives the room closing, because historical messages resolve their author
through it.

Crossing from one column to the other is the message request, and it is the only
crossing: `GET /events/:eventId/checkins` returns pseudonyms, never real names or
photos — except for someone who turned on "Show who I am" in that room
(`event_match_preferences.revealed`), who is listed by name with `image`, the
same rule the Grid card already applied. Beside a pseudonym `age` and
`location` are null and the row carries `ageBand` and `tenure` instead (D-030,
see *Matches*). Blocks are honoured in both directions everywhere, and are reported as
"not found" rather than "blocked" — confirming an account exists tells a blocked
person they were blocked.

**A `location` or event `city` can be null, and is never coordinates.** No read
looks a city up (SCRUM-1229): sign-in, session, a profile, a friend, the roster,
event detail, the feed and favourites return the stored value wherever they show a
city at all (D-030 decides that: beside a pseudonym there is none), never coordinates,
and so does the `PUT /profiles/:userId` response. A profile location still stored as
coordinates (from old builds) reads as `null` until the person sets a city.
`PUT /profiles/:userId` with `location` as `lat,lon` stores the city at those
coordinates (one lookup); if that lookup fails it keeps the stored location and
saves the rest. An event with no city reads `city: null`
rather than looking up its pin; a city is set when the event is created or its
pin moves.

**The roster is everyone here now** — checked in and seen within the last 30
minutes, as `hereCount` counts them (SCRUM-1573): a guest whose phone has been
silent longer is "here earlier", on the deck and `/events/:id/people` with
`insideNow: false`, and back on the roster with their next ping. It used to be filtered on `onboarded`, a
non-null name and a non-empty `photos` array — three fields the endpoint does not
serve. Someone who had passed the GPS gate and was standing in the room was
absent from the list and from the count, for a reason nothing in the response
could explain.

It still will not equal `/matches`, and should not: matches select on
`check_in_time: { not: null }`, the roster on here now. Someone who checked out,
or went silent, stays matchable and stops being listed as present — "was here"
versus "is here".

### Room handles

A room never sends another person's real user id (SCRUM-371). Wherever a room
surface names somebody by id — the roster's `attendees[].userId`, the match
deck's `matches[].userId`, `participants[].userId`, every message's `user.id`
(and the group history's `user_id`, `deleted_by` and quoted
`parent_message.user.id`), the chat list's `lastMessage.user.id`, the
`group_message` push's `senderId`, and every `chat:*`, `event:*` and `room:*`
socket event — it sends that person's **room handle** instead: `rh_` followed by
an opaque, url-safe string. Field names and shapes did not change.

- **Your own id is always your real id.** Align your own bubbles, find your own
  check-in, drop your own typing and leave yourself off the roster exactly as
  before, by comparing with your id.
- **One handle per person per event.** Stable for the whole event and the same
  on every surface and socket event, so a card, a message and a match can be
  matched up. The same person at another event has an unrelated handle — there
  is no cross-event identity, for ids as for pseudonyms.
- **Every endpoint that takes a user id accepts a handle**: `GET /users/:userId`,
  `POST|DELETE /users/:userId/block`, `POST /users/:userId/report`,
  `GET /profiles/:userId`, `GET /profiles/:userId/interests`,
  `POST /message-requests` (`recipientId`), `POST /conversations`
  (`otherUserId`), `POST /friends/requests` (`userId`), `GET|DELETE
  /friends/:userId` and `POST /friends/:userId/conversation`. Raw ids still work
  on these.
- **Staff are out of matching (SCRUM-891).** Somebody checked in as staff has no deck (`GET /events/:id/matches`), no
  `GET /events/:id/people` (`not_attended`), an empty `GET /events/:id/checkins`, and `POST /events/:id/matches/likes` and `/waves`
  answer 403 (or a crew refusal with `asCrewId`). Their latest check-in decides. Nobody can wave at them.
- **Likes and waves take only this event's handles.** `POST /events/:id/matches/likes`
  (`userId`) and `POST /events/:id/waves` (`toUserId`) name somebody only by the
  handle that event's roster or deck gave you — or you by your own id, which is
  refused as "not yourself". A raw id, another event's handle and a forged
  handle are all answered exactly as an unknown person (likes `404 User not
  found`, waves `403 RECIPIENT_NOT_HERE`): these two answer from who is in the
  room right now, so a raw id asked "is this account here", and the per-pair
  wave window turned one raw-id wave into a way to find which handle it was.
  A pair that left each other (an unmatch) is answered as a stranger by both:
  stored, `200`, never a match (SCRUM-1476; see Waves below).
- **A handle belongs to one room, of one kind.** An event's room scopes its
  handles by the event, exactly as before. A room of another kind scopes them
  by its own id and kind, so its handles are refused in every other room (an
  event's likes and waves included) and are not accepted by the profile,
  friend, block, report or message-request routes above: there they read as an
  unknown id, until those rooms say who may recognise whom.
- **A handle is not a lookup key for what the room hides.** The friends routes
  and `POST /conversations` resolve a handle only for someone you may already
  see (`identityVisible`); otherwise they answer exactly as for a stranger. A
  forged or tampered handle is answered exactly as an unknown user id.
- **A handle is answered in its own room's terms.** Whether you may see who a
  handle is follows what that event's roster shows: they chose "show who I am"
  in *that* event (and you checked in there), or they are a friend who turned
  on `friends_see_me_in_rooms`. A reveal at another event, a mutual like or an
  open conversation does not name them through this room's handle — a raw id
  still answers as before. For somebody the room keeps anonymous,
  `GET /users/:userId` returns only `{ id, name, pseudonym, age: null, location:
  null, ageBand, tenure, isOwnProfile, identityVisible: false }` with `name` their
  pseudonym in that room and `ageBand`/`tenure` the roster's (see *Matches*:
  D-030); `GET /profiles/:userId` returns only `{ id, name, pseudonym, profile: {
  id, age: null, onboarded, location: null, ageBand, tenure } }`; and `GET /profiles/:userId/interests` returns an
  empty list. `pseudonym` (SCRUM-1046, 2026-11-20) is that same name as a
  contract: present exactly when `name` IS a room pseudonym, so it is never a
  real name, never on a raw id's answer or a named card, and absent (with
  `name: "Attendee"`) for somebody holding no pseudonym in that room. The same rule decides the 409-or-201 answer of
  `POST /message-requests` and whether `POST /friends/requests` is refused.
  Otherwise `GET /users/:userId` also sends `work_field`, and, when
  `identityVisible` is false, `blurPhoto` (the stored derivative) in place of
  `image` and `photos` (SCRUM-458), with `age`, `location`, `ageBand` and
  `tenure` all null and no `memberSince` or `stats`; `GET /profiles/:userId`
  then sends `profile.age`/`location`/`ageBand`/`tenure` null and no
  `createdAt` (D-030). A raw id has no room to count a band over.
- **A raw id of a friend is named** (SCRUM-863): with a friendship row, no block
  either way and no open pseudonymous conversation between you, `GET /users/:userId`
  and `GET /profiles/:userId` answer as for somebody you may see
  (`identityVisible: true`) — the same fields `GET /friends/:userId` sends (which carries `sharedInterests` too, SCRUM-896), so a
  friend opened from a DM header is the page Me → Friends opens. Room handles
  are unchanged: a friend stays a pseudonym there unless they turned
  `friends_see_me_in_rooms` on.
- **A crew's, Mix's or Lobby post's handle is a room card** (SCRUM-864), for a
  caller that room admits now and a person it admits now; otherwise 404 as before.
  `GET /users/:userId` returns `{ id, name, age: null, location: null, ageBand:
  null, tenure, isOwnProfile: false, identityVisible: false }` and `GET
  /profiles/:userId` the `{ id, name, profile: { id, age: null, onboarded,
  location: null, ageBand: null, tenure } }` subset (no event, so no band), with `name` the room's own
  name for them: a crew's first name only, a Mix's or a Lobby post's pseudonym.
  `pseudonym` repeats the name for a Mix's or a Lobby post's card, never for a
  crew's (a first name). No photos, bio or interests. A block either way is a 404.
- `GET /users/:userId` also sends `sharedInterests: string[]` (the names you both
  picked) for somebody you may see (SCRUM-858), `interests: []` (the key stays)
  when you may not (SCRUM-827), and `stats.savedCount` on your own profile: how
  many events your default (upcoming) saved list holds (SCRUM-825).
- `GET /users/:userId/shared-events` (SCRUM-1042) is "You've both been to": ended
  events (not venue days) you were both checked in to, newest first,
  `{ events: [{ id, title, startTime, timezone, venueName, coverImageUrl }],
  pagination: { limit, hasMore, nextCursor, totalCount } }`, `?limit=` (default
  20, at most 100) and `?cursor=`. Only events where they were **not a
  pseudonym to you**: they revealed there, or they let friends recognise
  them in rooms and you are friends (a Swap names in a DM opens nothing
  outside that chat). Never an event your organisation ran or
  whose venue it owns. The ref is gated as `GET /users/:userId` gates the name:
  one that does not name them to you (or only by their pending request) answers
  an empty list, so a list never names a pseudonym. A block either way is a 404.
- **Echoes stay handles.** `GET /users/:userId`, `GET /profiles/:userId` (`id`
  and `profile.id`) and `POST /message-requests` (`recipientId`, `recipient.id`)
  return the ref you sent — a handle in, the same handle out — except for your
  own profile, which answers with your id.
- Handles are keyed to the server secret: rotating `NEXTAUTH_SECRET` retires
  every handle a client holds. Re-fetch the room rather than caching them.

---

### GET /me/preview

"See as others do" on Me (SCRUM-1076, 2026-11-20): your own card as somebody in
an event's room reads it from `GET /users/:handle`, in both states, built by the
same code (`lib/public-profile.ts`) so the preview cannot show a field the room
withholds. No id in the path: it is only ever yours.

```json
{ "pseudonym": "Velvet Otter",
  "anonymous": { "id": "<you>", "name": "Velvet Otter", "pseudonym": "Velvet Otter", "age": null, "location": null, "ageBand": "25-34", "tenure": "regular", "isOwnProfile": false, "identityVisible": false },
  "named": { "id": "<you>", "name": "Priya", "work_field": null, "image": "…", "photos": ["…"], "bio": "…", "occupation": null, "education": null,
             "languages": [], "homeState": null, "sign": null, "age": 27, "location": "Toronto", "interests": [], "memberSince": "…",
             "stats": { "eventsAttended": 3, "eventsFavorited": 1, "eventsOrganized": 0 }, "isOwnProfile": false, "identityVisible": true, "badges": [] } }
```

- `anonymous` — before you reveal: your pseudonym, and the `ageBand` and
  `tenure` that room shows beside it (D-030; the band from the room `pseudonym`
  comes from), with `age` and `location` null. Nothing else.
- `named` — to somebody who may see who you are in a room: first name, photos and
  the rest; `badges` only while "Show my badges" is on.
- `pseudonym` is the one you carry in the event room you joined last; `null`
  before your first room, and `anonymous.name` is then `"Attendee"` (no
  `pseudonym` key), as the room's own fallback reads.
- Nothing that depends on a viewer (`tonight`, `wave`, `connection`, `friend`,
  `sharedInterests`), and nothing that is the owner's alone (`email`,
  `stats.savedCount`).

---

### GET /me/attendance

The events behind the number. A profile has always reported
`stats.eventsAttended` with no way to see which events they were.

```
GET /api/mobile/me/attendance?page=1&limit=20
```

```json
{ "success": true, "data": {
  "events": [
    { "id": "…", "kind": "event", "slug": "…", "title": "Design Week",
      "cover_image_url": null, "start_time": "…", "end_time": "…",
      "timezone": "Asia/Kolkata",
      "venue_name": "The Humming Tree", "city": "Bengaluru",
      "attendedAt": "2026-08-14T18:04:00.000Z",
      "stay_minutes": null, "venue_id": null, "venue_type": null,
      "ratedAt": "2026-08-15T09:30:00.000Z" },
    { "id": "…", "kind": "venue_day", "slug": "…", "title": "Venue day · …",
      "cover_image_url": null, "start_time": "…", "end_time": "…",
      "timezone": "Asia/Kolkata",
      "venue_name": "Third Wave Coffee", "city": "Bengaluru",
      "attendedAt": "2026-09-28T16:20:00.000Z",
      "stay_minutes": 95, "venue_id": "…", "venue_type": "cafe", "ratedAt": null }
  ],
  "pagination": { "page": 1, "limit": 20, "totalCount": 7, "totalPages": 1, "hasMore": false, "nextCursor": null }
} }
```

Every row carries `timezone`, the event's own IANA zone (`events.timezone`, as
`GET /events/:eventId` sends it): format `start_time` and `end_time` in it, not
in the phone's zone. The same field is on the other event items that show a
time: `nextEvent` on `GET /venues`, and `tonight` and each `upcoming` item on
`GET /venues/:venueId` and `GET /venues/:venueId/upcoming`. Additive; an older
server omits it, so fall back to the venue's or the phone's zone when absent.

Each row also carries `categories`, `[{ id, name, slug, icon }]` as the
favourites list sends them (additive; `[]` for a `venue_day`), for the Past
row's category plate.

Three things are worth knowing before building against it.

**`/me`, and there is no `/users/:id/attendance`.** Attendance history is where
somebody was, on which nights, at which venues — the correlation the whole
pseudonym design exists to prevent being assembled. Scoping it to the caller by
construction means there is no id in the path to get wrong and no later change
that widens it by accident.

**One entry per event, however many days of it you attended.** `event_check_ins`
holds a row per person per occurrence, so a three-day conference is three rows
and one event. `attendedAt` is the **first** check-in for that event — when you
arrived, not when you last turned up.

**`totalCount` plus `lockedCount` is the same figure as `stats.eventsAttended`**
on the profile, by construction: the list and the count share one predicate, so
they cannot disagree. Working an event as staff is not attending it, and
appears in neither.

**Your latest 3 ended nights are free; the older ended ones are Blendn+** where
it is gated (the city of your latest night). This list is what "night history"
means for Blendn+; a room's own messages follow the room's rules, not Plus.
"Ended" is `end_time < now`, the app's own "past". Without Plus there, `events`
is every night still running (tonight, never locked, never one of the 3) and
your latest 3 ended nights, newest first; the pages stop there (`totalCount` is
that number), and `lockedCount` is how many ended nights are older — show
"‹n› more nights with Blendn+". `lockedCount` is 0 whenever nothing is hidden,
including while 3 or fewer of your nights have ended. `totalCount +
lockedCount` stays `stats.eventsAttended`. (Before S-1, 2026-10-24, the 3 free
slots were the latest by check-in, so on a night out they were the nights still
running and the app, which lists only ended ones, showed none.)

An event the platform has since deleted is in neither the list nor the count,
so every page is full and `totalCount` is the number of events listed
(SCRUM-432).

**Places you went live at are in it too** (D-6), with `kind: "venue_day"`:
show them labelled as a place, by `venue_name`. A venue day's `title` is
bookkeeping ("Venue day · … · date") and is not for display.

**A visit says how long and where** (additive). Every row carries `stay_minutes`
and `venue_id`; both are `null` on an `event`. On a `venue_day`: `venue_id` is
the place's id (for its page), and `stay_minutes` is the length of your presence
there, in whole minutes — your presence sessions that day summed (going live
again the same day adds a stretch, never overwrites one), a session still open
counted to its last heartbeat. `null` when there is no session to measure, which
is unknown, not zero. Yours alone, like the rest of the route; one grouped read
serves the page, whatever its size.

**`venue_type`** is a visit's kind of place (`cafe`, `pub_bar`, … or null when the
venue has none; null on an `event`). **`ratedAt`** is when *you* last rated that
night, as `GET /events/:eventId/rating`'s `ratedAt`, so the list can say "Rate"
or "Rated": null if you have not, and always null for a place. One grouped read
for the page, never one per row.

### GET /me/rsvps

The events you said you are going to — what the app's **Going** tab lists above
your saved events. Until this route, RSVPs were only readable one event at a
time, so the tab showed hearts and never the events you had said yes to.

```
GET /api/mobile/me/rsvps?page=1&limit=20
```

```json
{ "success": true, "data": {
  "events": [
    { "id": "…", "slug": "…", "title": "Rooftop Sessions",
      "coverImageUrl": null, "coverImage": null,
      "startTime": "…", "endTime": "…", "timezone": "Asia/Kolkata",
      "status": "published", "visibility": "public",
      "venueName": "…", "address": "…", "city": "Bengaluru",
      "latitude": 12.97, "longitude": 77.59,
      "rsvpStatus": "waitlisted", "rsvpAt": "2026-09-20T10:12:00.000Z",
      "changedAt": null, "changedFields": [],
      "lobby": { "newCount": 3 } }
  ],
  "pagination": { "page": 1, "limit": 20, "totalCount": 3, "totalPages": 1, "hasMore": false, "nextCursor": null }
} }
```

- **`/me` only**, like attendance: where somebody is going is the same
  correlation, in the future tense.
- **`lobby`** (additive, SCRUM-1095): `{ newCount }` while the event's Lobby is
  open (before the doors), `null` from the doors on. `newCount` is the live posts
  by others your Lobby would show (the people the list leaves out, left out
  here too: *Who a room's lists leave out*; no spare tickets where the Lobby hides them) created after your
  seen marker (`POST /events/:eventId/board/seen`), or all of them if you never
  sent one. Your own posts never count. `0` is sent, not omitted: the app draws
  "Lobby · N new" only for `newCount > 0`. One grouped query for the page.
- **`categories`** (additive, 2026-10-24): each event's categories as
  `GET /users/:userId/favorites` sends them, `[{ id, name, slug, icon }]`, read
  in the same query. The app draws the row's category plate from `slug`.
  `GET /me/attendance` rows carry the same (`[]` for a `venue_day`).
- **`going` and `waitlisted`**, with `rsvpStatus` saying which, so a waitlisted
  place is never shown as a confirmed one. Not `maybe` or `not_going`.
- **`visibility`** is `public`, `unlisted` or `private`, so a card can say an
  event is unlisted (Flow 16). `GET /users/:userId/favorites` and `GET /events`
  carry it too; `GET /events` only lists public events.
- **`changedAt` and `changedFields`** are `GET /events/:eventId`'s, from the same
  helper (`changeForResponse`): when the time, venue or status last moved, and
  which (`time`, `venue`, `cancelled`, in that order). `null` and `[]` for an
  event that has not changed, and again when every change was put back. No
  `changedFrom` on a row; open the event for what it was. `GET
  /users/:userId/favorites` carries the same two on each event. Read from the
  rows already selected, so no query is added per row.
- **Upcoming only, soonest first.** An event is listed until its `endTime`.
  Cancelled events stay, with `status: "cancelled"`; drafts and deleted events
  do not appear.

## The rebuilt screens' server gaps (Flows 3, 6, 9)

**Everything here is added, nothing renamed.** An `errorCode` that existed keeps
its value and its sentence; the reason goes in `reasonCode` beside it
(`reasonCode ?? errorCode`). Every new response field is optional for a client
that does not know it.

### The event: what changed, the days, and why a link is refused (Flow 3)

`GET /events/:eventId` adds:

| Field | Shape | Meaning |
|---|---|---|
| `changedAt` | ISO string \| `null` | When the time, the venue or the status last moved under people who had heard of the event. `null` for an event that has not changed (almost all), and again when every change was put back |
| `changedFields` | `("time" \| "venue" \| "cancelled")[]` | What moved, in that order. `[]` when nothing did. Derived on read, so a time moved and put back is no change |
| `changedFrom` | `{ startTime?, endTime?, venueName?, address? } \| null` | What those were **before the first change still standing**, for the struck-through old time. Only fields that still differ appear; a cancel names none. The live values stay in `startTime`, `endTime`, `venueName` |
| `days` | `{ date, startTime, endTime, cancelled, cancelledAt }[]` | The days of the run, in order, at most 31 (`date` is the local `YYYY-MM-DD`). One entry for a one-day event. A day called off is `cancelled: true`: draw it struck through |
| `dayCount` | number | How many days the whole run has; `days.length < dayCount` means more exist than were sent |
| `daysFrom` | number | Which day of the run `days[0]` is, 1-based (1 unless the run is longer than the window) |
| `dayNumber` | number \| `null` | The 1-based position of `session`'s day: "Day 2 of 3". `null` when every day is cancelled |

`session`, `startTime`, `endTime` and the rest are exactly what they were.

A change is recorded (`events.changed_at`, `events.changed_from`) by the three
doors that can move one: the dashboard `PATCH /api/events/:id` (time and venue
live only there), the mobile `PATCH /events/:eventId` (title, description,
status: so only a cancel) and the admin status dropdown. Only a **published**
event records one, into published or cancelled; a draft has nobody going. The
first value of a field wins, so a time moved twice is struck from what people
were first told. No door writes a cancelled *day* (`event_occurrences.cancelled_at`
has no writer yet): `days[].cancelled` reads it when something does.

**The people who are going are told with `event_changed`** (a new
`notification_kind`), `data: { type: "event_changed", eventId, changed }` where
`changed` is the same words comma-joined (`"time,venue"`, `"cancelled"`), and
`reason` is the one that matters most (`cancelled`, `time`, `venue`), the same
`data.reason` an `event_update` carries (see Flow 9). Since SCRUM-1091 a change made
from the dashboard also spells out the one that matters most, so the row can say
"New time: 9:30 PM, was 8:00 PM": `field: "time"` with `from` and `to` the start
time before and after (ISO instants) and `timeZone` the event's IANA zone (write
them in it, with no zone label); else `field: "venue"` with `to` the new venue name
and `from` the old one (absent when there was none). Absent when neither moved (an
end time or an address alone). Going
means `rsvp_status = going`. Maybe, waitlisted and saved keep `event_update`, as
before. A build that does not know the kind is sent `event_update` in its push
(see the channel set below), and reads the bell row as `event_update` too: the
stored row is `event_changed` for everyone going, and `GET /notifications` serves
it in the old kind and shape (`kind` and `data.type` `event_update`, the rest of
`data` unchanged) unless the request declares `X-Channel-Set: 2` or later (see
**Reading the bell as an older build** below).

**Why an event link is refused**, `reasonCode` beside the unchanged
`errorCode` and sentence:

| When | Status | `errorCode` | `reasonCode` |
|---|---|---|---|
| Event is age-restricted and the viewer's known age is below it | 403 | `AGE_RESTRICTED` | `AGE_RESTRICTED` |
| Taking part (RSVP, save, Lobby, check-in) in one with no age on file | 403 | `AGE_RESTRICTED` | `AGE_UNKNOWN` |
| Taking part with an unfinished profile | 403 | `FORBIDDEN` | `PROFILE_INCOMPLETE` |
| Taking part as an account known to be under 18 (a derived age under 18, or `profiles.under_18_since` set; SCRUM-1169), onboarded or not | 403 | `AGE_RESTRICTED` | `AGE_RESTRICTED` |
| A new `going` or `maybe` RSVP on a cancelled event (`POST /events/:id/rsvp`; SCRUM-892) | 409 | `CONFLICT` | `EVENT_CANCELLED` |
| The event was live and its organisation was suspended, and you are going (or maybe, or waitlisted) or are of the organisation | 404 | `NOT_FOUND` | `ORGANISER_SUSPENDED` |
| The same event, and you are a stranger or said `not_going` (public or private alike) | 404 | `NOT_FOUND` | none |
| The same event, on the door (`POST /events/:id/checkin`) and you have a stake in it | 400 | none | `ORGANISER_SUSPENDED` |
| The same event, on `GET /events/:id/checkins`, `/crews`, `/chat` (and `POST /chat` with no room yet) | 404 | `NOT_FOUND` | `ORGANISER_SUSPENDED` |
| The same event, on `POST /events/:id/chat` into a room that already exists | 403 | `FORBIDDEN` | `ORGANISER_SUSPENDED` |
| A draft nobody published, a private event you are not on, a deleted one | 404 | `NOT_FOUND` | none |

`ORGANISER_SUSPENDED` is the same on every route that refuses such an event, the
event's own page, RSVP, save, Lobby, room preview, the door, the guest list, the crews and the
chat (`lib/event-access.ts`, `suspensionReasonFor`), and it is said to the same
people (a stake: going, maybe or waitlisted, or the organisation) and nobody else.
`errorCode` and the status are what each route always answered; read
`reasonCode ?? errorCode`. It is a stable code: the sentence beside it is ours to
change.

Viewing an age-restricted event with no age on file still opens (OAuth accounts
start without one), so `AGE_UNKNOWN` comes from the routes that take part.
`PROFILE_INCOMPLETE` now rides on **every** participation refusal (RSVP, save,
Lobby, friends, DMs, message requests), not only the door.
**There is no "organizer removed" reason**: deleting an account deletes its
events, so the id is gone and answers like any unknown id.

### Profiles: photos pulled and badges (Flow 6)

`GET /profiles/:userId` adds, inside `profile`:

- **`photo_states`** (your own profile only): `{ url, pulled, pulled_at, was_main }[]`.
  First `photos`, in order, each `pulled: false`; then the photos moderation
  pulled in the last 7 days, newest first, `pulled: true`, with `was_main` saying it
  was the main one ("your next photo is your main photo now"). A pulled photo is
  gone from `photos` (the profile `PUT` drops it) and its object is withdrawn, so
  its **`url` is `null`**: a CDN that still held the old URL would keep serving the
  image. Draw a tile that says so. Stored as `photo_checks.pulled_at` and
  `pulled_was_main`; a pull from before this shipped is never listed.
- **`badges`**: `{ kind: "nights_out" | "shows_up", label }[]`, derived from check-ins by
  the rule a match card uses. Present (possibly `[]`) when `show_badges` is not
  off, for you and for anyone who can see who you are; **absent** when it is off,
  or for a viewer the profile is anonymous to. **With `show_badges` off the key is
  absent for the owner too**: the switch hides your badges from you as well as from
  everyone else, so Edit profile shows the switch and no badges while it is off.
  `regular_here` is never here: it is about the venue you both stand in.

### Notifications: preferences, row details, badge (Flow 9)

**`GET` / `PUT /me/notification-preferences`**: `{ matches, crew, night, waves }`, all
booleans, all `true` by default. `PUT` takes any non-empty subset (a missing key is
left as it is; an unknown key or a non-boolean is a 400 `VALIDATION_FAILED`) and
answers all four. `GET` also says **`mutedRooms`**, an integer: how many rooms you
have silenced, exactly the ones `GET /me/muted-rooms` lists, counted up to **1000**
(show "999+" at 1000); a person with more than 10,000 muted rooms to look through reads a lower bound. `PUT` does not send it. The send path honours the switches, on
the single and the bulk sender:

| Switch | Stops the push of |
|---|---|
| `matches`, Matches and friends | `match`, `reveal_request`, `reveal`, `friend_request`, `friend_accepted`, `board_request`, `board_request_accepted` |
| `crew`, Your crew | `crew_invite`, `crew_here`, `blend` |
| `night`, After the night | `rating_request` |
| `waves`, Waves | `wave`, and its bell row too (SCRUM-1527) |

`matches`, `crew` and `night` stop the **push only**; the bell row is written first, as for `push_enabled`
(the master, which is still on top of these). **Offers keep their own pair**,
`GET/PUT /me/offers` (`enabled`, `pushes`), and are *opt-in* by App Store rule:
`pushes` defaults off. A DM, a message request, a room reply (muted per room), an
event's change and a report's outcome have no switch here. Stored as
`profiles.push_matches`, `push_crew`, `push_night`, `push_waves`.

**`GET /notifications`** items gain, all optional:

- **`display`** `{ title?, context?, visual? }`, only where the reader may already
  see the person or thing, resolved in one query per kind for the page:
  - `friend_request` while it waits: `title` "{full name} wants to be friends"
    (SCRUM-1091; it was the first name), `visual` `{ type: "photo", uri, name }`
    (`name` the one the title uses: draw their initial under the photo while it
    loads, SCRUM-1088), or
    `{ type: "initial", name }` for an asker with no photo (draw their initial on
    their hue, as `personFace`), the asker exactly as `GET /friends/requests` shows
    them to the same person.
  - `message_request` while it waits: `title` "{full name} wants to message you",
    `visual` the sender's photo (`{ type: "photo", uri, name }`), else `initial`, the sender as `GET /message-requests`
    shows them to the same person. Answered or gone: no `display`.
  - `crew_invite`: `title` "Crew invite: {crew}" whenever `context` names the crew.
  - `crew_here`: `title` "Someone from {crew} is here", or "{n} from {crew} are here"
    when the row names more than one (`data.count`), for a member of a crew neither
    dissolved nor hidden (the stored title is the bare crew name). A crew's plan rides
    the same kind with `data.kind: "crew_plan"` and is not an arrival: no `title`, its
    stored words stand (SCRUM-1098).
  - `match`: `visual` `{ type: "creature", pseudonym }`, the other side's room
    pseudonym, and `context` the same pseudonym. Never a name or a photo.
  - `crew_invite`, `crew_here`: `visual` `{ type: "emblem", seed }`, the crew's
    `emblem_seed`; `blend`: the Mix's id as the seed.
  - `context` (S-2, 2026-10-24) names the counterpart by the name the reader
    sees it by in the app at that moment, so rows of one kind can be told
    apart, and only while they still may:
    - `match`: the other side's pseudonym (never a name, revealed or not),
      while the conversation is open and neither has blocked the other;
    - `blend`: the Mix room's own name ("A × B", or "A + 1" for one person),
      while the room's door admits the reader: open and on its clock, no side
      dissolved or hidden, no block across the sides;
    - `crew_invite`: the crew's name ("‹crew› asked you"), while the Crews
      screen would list the invite (open and not lapsed, the inviter still a
      member and your friend, nobody in the crew kept apart from you: the
      accept's own rule), or you are a member; and the crew neither dissolved
      nor hidden. A crew renamed after you left is never named to you, and a
      block is never told by a name appearing or not.
    Otherwise absent. The lock-screen push stays nameless.
  - `event_update`, `event_changed`, `announcement`, `waitlist_promoted`,
    `rating_request`: `visual` `{ type: "event", cover, badge, cancelled }`
    (`badge` `clock`, `map-pin` for a venue change, `megaphone`, `star`;
    `cancelled` when the event is cancelled or the reason is).
  - **Not sent:** `stack` (nothing aggregates rows yet), and `context` on event
    rows (the app already writes "{event} · {when}"). A row the server cannot resolve (the request
    is gone, the event deleted) carries no `display`: draw the kind's own tile.
- **`open`**, for `friend_request`, `crew_invite`, `message_request` and
  `board_request`: whether it is still the reader's to answer (a `crew_invite`:
  whether the Crews screen would list it, the same rule as its `context`). `false` once it is
  accepted, declined, dismissed, withdrawn or gone; absent on every other kind.
- **`data.reason`** on `event_update` and `event_changed`: `cancelled`, `time` or
  `venue`, the most important when several moved (`data.changed` has them all,
  comma-joined). A reminder ("Starting in about an hour") carries none.

**Reading the bell as an older build.** A build that does not know `event_changed`
has no tap for it, so the feed is served to it the way its push is (`channelSet`
above). A build that knows the kind declares it on the request, **`X-Channel-Set: 2`**
(the same number it posts with its push token; send it on every request, as
`X-App-Version`). With no header, or a value below 2 or that is not a whole number,
`GET /notifications` serves every `event_changed` row as `kind: "event_update"` with
`data.type: "event_update"`; `eventId`, `reason` and `changed` are untouched, and so
is the tile (`clock`). With `2` or later it is served as `event_changed`. Nothing is
rewritten in the database, so a phone that updates reads its old rows as
`event_changed` from then on. Every other kind reads the same either way.

**What one poll costs.** The feed, its decoration and both counts are at most 13
statements however long the page: the page, one read per kind present (friend
requests with their senders in two more, crew invites and memberships, message and
Lobby requests, matches, events, crews), and two counts. Nothing runs per row.
`unreadCount` is served by `notifications (user_id, read_at)`, and `badgeCount`'s
unread conversations by the partial index `private_messages_unread_idx`
(`__tests__/integration/bell-cost.itest.ts` counts
the statements and reads the plan; a 50-row page took a median of 8 ms against a local
database).

The feed response gains **`badgeCount`**: `unreadCount` plus live conversations
with something unread from the other person (a thread, not a message; a hidden
message is never counted), the app icon's number.

**The badge split (requests placement A, SCRUM-1091).** A talk-ask opens a chat, so
it is answered in Banter and is a plain history line in Notifications:
- `unreadCount` (the bell, and `POST /notifications/read`'s answer) no longer counts
  `message_request`, `board_request` or `reveal_request` rows. The rows stay in the feed.
- **`talkAsks`** `{ messageRequests, lobbyAsks }`: the message requests waiting on you
  (as `GET /message-requests?status=pending` counts them) and the live Lobby asks
  (as `GET /board/requests` lists its live incoming ones: pending, not silenced, the
  post standing, the night not over, nobody blocked either way).
- `badgeCount` = `unreadCount` + unread conversations + `talkAsks.messageRequests` +
  `talkAsks.lobbyAsks`: the bell plus the Banter dot, so the Banter dot is
  `badgeCount - unreadCount`. Every push's `badge` is the same number
  (`lib/badge-count.ts` serves both, four statements however many recipients).
- A crew arrival (`crew_here`) is one updating push per crew (`crew-here:{crewId}`,
  replaced in place on a Flow 9 build) and one bell row per crew a night: the next
  arrival replaces the last row (`data.occurrenceId`). `data.count` is how many the
  push names. A plan (`data.kind: "crew_plan"`) replaces no arrival and is replaced by none.
- A second crew invite from the same inviter within 24 h is spared its push only;
  its bell row is written, so it waits in Notifications like the first.

**`clearKeepsRequests` is not sent.** `DELETE /notifications` clears every row,
waiting requests included, so the client's default (it clears them too) is right.

The push payload carries **`data.notificationId`**, the id of that recipient's bell
row, so a banner can open or mark it. The stored row's `data` does not hold it.

### Friends: reasons (Flow 6)

`reasonCode` beside the unchanged `errorCode`. **None says why somebody is out of
reach**: an unknown, reset or deleted link, a block either way and a pair who left
each other still answer the same body.

| Where | Status | `errorCode` | `reasonCode` |
|---|---|---|---|
| Any friends or DM route, unfinished profile | 403 | `FORBIDDEN` | `PROFILE_INCOMPLETE` |
| Any friends or DM route, an account known to be under 18 (SCRUM-1169) | 403 | `AGE_RESTRICTED` | `AGE_RESTRICTED` |
| `POST /friends/requests` `{ userId }`, out of reach | 404 | `NOT_FOUND` | `PERSON_UNAVAILABLE` |
| `POST /friends/requests` `{ token }`, link does not work | 404 | `NOT_FOUND` | `INVITE_UNAVAILABLE` |
| `POST /friends/requests` to yourself | 400 | none | `CANNOT_ADD_SELF` |
| `GET /friends/invite/:token` and `/preview`, every way a link fails | 404 | `NOT_FOUND` | `INVITE_UNAVAILABLE` |
| `POST /friends/requests/:id`, gone, withdrawn, malformed or not yours | 404 | `NOT_FOUND` | `REQUEST_UNAVAILABLE` |

**`GET /me/muted-rooms?limit=&cursor=`** (read rate tier): the rooms you silenced,
Settings › Notifications › Muted rooms. Answers
`{ rooms: Row[], nextCursor: string | null, pagination: { limit, hasMore } }`.

- A **row is a `GET /chat/groups` row**, field for field, built by the same code
  (`lib/chat-group-rows.ts`): `kind` is `event` (a `groups` row, `event` block and all),
  `crew` or `blend` (a `rooms` row); `mute: { muted, until }` says until when
  (`until: null` is "until I turn it back on").
- **Which rooms**: your member rows (`active` or `muted`; a ban or a leave is a
  removal) with a mute in force now (a `muted_until` in the past is lapsed and an
  unreadable one reads as lapsed, as `mute` itself does), in a room the chat list would
  list for you: a live room (not archived, no draft or deleted event, a venue's room
  only while your Go Live is open) and, for a crew's or Mix's room, through its owner's
  door as it stands now (a dissolved crew, a closed Mix, a Mix across a block, a
  suspended crewmate are not listed). Unread counts and previews follow your blocks, as
  on the chat list.
- **Order and paging**: newest mute first, ties on the room id; a keyset on
  `(muted_at DESC, chat_group_id)` (`muted_at`: when you muted the room, written by `POST
  /chat/groups/:id/mute`; reading or posting in the room does not move it; a mute from
  before it falls back to the member row's last change), the cursor opaque. `limit` 1-100 (default 50; a
  non-number is the default, a number is clamped). A `cursor` an earlier answer did not
  give is a **400 `VALIDATION_FAILED`**. A page can hold fewer than `limit` rows with a
  `nextCursor` when the rooms between are not listed; stop when `nextCursor` is null.
- **Cost**: the read starts at the partial index `chat_group_members_muted_idx`
  (`user_id` where `notification_preferences->>'muted' = 'true'`), built `CONCURRENTLY`
  in its own migration; the `mutedRooms` count uses it too.

**Capped counts.** `unreadCount` on `GET /notifications` and on `POST
/notifications/read` stops at **1000** (the app shows "999+"), and so does the bell's
share of `badgeCount`: at most 1000 plus the unread conversations.

**The icon's number rides on every push.** Every push sets `badge` to the same
`badgeCount` the feed serves, counted when it is sent and after its own bell row is
written, so the number is right while the app is closed (SCRUM-740). A single send counts
the one person; a bulk send (an announcement, an event's change) counts everybody who has
a device in two statements in all (one `groupBy` over the bell rows, one over the unread
threads), never one per recipient. A caller that passes its own `badge` keeps it, and a
count that fails sends the push without one.

### Push: the channel, the token's `channelSet`, `report_actioned` (Flow 9)

`POST /notifications/token` accepts an optional **`channelSet`** (integer). A build
that creates Android channels `matches`, `crew` and `after-the-night` sends `2` with its token
(stored as `push_tokens.channel_set`). Every build before it sends none and is
treated as the old set.

- **No `channelSet`** (every build in the field): the channel and the payload are
  exactly what they were. `event_changed` is sent as `event_update`.
- **`channelSet: 2`**: each kind goes on one channel (`channelId` in the push):

| `channelId` | Kinds |
|---|---|
| `messages` | `private_message`, `message_request`, `message_request_response` |
| `rooms` | `group_message` |
| `matches` | `match`, `reveal_request`, `reveal`, `friend_request`, `friend_accepted`, `board_request`, `board_request_accepted` |
| `crew` | `crew_invite`, `crew_here`, `blend` |
| `events` | `event_update`, `event_changed`, `announcement`, `waitlist_promoted` |
| `after-the-night` | `rating_request` |
| `offers` | `venue_offer` |
| `default` | `report_actioned`, `event_checkin`, and a payload with no type |

**`report_actioned`** (a new `notification_kind`) tells the person who filed a
report that it led to action: `title` "We acted on your report", `body` "Thanks for
telling us. We took action on it.", `data: { type: "report_actioned" }`. Sent when
a moderator's decision is *resolved* (a message or post removed, an account
suspended, a listing delisted, a crew hidden or dissolved); **not** for a dismissal
or a reinstatement. It names no one and no thing, and it has no switch.

## Public share read (landing site, server to server)

Not for the app. The landing site's functions call these to draw `www.blendn.app/e/<id>`, `/v/<id>`
and `/event/<id>` and their link-preview cards. No auth, no CORS; `lib/share-public.ts`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/public/share/events/:eventId` | `{ available: true, event }`: `id`, `title`, `description`, `startsAt`, `endsAt`, `timezone`, `state` (`upcoming` / `cancelled` / `ended`), `indexable`, `minAge`, `place` `{ venue, name, address, area }`, `coverUrl`, `venueUpcoming` (at most 3 public events at its venue). Published, cancelled or completed events that are `public` or `unlisted`, host not suspended |
| GET | `/api/public/share/venues/:venueId` | `{ available: true, venue }`: `id`, `name`, `typeLabel`, `area`, `address`, `city`, `indexable`, `upcoming` (at most 5, public published future events only). An active venue; `indexable` is false for a claimed venue with Open on Blendn off |

- **An unlisted event** carries `place.area` only (no venue, address or description), an empty `venueUpcoming`, and `indexable: false`.
- **Unavailable is one answer.** Private, draft, deleted, suspended host, venue day, unknown and malformed ids: `404 {"available":false}`, the same bytes and headers as a 200 (`Cache-Control: public, s-maxage=60, stale-while-revalidate=60`). A failed read is `503 {"available":false,"retry":true}` with `no-store`, never that 404.
- **`coverUrl`** is only an object under `events/` on the public bucket, else null; the landing checks the host again before fetching it.
- **Rate limit:** 120 a minute per client network under the fixed key `share:<network>`; a 429 is `no-store`. The landing sends the visitor in `x-share-client` and proves itself with `x-share-proxy` (= `SHARE_PROXY_SECRET`, compared in constant time); without a matching secret the header is ignored and the caller is limited by its own address.

## Events

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/events` | List events (paginated, filterable) |
| GET | `/events/:eventId` | Get event details. Also carries `area` (the confirmed venue's area, else the city; null when neither is known), `doorPolicy`, `details` (or null) and `amenities`, none of which the list has. `chatGroup` is `{ id, name, status, member_count }` — snake_case — or null; `member_count` is `stats.hereCount`, in the room now (the column of that name only ever went up, and is not read). `categories[]` are the leaves as stored, `{ id, name, slug, description, icon }`, with no `parent`. `distance` is kilometres from `lat`/`lon`, and `null` (never absent) without them. `organizer` is `{ id, name, image, kind }` and never the user who created the row (SCRUM-1146): `organizer.id` is the organisation's id for `org` and null otherwise, `image` is always null. `organizer.kind` (SCRUM-1095) says what the name is: `org` (an organisation), `venue` (a venue day, its venue), `platform` (Blendn standing in), or `person` (an event with no organisation; `name` is null, the creating user's name is not sent). Draw a "Host" only for `org`; `GET /events` rows and `GET /users/:userId/favorites` rows carry the same. Also `changedAt`, `changedFields`, `changedFrom`, `days`, `dayCount` and `dayNumber` ([Flow 3](#the-event-what-changed-the-days-and-why-a-link-is-refused-flow-3)) |
| POST | `/events/:eventId/checkin` | Check in to event. 404 for a venue day's id: a venue's room is entered by going live (`POST /venues/:venueId/live`). On a native ticketed event (`TICKETING` on), 403 `tickets_required` unless the caller holds a ticket whose order is paid or is the event's staff (SCRUM-1014). `left` names the rooms it took you out of (see "One room at a time, and the switch"). Optional `withCrewId` tells that crew you're in ("With {crew}", answered by `crewTold`). Optional `doorCode` is the host's door code for a guest GPS could not place: see "The door code" |
| GET | `/events/:eventId/people` | People from a night you attended, for the Recap — see below |
| POST | `/events/:eventId/checkout` | Check out of event |
| POST | `/events/:eventId/presence` | "Am I still counted as here?", every few minutes while checked in. `status` is `inside`, `outside`, `unknown` (a fix worse than the door's 150 m that reads outside: it neither starts nor advances the departure clock, SCRUM-1326), `checked_out` or `not_checked_in`. Checked out after 20 minutes outside, and on silence only after two outside readings at least 10 minutes apart; see `docs/CHECKIN.md`. **A heartbeat** (SCRUM-1579): `{ "heartbeat": true }` with neither coordinate, sent when the phone has no location to send (permission off, no fix). It is judged as silence: it moves `last_seen_at` (so the guest stays here now, D-065) under the same 5-minute write throttle and only while no outside reading is on record, and never starts, advances or clears the departure clock or carries a Go Live window on. At a fenced event it answers `unknown` / `no_signal`; with no fence `inside` / `no_geofence` (which now moves `last_seen_at` too, with or without coordinates); a closed check-in as a ping would. Staff and a guest already past the departure rules get the answer a ping would give them (`outside` / `staff_exempt`; `outside` / `grace_expired` or `checked_out` / `left_area`). `{}`, a half body or non-number coordinates are still 400 `latitude and longitude are required`; with both coordinates the flag is ignored |
| POST | `/events/:eventId/favorite` | Toggle favorite/interest |
| DELETE | `/events/:eventId/favorite` | Remove favorite |
| GET | `/events/:eventId/interested-users` | `{ interestedCount, users: [], pagination }` — a count. `users` is always empty: who favourited an event is not disclosed |
| GET | `/events/:eventId/rating` | Your own rating → `{ rating: 1..5 \| null, ratedAt }`; null when you have not rated. Nobody else's is ever returned. 404 `NOT_FOUND` for an unknown or deleted event |
| POST | `/events/:eventId/rating` | Rate an event — stars 1–5; anyone with a check-in row, **once it has ended** (attendance, not presence: leaving does not forfeit it — SCRUM-181); one row per person, rating again edits it. A refusal is `403 FORBIDDEN` with `reasonCode` `NOT_ATTENDED` (no check-in) or `NOT_ENDED` (still running). Answers `eventStats: { ratingCount }` and no average, and the event's `stats` carry none either: an attendee who can poll an average reads each new score from its change (SCRUM-437) |
| POST | `/events/:eventId/rsvp` | RSVP — waitlists when full |
| POST | `/events/:eventId/announce` | Send announcement |
| GET | `/events/:eventId/chat` | Get event chat group |
| GET | `/events/:eventId/peer-ratings` | Who you can still rate |
| POST | `/events/:eventId/peer-ratings` | Rate someone you met. A refusal is `403 FORBIDDEN` with `reasonCode` `NOT_ENDED` (the night is still running) or `NOT_CONNECTED` (not someone you connected with, already rated, or blocked) |
| GET | `/events/:eventId/matches` | Who else was in the room, ranked. 403 `USER_BANNED` for a member a host removed from the room (the chat's answer) |
| POST | `/events/:eventId/matches/likes` | Like someone; mutual opens a conversation |
| GET | `/events/:eventId/matches/preferences` | Your own intent, reveal, crews opt-in and tonight's answer here, plus the room's `lens`. In the room only |
| PUT | `/events/:eventId/matches/preferences` | Your intent, reveal, tonight's answer and why you are here (work lens), for this event |

### Peer ratings and trust

`POST /events/:eventId/peer-ratings` with
`{ userId, rating: 1..5, issue?, note? }`.

The product asks strangers to meet strangers. Attendance says a night happened
and connections say people paired up; neither says whether meeting a specific
person was a good experience.

Four rules, each load-bearing:

- **Only someone you connected with** — a mutual like, so both people opted in.
  Rating anyone who merely shared a room is a review-bombing surface and a way to
  punish someone for declining. `GET` returns exactly who is eligible.
- **Only once the event has ended.** During the night a rating is leverage.
- **Never visible to the person rated.** There is no endpoint that returns it to
  them, and there will not be — nobody reports discomfort honestly when the
  subject will see it and knows who was there.
- **One per pair per event.**

`issue` is one of `none`, `uncomfortable`, `no_show`, `misrepresented`,
`harassment`. **Harassment is not a low rating with a label** — it goes to
moderation on its own and is never averaged into a score. Four glowing ratings
and one harassment report is not a 4.2.

The trust signal derived from these is **for moderation, not attendees, and that
is a safety constraint rather than a preference**.

The person most likely to rate someone badly is the person who felt least safe
with them. Surface that rating and you have told the man that the woman who met
him rated him down — at an event where he knows who she is, has her pseudonym,
and may still be in the room. The feature meant to protect her becomes what
exposes her.

No endpoint returns it and none may be added.
`__tests__/trust-not-exposed.test.ts` fails the build if anything under
`app/api/mobile` so much as imports the trust module, because this is exactly the
rule that erodes when someone wants a "verified" badge.

---

### Connections — did anyone meet anyone

The organizer's event page (`/dashboard/events/:id`) carries a `connections` block. Attendance
says people came and ratings say how it felt; neither says whether the thing the
product exists for happened.

```json
{ "attendees": 40, "connections": 26, "connected": 31,
  "perAttendee": 1.3, "connectedPct": 78, "reachedOutPct": 85, "suppressed": false }
```

`perAttendee` is the industry benchmark — two connections at a 200-person event
means the format failed, twelve means it worked. It is counted per person: a pair
is one connection for each of the two people in it, so it is 2 × `connections` ÷
`attendees` (until 2026-11 it was pairs ÷ attendees, half that). And `connectedPct` is the
shape the mean hides: formats are generally considered to be working above 50%.

**A connection is a pair of attendees who met here, counted once** however many
ways they met (owner approval 1, 2026-11-12): they waved at each other (an old
like counts as a hidden wave, so events from before the Wave build still count
their mutual likes), one accepted the other's Lobby ask, or one accepted a
message request sent from this room (`met_in_event_id`). Both must have checked
in. One-sided waves and likes are never counted or exposed; a wave nobody
returned is private to whoever sent it. The block carries counts only, never a
pair or a person.

**Frozen before the purges.** Before the 30-day or 180-day purge reaches an event
(which deletes the Lobby asks behind some connections), its counts are frozen
into `event_insight_tallies`, and this block reads the frozen counts from then
on, through the same floors.

`reachedOutPct` (approval 2, not rendered yet) is the share of attendees who
made at least one first move here: a wave or an old like, a Lobby ask, a message
request sent from this room, answered or not. It is never a count of waves and
never how many went unanswered. It is null when the people who reached out, or
the people who did not, are fewer than 5 (`heldPart`), because "6 of 10" names
the 4 who sat it out.

**Suppressed below 8 attendees.** `perAttendee`, `connectedPct` and `reachedOutPct`
come back null and the counts as zero, because "one connection among three attendees"
names both of them to anyone who was there. `attendees` still reports.

---

### Where somebody came from (`?s=`, `source`)

SCRUM-1273. One of five words: `door` (the host's door QR), `link` (the host's
copied link), `invite`, `web`, `share` (a guest's own share). The QR & link tab
encodes `/event/<id>?s=door` in the code and the door slide, and
`/event/<id>?s=link` in the link to copy.

| Where | Field | Kept |
|---|---|---|
| `GET /events/:eventId` | query `s` | on the day's first `event_viewed` for this person and event (`product_events.props`); a refused view is not recorded |
| `POST /events/:eventId/rsvp` | body `source` | `event_rsvps.source`, when the RSVP is created; a later status change keeps it (a withdrawal before the doors deletes the RSVP, so the next one is new) |
| `PUT /profiles/:userId` | body `source` | `profiles.signup_source`, the first one sent; later ones are ignored |

Unknown values are ignored: the request answers exactly as it would without
one, and nothing is stored. A request with no source is unchanged. The source
is never in a response.

### RSVP and the waitlist

`POST /events/:eventId/rsvp` with `{ status: "going" | "maybe" | "not_going", source? }` (`source`: above).

When the event has a `max_capacity` and is already full, a `going` request comes
back as **`waitlisted`** rather than being refused. Releasing a seat — cancelling,
or moving to `maybe`/`not_going` — promotes whoever has waited longest, and they
get a push. Once the event has started they are promoted with no push (the door
already takes waitlisted people); after its end nobody is promoted.

**Checked in, an RSVP is not withdrawn.** `DELETE /events/:eventId/rsvp` and a
`not_going` answer **409** `errorCode: CONFLICT` with `reasonCode:
ALREADY_CHECKED_IN` ("You’re checked in here. Check out first.") while the caller
is checked in to the event; nothing changes. Check out first.

An event with no stated capacity is unbounded, exactly as before.

**A late cancel is recorded, not deleted** (SCRUM-1095). Before the doors
(start − 90 min) `DELETE /events/:eventId/rsvp` deletes the row as it always
did. From the doors on, on an event that is not cancelled, a `going`, `maybe` or
`waitlisted` row from somebody who has not checked in here becomes `not_going`
with `cancelled_at` set (the same for a `not_going` POST from one of those;
anyone who came is deleted as before, their check-in is the record), so the turn-out forecast and the show rate
can tell "can't make it" from a no-show; saying `going`/`maybe` again clears it.
A plain `not_going` is still deleted by a DELETE, a recorded late cancel is
kept by a repeated one, and the response is unchanged (`rsvpStatus: null`). The
row is off `GET /me/rsvps` either way; hosts see counts only. Either call sends
`event:rsvpUpdate` `{ eventId, rsvpCount }` to the event's room (SOCKET_EVENTS.md).

**A cancelled event takes no new RSVP** (SCRUM-892). `going` and `maybe` (and an
empty body, which means `going`) answer **409** `errorCode: CONFLICT` with
`reasonCode: EVENT_CANCELLED` and a sentence in `error`; nothing is written.
`not_going` and `DELETE /events/:eventId/rsvp` are never refused, so somebody who
said yes before the night was called off can still get out. A draft or deleted
event is the 404 it always was.

**The waitlist is not a door policy.** Check-in still refuses nobody: someone who
turns up and is inside the geofence gets in and is counted whether they were
`going` or `waitlisted`. See `CHECKIN.md` — check-in is a presence proof, not a
ticket.

---

### Matches

`GET /events/:eventId/matches` is **only for people who were in the room** —
`403` otherwise. It is a view of an event you attended, not a directory.

Each card names what the two of you share rather than who the other person is:

```json
{ "userId": "...", "displayName": "Cosmic Panda", "revealed": false, "photo": null,
  "age": null, "ageBand": "25-34", "tenure": "regular",
  "sharedInterests": ["Techno", "Board games"],
  "sharedIntents": ["networking"], "insideNow": true, "youLiked": false }
```

**Before a reveal: a band and a chip, never the age** (D-030, SCRUM-1384,
2026-11-27). A row the room keeps anonymous carries `age: null` (the key stays
for installed builds), and in its place:

- `ageBand` — `"18-24"`, `"25-34"`, `"35-44"`, `"45+"` or `null`. Shown only
  when **3 or more people who ever checked in at this event as attendees**
  share it; null below that, and when the age is unknown. That population is
  the same for every viewer and every route (this deck, `/people`,
  `/checkins`, the room card on `/users/:id` and `/profiles/:id`), and only
  grows, so comparing two of them shows nothing. Ages are taken at the event's
  start. A revealed row carries its band too, beside the exact `age`.
- `tenure` — `"regular"` once they came to 2 or more distinct events (a
  multi-day event is one), else `"new"`. Two values, never a count.
- **Somebody who runs or hosts the event** (the organizing organisation, the
  venue's, an admin) gets `age`, `ageBand` and `tenure` all `null`: hosts see
  totals only.
- No city, join date or counts on any of these rows. `sharedEvents`,
  `sharedPlans` and `badges` are unchanged (the client decides what it draws).

`displayName` is the room pseudonym and `photo` is null unless that person chose
to be revealed at this event. `revealed` says which (SCRUM-1067): true exactly when
`displayName` is their name, so a client draws their photo or, with none, their
initial, and a creature only when it is false. A revealed person with no name on
the account stays their pseudonym and `revealed: false`. A host is never told
anyone is revealed. **There is no score** — the ordering is not
exposed, because a number implies a precision the data cannot support.

Staff are excluded. People who have checked out are not: they were in the room
with you, and rank lower rather than disappearing. `insideNow` is here now:
checked in and seen within the last 30 minutes (SCRUM-1573; at a venue day, a
Go Live window still open), so a guest whose phone has gone silent reads
`false` ("was here earlier") until their next ping. Everyone with
`insideNow: true` comes before everyone who left, whatever the score, so the
page (50) always starts with the people you can walk up to — Meet next keeps
only those (SCRUM-1055).

`youLiked` says whether *you* liked them. **Nothing anywhere says whether they
liked you** — a mutual like is the only thing that reveals it, and there is no
endpoint that leaks it early.

**Matching v2 (plan v2 §8): `overlaps`, `sign`, `badges`.** "Rank on what
people chose and did; display what they are."

```json
{ "overlaps": [ { "kind": "ipl", "text": "Both CSK — in RCB country 💛" },
                { "kind": "language", "text": "You both speak Malayalam" } ],
  "sign": null,
  "badges": [ { "kind": "regular_here", "label": "Regular here" } ] }
```

- `overlaps` are display-only lines you share, as sentences, rarest in the
  room first: an IPL team (an interest leaf, so it also **ranks**, by rarity —
  two CSK fans in a room of RCB fans outrank two RCB fans), a this-or-that
  answer (`You both picked filter coffee over chai`), and **Tier B** — a
  language, a home state or a sign (`Both from Kerala`, `Both Leos ♌ — the
  stars approve`, `Leo and Simha — same sign, two calendars ♌`). Language,
  state, sign and this-or-that are **never scored**: the room ranks the same
  whatever they are. Before a reveal: at most two lines, **at most one Tier B
  fact per card, and none in a room below eight people**. The work field is
  Tier B too: a shared field competes for the slot (shown as `sharedWorkField`,
  not a line), and when no shared line took it their own `workField` does;
  only then the sign chip — so a card carries one of language / home state /
  sign / work field before a reveal, never two. The floor counts the people
  **inside now plus you**, not everyone who came. After a reveal
  (`visibleInRoom`), up to four, unbudgeted. Positive only: never a mismatch.
  "In RCB country" only in a room past the floor, when the leading team has at
  least three fans and more than twice the runner-up's; otherwise "Both CSK
  fans". **Your own** languages, home state, sign and work field count only if
  you set them before you checked in (`tier_b_changed_at`): editing them
  mid-event changes no card in that room.
- `sign` is their own sign, `"Leo ♌"` or `"Simha ♌"`, only if they chose to
  show one, and only when the card has Tier B left — never beside a Tier B
  line before a reveal, never below eight people.
- `badges` come from GPS check-ins, never typed: `Regular here` (3+ nights at
  this event's venue in 60 days, only at that venue), `Shows up` (80% of RSVPs
  in 90 days attended, at least 3 — only if they turned on `shows_up_badge`),
  `5+ nights this month` (a tier, never a count). Attendance facts, so empty
  below the eight-person floor, like `sharedEvents`; none for anyone who turned
  off `show_badges`. Computed for the page returned only.

`POST .../likes` takes `{ "userId": "<this event's room handle>" }` — the card's
own `userId` — and returns
`{ "mutual": false }` or `{ "mutual": true, "conversationId": "..." }`. A mutual
like opens the conversation directly: a message request exists to establish that
both people agreed to talk, and two likes are exactly that.

**Likes are kept for installed builds, and stay hidden (SCRUM-1042).** Wave
replaces Like for people (owner ruling 2026-11-12). Until the client that has no
Like ships, `POST .../likes` keeps working exactly as it did: it writes a hidden
`event_likes` row, never a visible wave, because the build that sent it promised
the like was secret. A like and a wave answer each other: a like at somebody who
waved at you, or a wave at somebody who liked you, opens the conversation as two
likes do. A like is never listed, never sets `wavedAtYou`, and never lets anyone
answer after leaving. Cards keep `youLiked` for those builds.

### Waves (recorded, SCRUM-1042)

One person-to-person gesture: **Wave**. Recorded, one per person per room, and
visible to the person waved at. Two waves (or a wave and an old like) open the
anonymous conversation.

`POST /events/:eventId/waves` takes `{ "toUserId": "<this event's room handle>" }`.
- **Answers** `{ sent: true, mutual: false }`, or on a mutual
  `{ sent: true, mutual: true, conversationId, pseudonyms: { you, them } }`.
  A second tap at the same person is the same `{ sent: true, mutual: false }`
  and stores and emits nothing: **no "Wave again"**, ever, in that room.
- **A new wave** needs both of you checked in now. **A wave back** (they waved at
  you here) may be sent until the room closes (`chatWindowState`: the event's end
  plus its window, or a venue day's reset), even if either of you has left.
- **One-way** sends `room:wave` to them. **Mutual** sends `room:match` to both
  instead, and the match push to the earlier waver only.
- **The wave push** (SCRUM-1527): a new one-way wave while both of you are
  checked in now pushes the person waved at, once: title the event's name
  (60 characters, then "..."), body "Someone at {event} waved at you". Nothing of
  the sender: no name, pseudonym, photo or id, on the lock screen or in `data`.
  Sent with the ping and only where the ping goes; a wave back sends none (it is
  a match's push, or one of you may have left). At most **3 an hour** per
  recipient, counted from their `wave` bell rows; a later wave is stored, listed
  and pinged as ever, with no push and no bell row. Nothing for somebody whose
  `waves` switch is off. On the wire `data` is `{ type: "group_message",
  kind: "wave", chatGroupId, eventId, notificationId }`, which every installed
  build opens on the event's room (it reads `kind` for crew and Blend rooms
  only); a build that knows waves keys on `kind: "wave"`; the bell row's `kind` is `wave`, its `title` the body's
  sentence, and its `data` the same room shape. Android channel `messages`
  (`matches` on a Flow 9 build); quiet hours never hold it, since its recipient
  is checked in.
- **Limits, read before anything about the recipient** (so a 429 says nothing
  about them): 20 per room per hour, 60 a day; an account under 24 h old 5 per
  room per hour and 15 a day; once 20 of your waves in the last 24 h are
  unanswered, 5 per room per hour until some are answered or age out. Counted
  from stored waves, in the database, so they hold across instances and through
  a Redis outage, and a refused wave never counts. `429 RATE_LIMITED` with
  `retryAfter`. Reaching the daily limit logs `abuse.cap_hit {userId, gesture,
  cap}` once per user per day.
- **One answer for every recipient refusal:** not here, hidden from the roster,
  suspended, banned from the room, blocked either way, a friend, or a host —
  `403 RECIPIENT_NOT_HERE`. Your side: not checked
  in, staff, a host, or the room closed — `403 NOT_CHECKED_IN`. **A sender who
  has left** gets that same `403 NOT_CHECKED_IN` for every refusal, including
  "nobody you can see waved at you": a wave back counts only a wave your own
  list shows, so leaving and waving cannot ask whether a hidden or blocked
  person waved at you. **A sender with Show online off** waves at nobody, a
  wave back included (SCRUM-1056): their wave could never be listed or
  answered, and the live ping would tell the recipient a hidden person is in
  the room. Refused with that same not-here answer (`RECIPIENT_NOT_HERE`
  inside, `NOT_CHECKED_IN` after leaving), before anything about the recipient
  is read; nothing is stored and nobody is pinged. A client should offer
  "Turn on Show online to wave" from its own setting rather than wait for this.
  Nothing limits the
  pair across rooms: a wave at the same person in another room is a first wave
  there (SCRUM-1385), so a handle is answered the same whoever is behind it.
  `WAVE_TOO_SOON` is no longer sent (installed clients still map it).
- **A pair that left each other is a stranger here** (an unmatch, either side;
  SCRUM-1476). The wave is `200 { sent: true, mutual: false }`, stored, and
  counted by the limits above exactly as a wave at anybody else; a refusal on
  that one handle named the person from another room. It never makes a match:
  a wave or like back reopens nothing (`openIfMutual` treats any conversation,
  closed included, as already linked).
- **The `room:wave` ping goes only to somebody whose own lists show you** —
  not somebody you left or who left you, not somebody who reported you. Their
  lists hide you already, so they are not told a hidden person waved; the
  sender's answer and the stored row are the same either way.

`GET /events/:eventId/waves?cursor=` — who waved at you here, newest first, 20 a
page: `{ open, total, waves: [{ userId, displayName, wavedAt, wavedBack }], nextCursor }`.
`userId` is their room handle (Wave back, Block and Report take it) and
`displayName` the roster's name; no id, no photo. Hidden: blocked either way, a
pair that left each other, friends, anybody you reported, suspended, hidden from
the roster, banned from the room. `wavedBack` is true once you answered (a wave
back, or a like of yours from before). After the room closes: `open: false`, an
empty list. A host or staff: `403 NOT_CHECKED_IN`. Crews that waved at you
(crews 5-A) come apart, on the first page only: `crewTotal` and `crewWaves:
[{ crewId, name, emblemSeed, wavedAt, wavedBack }]`, newest first, at most 50
— never a crew that ended, one you hid, or one with anybody kept apart from you
— so `total` still matches `waves` for a build that knows no crew row. Wave
back at a crew is `POST /events/:eventId/crews/:crewId/wave` as yourself.

`GET /waves` — Banter's pinned rows: `{ rooms: [{ eventId, waiting, latest, latestFaces }] }`,
one per open room with an unanswered wave, `latest` shaped as above. Open counts
from the run's last held day: a festival whose last day was called off closes
with the day before, whatever its `end_time` says.
`latestFaces` is the newest three waiting, newest first, for the row's pile:
`{ userId, displayName }` only (the room handle and the roster's name), under
the list's rules. `latest` stays for installed builds. Never a room
you run or host or were banned from. At most 20 rooms. Crews' waves are in
`crewRooms: [{ eventId, waiting, latest }]` (`latest` a `crewWaves` row), by the
same rules: merge by `eventId` (a room only crews waved in has no person `latest`).

Deck cards (`GET .../matches`) carry `youWaved` and `wavedAtYou` (waves only,
never a like) for Wave / Wave back / ✓ Waved, `wavedAtYouAt` (when they waved,
ISO, so "Waved at you · 9:40 PM" survives a restart; null without one and to a
host), and `conversationId` for Say hi:
the conversation your mutual here opened, so the card reaches it after a
restart. The person card (`GET /users/:handle`, an event room handle) carries the
same as `wave: { conversationId }`, absent when there is none. Only when a wave
went either way (a match from likes alone is no "You both waved"), only the match
conversation that came from this room and is still open (never a message
request's, a friend's, a Lobby ask's or another room's, which would say which
card the pair already know), and never to anyone who runs or hosts the event. A
conversation id, never a person's.

`PUT .../preferences` takes `{ intent?: ("dating"|"networking"|"friendship"|"just_here")[],
revealed?: boolean, remember?: boolean }`. Per event, because both change —
someone open to dating on a Friday is often only there for the talk on Tuesday.
`remember` also writes the profile default.

### Tonight's question (Flow 5 · P-A)

A room has a **lens**: which fields lead on a person card there, and the one
question it asks tonight. The event's category picks it, from data
(`category_lenses` → `room_lenses`), so a new category or a new question is a
row, never a deploy. The event's categories are tried primary first, each as
itself and then as its parent. A venue day is always `venue_night`, which asks
nothing. When nothing maps, `lens` is `null` and the app draws the plain card.

| Lens | Seeded for | Question |
|---|---|---|
| `work` | tech, networking, business-professional | What are you working on? |
| `music` | music, nightlife | Who are you hoping they play? |
| `arts` | arts-culture | What are you here to see? |
| `social` | food-drink, social, community, markets-fairs, learning, nightlife-comedy | What should nobody miss? |
| `active` | sports, ipl, outdoor, wellness | First time, or a regular? |
| `venue_night` | every venue day | — |

`PUT .../preferences` takes `tonightAnswer: string | null`.
- **The value:** whitespace collapses to one line, and the answer is at most 140 characters. Null or blank clears it.
- **Moderation:** it is held to the room's chat rule (`400 VALIDATION_FAILED`, `reasonCode: TEXT_NOT_ALLOWED`, `field: "tonightAnswer"`).
- **No question:** in a room that asks none, the answer is a `400 VALIDATION_FAILED`.
- **What comes back:** GET and PUT both answer `{ intent, revealed, openToCrews, tonightAnswer, workIntent, lens }`.

`PUT .../preferences` also takes `workIntent: "hire" | "find_work" | "build" | "learn" | null`: why you are here, the "Here to hire" pill on a work-lens card. One pick.
- **Only in the `work` lens:** anywhere else a value is a `400 VALIDATION_FAILED`. Null clears it, anywhere.
- **Read** exactly as the answer is, below. It is `null` outside the `work` lens even if a row holds one (an event whose category changed).

**Who reads an answer:** people checked in to that room now, as attendees, beside the pseudonym the room already shows.
- `GET .../matches` gives each card a `tonightAnswer` and a `workIntent`, and the response a `lens`. Answers are read for the returned page only.
  Each card also carries `checkInTime` (ISO; SCRUM-1042), when they checked in, as the roster already says beside the same handle; `null` on every card for anyone who runs or hosts the event.
- `GET /users/:handle` gives `tonight: { lens, answer, workIntent }`, but only for an **event room handle**. A raw id never carries it.
- **Never to anyone who runs or hosts the event** (`eventPermissions().canOperate`: its organising org, its venue's owner, an admin), even checked in as an attendee. Their cards say `null` and their sheets carry no `tonight`.
- **A member the host banned from the room** reads as unanswered on the sheet (`answer` and `workIntent` null), as the deck already drops them.
- The roster (`GET .../checkins`) carries no answers.

**How long:** 30 days after the event's last night ends the answer and the `workIntent` are cleared; `GET .../preferences` then says `null` for both (`docs/RETENTION.md`).

### Who a room's lists leave out

**One list** (SCRUM-1386, `hiddenInRooms` in
`lib/room-people.ts`): anybody in a block with you either way, anybody you closed
a conversation with (an unmatch: both of you), your friends, and anybody you
reported (any status; the person you reported is told nothing and still sees
you). The deck (`/matches`), the roster (`/checkins`), an event room's
`/participants`, `/people`, the wave lists (`/events/:eventId/waves`, `/waves`)
and the room preview's `tasteMatchCount` all leave out the same people, so no
list minus another names anybody. Each list's total (`pagination.totalCount`,
`totalCount`, `total`) is the people it lists, never the room's `hereCount`,
which stays the one public headcount. The live `event:checkin` /
`event:room:checkin` / `event:checkout` copies follow the same rule
(docs/SOCKET_EVENTS.md).

**A room's chat and the Lobby hide the same people, friends aside** (SCRUM-1476).
In every kind of room, the history (`GET /chat/groups/:id/messages`,
`GET /events/:eventId/chat`, whose `pagination.totalCount` counts the lines you
can read), live `chat:message`, `chat:typing`, `chat:memberLeft`, the reply
push, and the rooms list's `lastMessage` and `unreadCount` leave out anybody in
a block with you, anybody you closed a conversation with, and anybody you
reported. A friend under a pseudonym stays visible in chat. One direction for a
report: the person you reported still reads, hears and sees you type. The
Lobby (the list, one post, the preview, the room's card, `lobby.newCount`)
leaves out the same people plus friends, as the lists above; an ask to such a
post is the 404 of a post that is gone (a closed pair's ask is answered as a
stranger's and silenced, as before), and `GET /board/requests`, the room
card's counts and the ask cap leave out asks to or from anybody your chat
hides. An ask from somebody the post's author reported is taken and answered
as any is, and silenced: the author is never pushed or shown it.
Nobody is told.

### A member a host banned from the room

A ban closes the room's people, not only its chat. To a member a host banned
from an event's room, every one of these answers as the chat does — 403
`USER_BANNED`, "The host has removed you from this room." — and opens
again when the ban is lifted:

`GET /events/:eventId/checkins`, `/matches`, `/people`, `/crews`,
`/peer-ratings`; `POST /events/:eventId/peer-ratings`, `/waves`,
`/matches/likes`; `PUT /events/:eventId/matches/preferences`; and, given one of
that room's handles, `GET /users/:handle`, `/profiles/:handle`,
`/profiles/:handle/interests` and `POST /message-requests`. A raw id carries no
room and is not asked about.

To everybody else a banned member is not in the room: a wave answers 403
`RECIPIENT_NOT_HERE` and a like 404 "User not found", the answers for anybody
not here — never which.

### GET /events/:eventId/people — people from tonight

The Recap's "People from tonight" row and its deck (Flow 4 · 4.5): who checked
in to a night you attended, as the room shows them, marked "Was here", with
`insideNow` true only for somebody here now (checked in and seen within the last
30 minutes, SCRUM-1573), and Like (`POST /events/:eventId/matches/likes` takes the handle) and Message.

```
GET /events/:eventId/people?limit=30&cursor=rh_…
```

```json
{ "success": true, "data": {
  "open": true, "total": 5120, "nextCursor": "rh_…",
  "people": [
    { "userId": "rh_…", "displayName": "Cosmic Panda", "photo": null, "age": null,
      "ageBand": "25-34", "tenure": "new", "insideNow": false, "youLiked": false, "overlap": "You both picked chai over filter coffee" }
  ]
} }
```

- **As the room shows them.** `userId` is the person's handle in this room,
  never an account id; `displayName` is their pseudonym, or their name (with a
  `photo`) only where they revealed here — the roster's rule. `age` only beside
  a name; beside a pseudonym `age: null` with `ageBand` and `tenure`, as on the
  deck (*Matches*, D-030).
- **Never listed:** you; staff; anyone in a block with you, either way; anyone
  you closed a conversation with; anyone you reported; **your friends**, whatever their "friends can
  see me in rooms" setting — friends never meet as stranger cards (owner,
  2026-10-22); Show online status off; a member a host banned from the room; a
  suspended or deleted account. `total` counts who may be listed.
- **Until the room's chat closes** (24 hours after the end). After that
  `{ open: false, total, people: [], nextCursor: null }` — the count only. A
  `total` of 0 means nobody to show: leave the row out.
- **Paged by cursor** for a concert-sized night: ordered by first arrival; send
  `nextCursor` (the last card's handle) back until it is null. `limit` 1–50,
  default 30; a value outside that, or not a number, is held to the range (or
  the default), as on every list route, never refused. `overlap` is one sentence of what you share, and always null on a
  night under 8 people.

| Refusal | When |
|---|---|
| 404 | Unknown, draft or deleted event, or a venue's live room (its people are for whoever is live there now) |
| 403 | You never checked in to it |
| 403 `USER_BANNED` | A host removed you from the night's room: the chat's own answer and sentence. `GET /events/:eventId/matches` answers the same |
| 400 `INVALID_CURSOR` | A cursor that is not a card from this room (another room's, forged, or an id): start from the top |
| 429 `RATE_LIMITED` | 60 a minute per person |

### GET /events - Query Parameters

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| page | int | 1 | Page number |
| limit | int | 20 | Items per page (max 100) |
| search | string | - | Fuzzy match across title, description, venue, city. **Not a scope** — "Bengaluru" also matches an event *titled* "Bengaluru Meetup" held in Delhi. Trimmed; empty is no search. At most 100 characters, else `400 VALIDATION_FAILED` with `reasonCode: SEARCH_TOO_LONG`. One character is answered, filtered in date order (not ranked). From 2 characters, with the default `sortBy=start_time`, results are ranked by where the word is: title, then venue, then city, then only the description; by start time within each (S-6). Past 500 matches the search is in date order instead, with the true `totalCount` (never a capped one). `sortBy=distance` or `created_at` orders as asked |
| city | string | - | **Scope the list to one city.** Exact, case-insensitive; a catalogued city matches every spelling that means it (`Bangalore` finds Bengaluru). A hidden city, or a preview city you do not preview, is an empty list; with no `city` their rows are left out. Values come from `GET /events/cities` |
| lat | float | - | Latitude — sorts and labels by distance, never excludes |
| lon | float | - | Longitude |
| radius | float | **none** | Hard limit in **km**. No default: sending coordinates alone no longer filters |
| bbox | string | - | **The map's view** (backend round 3, SCRUM-1086): `minLon,minLat,maxLon,maxLat`, GeoJSON order, as a map reports its visible bounds. Only events inside it, and `pagination.totalCount` is how many are, so a capped page (`limit` ≤ 100) can say "+130 more · zoom in". Never with `radius` (400), nor across the antimeridian (west > east, 400). A box is not a fix: `distance` stays null unless `lat`/`lon` are sent as well. Not cached server-side (every pan is a new box). On `(latitude, longitude)`, indexed |
| categoryId | uuid | - | Filter by category. Parent-inclusive — picking a parent sweeps in its children |
| categorySlug | string | - | Same, by slug |
| startDate | ISO date | - | Events starting after |
| endDate | ISO date | - | Events ending before |
| startBefore | ISO datetime | - | Events starting at or before this (SCRUM-877). With `startDate` it bounds by **start** on both sides: "the next 7 days" is `startDate=<now>&startBefore=<now + 7 days>`, which `endDate` cannot say (it would list a long event that started weeks ago and runs on). Additive; the not-yet-ended rule still applies unless `includePast`; a value that is not an ISO datetime is a 400 |
| featured | bool | false | `true`: only the featured events (published, public, within your age, not ended, in `city`), in the day's rotation, **at most 5** however large `limit` is; `sortBy` is ignored, and the response is always page 1 (`page=2` returns the same five, not a second five). Build the Featured section with this, not by filtering a page |
| status | string | published | Event status filter |
| sortBy | enum | start_time | `start_time`, `created_at`, `distance` |
| sortOrder | enum | asc | `asc`, `desc` |
| include | string | - | Comma-separated: `checkins,activeCheckins,profile,near`. `near` needs `lat`/`lon`: see below |

**`near`: "Nothing near you yet" (`include=near` with `lat`/`lon`; backend round 3).**
`{ reachKm: 25, empty, nearestCity }`. `empty` is true when nothing the viewer
could go to — published, public, not ended, within their age, in a city they
may open; **no** `city`, search, category or date filter — is within 25 km of
the fix. Only then is `nearestCity` set: `{ slug, name, country, distanceKm,
centre: { latitude, longitude } }`, the nearest catalogue city (by its centre)
the viewer may open fully **that has something on**, so the map can show it
("Nothing near you yet · showing Mysuru"). Null when nothing is open anywhere.
Any country: the cities are `cities` rows, a preview market counts only for its
previewers. Absent without a fix, without `include=near`, and if the signal
could not be read (logged; the list still answers). `lib/near-signal.ts`.

**`distance` is from the fix, or null.** Kilometres from `lat`/`lon` when both
are sent and the event has a pin; otherwise null — never from a map view
(`bbox`), a city centre or a guess. With `featured=true` and a fix, the five
come **nearest first**, each with its `distance`; the day's rotation breaks
ties and orders them with no fix (`featured.rank` still says the rotation).

**`featured` on each event is `{ kind, rank, by }` or `null`.** `kind` is
`editorial` (Blendn's own pick, today's `isFeatured`, set by an admin; `by` is
`"blendn"`; drawn without a label) or `promoted` (a paid placement: always
labelled "Promoted"; `by` is the placing organisation). Nothing sells a
placement yet, so no event is `promoted`, but a client that switches on `kind`
should already handle it. `rank` is 1-based in the day's rotation among the featured
events in the same response, so with `featured=true` it is the order of the
section. The rotation is a hash of the UTC day and the city (`featuredSeed`,
`rotated` in `lib/featured.ts`): the same order for everyone in a city all
day, a different one tomorrow, so which five of a larger set lead is stable
and fair over time. It is not start-time order. `isFeatured` stays for older builds and is the same fact as
`featured !== null`. Computed by `featuredOf` in `lib/featured.ts`.

**`promoted`, `ticketed` and `fromPrice` on each event (2026-11, SCRUM-1022).**
`promoted` is `featured?.kind === "promoted"` as one boolean (false everywhere
until a placement is sold); a row that is promoted always says so in words.
`ticketed` is true when the event sells tickets here (`ticketing_mode`
`native`) or links to the organiser's own page (`external`), on a deployment
with `TICKETING=true`. `fromPrice` is `{ minor, currency }` — the lowest price
on sale now — only for `native` tickets, and never a hidden tier, a free tier,
a sold-out tier or one outside its sale window; null otherwise, and for every
`external` event (that price is not ours to state). One `ticket_types` query
per page, none when nothing on the page sells natively (`lib/event-list-price.ts`).
Older clients ignore all three.

**"Here now" is `hereCount`, not `checkInCount`.** Each event (and the
detail's `stats`) carries both. `checkInCount` — and `currentCapacity`, the
same number — is everybody who checked in, left or not, so a night's headline
does not fall as people go home. `hereCount` is who is here right now:
checked in, guests only, not suspended, **and seen within the last 30 minutes**
(D-065, SCRUM-1573): a ping, or the check-in itself, which every door stamps.
At a venue day the Go Live window still open is the claim instead. The Room's
and the room preview's number. A live card that says "here now" reads `hereCount`.

**`earlierCount` is the rest of the people checked in (SCRUM-1573).** Still
checked in, not seen for more than 30 minutes: pings stop when the app is in
the background, so these are "here earlier" — never counted as here, never
checked out for the silence (the departure rule and the end + 60 sweep are
unchanged), still reachable, and back in `hereCount` with their next ping.
Exact, same people rules as `hereCount`; `hereCount + earlierCount` is everyone
checked in. Carried wherever `hereCount` is: each list event, the detail's
`stats`, `room-preview`, each event room on `GET /chat/groups` (null with
`hereCount` for a venue day's room) and the sockets' `event:checkin`,
`event:room:checkin` and `event:checkout` (absent with `hereCount` when the
count read failed). Always 0 at a venue day. **`hereConfirmed` is deprecated**:
since SCRUM-1573 it always equals `hereCount`; it stays so installed apps parse.

**Each event carries `goingCount`**: RSVPs with status `going` — not
`waitlisted`, `maybe` or `not_going`. It is the number `GET /events/:eventId`
calls `stats.rsvpCount`, on the card so a list need not open every event to
show it.

**`radius` lost its default, and that was the point.** It used to be `10` km, so
any request carrying coordinates — which the home screen sends in order to sort
by distance — was silently cut to a 10 km box. Every section of that screen
reads from one such query, so a user outside the box saw an entirely blank page
telling them to "explore with location enabled". Distance is a sort and a label
now. Only `city` scopes a list, and only the check-in area refuses anyone, at
the door where refusing is the point.

**`checkInRadius` on `GET /events/:eventId` covers the whole check-in area**
(SCRUM-350). The door judges the event's real area — its own geofence (a copy of its
venue's, taken when the event is saved), a circle or an outline, plus its buffer. The app knows only a circle,
so `checkInRadius` is the radius around `latitude`/`longitude` that holds all of
that area: the farthest corner of an outline, or a circle's radius, plus the
buffer. It used to be the stored column, which only circles kept in step — a
~260 m stadium outline sent 60 or 100, and a phone inside the stadium read as
outside. The field's name and type are unchanged; for an outline it is larger
than before, which only ever makes the app more lenient than the door.

**`claim` on `GET /events/:eventId` is the app's "Running this event? Claim it"**
(step 1 of the product-completion plan). `{ url }` when the event was added by
Blendn (curated) and nobody has claimed it, and it is a page `/claim/[eventId]`
would show (published or completed, not private); `null` otherwise. The URL is
built by the server on the **dashboard host** (`DASHBOARD_HOST`, else
`NEXTAUTH_URL`), so the app hard-codes no environment and never sends a person
to the API host. It carries the event id and nothing about the viewer. The
page it opens is public: the claimant needs no account, filing grants nothing,
and a person reviews every claim. Computed by `offersClaim` in `lib/curation.ts`.

**`venue` on each card of `GET /events` is the place to name** — `{ id, name }`
of the venue the event is at, by the takeover's own test: a `confirmed` link,
or the event's own area at the venue (`atTheVenue`). `null` for a disputed
link, an auto-link whose area is elsewhere (any organizer can link any venue,
and a card must not lend them a famous bar's name), an archived or deleted
venue, or none; then say the organizer's free-text `venueName`. Only those two fields: never the venue's area
or owner. While the event has the venue (an hour before it starts until it
ends) `GET /venues` leaves the venue out, so this card is where the app says
"at The Humming Tree". Computed by `eventVenue` in `lib/venue-visibility.ts`.

**`session` is the window "live" is judged by** — on `GET /events`,
`GET /events/:eventId` and `GET /me/rsvps`. `startTime`/`endTime` span the
whole run, so a three-day festival read as LIVE for three days straight,
through the nights between days and through a cancelled last day, while the
door (which goes by occurrence) refused. `session` is `{ startTime, endTime }`
of the day running now, else the next day going ahead, else the last day that
went ahead (so it reads as ended); `null` when every day is cancelled. On a
single-day event it equals `startTime`/`endTime`. Computed by `eventSession` in
`lib/occurrences.ts`. The rating route's "once it has ended" uses the same
window.

**`days` is bounded** (the table above): at most 31 entries. Every day of an
ordinary event; for a longer run the stretch starting two days before today's
(`session`'s), so `dayCount`, the whole run, can exceed `days.length`, and
`daysFrom` says which day of the run `days[0]` is (the same "Day 3" the check-in
refusal below names). Each day also carries `cancelledAt` (when it was called
off, else null) beside `cancelled`. `daysFrom` and `cancelledAt` are additive.
Computed by `eventDays` in `lib/occurrences.ts`.

**A check-in refused on the clock names the day** on a multi-day event:
`Day 3 starts Tue 29 Sep, 12:45 AM.` (`EVENT_NOT_STARTED`), `Day 2 has been
cancelled. Day 3 starts …` (`EVENT_NOT_STARTED`), or `Day 3 of 3 has been
cancelled, so the event is over.` (`EVENT_ENDED`), in the event's timezone. A
day still to come that is cancelled is skipped when finding the next one.
Single-day events keep "Event has not started yet" / "Event has already ended".

**Every media row carries its size (SCRUM-1066).** On `GET /events` (each
`media[]` row, snake_case): `width`, `height`, `duration_ms`. On
`GET /events/:eventId` (`media[]`, camelCase): `width`, `height`, `durationMs`.
`width`/`height` are pixels as displayed (orientation applied), both or neither;
`duration_ms` is a clip's length, only ever on a `video` row. All three are
`null` for media added by pasted URL and for rows from before 2026-11-21: fit by
the loaded size then, as before. The dashboard measures them from the file the
organizer picked, and a clip over 15 s is refused (`400`) with 500 ms
of tolerance (a "15 second" export often measures 15.02 to 15.2 s). The measured
value is stored as it is, so a set `duration_ms` is at most 15500: do not assume 15000.

**And its focal point (SCRUM-1106).** `focal_x`/`focal_y` on `GET /events`,
`focalX`/`focalY` on `GET /events/:eventId`: where the subject is, 0–1 of the
picture from its left and top, both or neither, picked by the organizer in the
dashboard. `null` means no point was picked: crop at the default focus (50%
across, 40% down). A clip fills every card and is cropped around the point; a
still is cropped around it only when fit rule B crops at all (its ratio within
±15% of the card's), and is otherwise shown whole. Keep the point as near the
card's centre as the picture allows (`focusPosition` in `lib/media-fit.ts`).

**A checked clip has copies (SCRUM-1106).** `renditions` on both routes:
`[{ url, width, height, bytes }]`, smallest first, or `null` (a still, or a clip
nobody checked: play `url`). Both are H.264 MP4, faststart, `Content-Type:
video/mp4`. The first is at most 540 px on its short side, silent and about 2 MB:
play it on mobile data. The last is at most 1080 px, with sound. Choose by
`bytes` and `height`, never by position alone: there may be more later.

```json
{ "id": "…", "type": "video", "url": "https://…/clip.mp4", "thumbnail_url": "https://…/clip-poster.jpg",
  "order": 0, "width": 1080, "height": 1920, "duration_ms": 12400, "focal_x": 0.62, "focal_y": 0.25,
  "renditions": [ { "url": "https://…/small.mp4", "width": 540, "height": 960, "bytes": 1532060 },
                  { "url": "https://…/main.mp4", "width": 1080, "height": 1920, "bytes": 4295293 } ] }
```

**Each category on an event now carries its `parent`** (or `null` at top level).
Events are tagged to **leaves** — an event is "Classical and Carnatic", never
"Music" — so a client wanting a whole family groups on the parent rather than
guessing from the leaf's name. The app's "Best Parties" section used to guess,
matching `party|night|club|music` as substrings, and therefore filed Classical
and Carnatic as a party.

### GET /events/:eventId/room-preview — the room from the door

`{ hereCount, earlierCount, hereConfirmed, tasteMatchCount }` for anyone who can open the event (the gate of
`GET /events/:id`; a draft or a stranger's private event is a 404). No check-in
needed. `hereCount` is the Room's own number, here now (seen within 30 minutes);
`earlierCount` the people still checked in and not seen since; `hereConfirmed`
is deprecated and equals `hereCount`. The taste bucket is drawn from the people
here now.

**`tasteMatchCount` is a bucket, never a count (SCRUM-914).** It is `null`,
`3` or `10`:

| Value | Means |
|---|---|
| `null` | fewer than three of the people visible to you share an interest with you, or you have no interests |
| `3` | at least three, fewer than ten, share an interest with you |
| `10` | ten or more share an interest with you |

"Share" is the match deck's rule, over the people the roster would list (not
you, no block either way, no closed pair, nobody you reported, no friends,
"Show online status" off left out). The
exact figure used to be returned, and two reads around one person's join, or a
viewer swapping their own interests between reads, read out that person's
overlap. A bucket cannot be differenced except across an edge (the third sharer,
the tenth); that residual is documented in `lib/room-preview.ts`.

**Installed clients** print the number as "N people here share your taste" and
nothing for `null`, so they now show "3 people" for three to nine and "10 people"
for ten or more: true as a floor, understated above it. A client that knows the
buckets can print "3+" / "10+". No new field, no change of type.

### GET /events/cities

The city picker's list — every city with upcoming events or listed places.
Cities with events come first, busiest first; then cities with places only, by
place count.

```json
{ "success": true, "data": {
  "cities": [
    { "city": "Bengaluru", "eventCount": 12, "placeCount": 1505, "centre": { "latitude": 12.9716, "longitude": 77.5946 },
      "slug": "bengaluru", "country": "IN", "launchState": "live", "timezone": "Asia/Kolkata",
      "bounds": { "minLat": 12.83, "minLon": 77.45, "maxLat": 13.14, "maxLon": 77.78 }, "isDefault": true, "access": "full",
      "whatsappChannelUrl": "https://whatsapp.com/channel/0029VaBlendnBLR01" },
    { "city": "Toronto", "eventCount": 0, "placeCount": 0, "centre": { "latitude": 43.6532, "longitude": -79.3832 },
      "slug": "toronto", "country": "CA", "launchState": "preview", "timezone": "America/Toronto",
      "bounds": { "minLat": 43.58, "minLon": -79.64, "maxLat": 43.86, "maxLon": -79.11 }, "isDefault": true, "access": "comingSoon",
      "whatsappChannelUrl": null }
  ],
  "countries": [
    { "code": "IN", "name": "India", "launchState": "live", "defaultCitySlug": "bengaluru" },
    { "code": "CA", "name": "Canada", "launchState": "preview", "defaultCitySlug": "toronto" }
  ],
  "defaultCitySlug": "bengaluru",
  "device": { "country": "DE", "access": "none", "citySlug": null }
} }
```

**`whatsappChannelUrl`** (SCRUM-1091, Flow 9 A, ruling 7): the city's WhatsApp
Channel, for Notification settings' "Your city" row; `null` for a city without one
or an uncatalogued city, and then there is no row. City data
(`cities.whatsapp_channel_url`, set by ops; India's cities only today), CHECKed to an
https `whatsapp.com/channel/` link (`cities_whatsapp_channel_url_shape`).

**The catalogue.** Cities and countries are rows (`cities`, `markets`), so a new
country needs no code. A city's state is the lower of its own and its country's.

| State | `/events/cities` | Its events and places |
|---|---|---|
| `live` | Listed once it has rows. With none it would open empty, so a country's default is `access: comingSoon` (only with `travel1`; `full` for a previewer of its country) and any other is not listed | Everyone |
| `preview` | `access: comingSoon`, counts 0, only with `X-Client-Features: travel1`; `access: full`, real counts, for a previewer on any client | Empty for everyone but `market_previewers` |
| `hidden` | Never | Never |

A row in no catalogued city is listed with `slug`, `country`, `launchState`,
`timezone` and `bounds` all null: show it under "Elsewhere". Spellings in
`match_names` are one row under the catalogue's name.

**Request headers.** `X-Client-Features: travel1` says this build can show a
coming-soon city; installed builds never sent it, so a city they would open empty
is left out for them. `X-Country` is the device's ISO country, from reverse
geocoding; the server does not store it.

**Where the person is.** `device` is null without a valid `X-Country`. Otherwise:

| `device.access` | Means | What to do |
|---|---|---|
| `full` | We are open in that country | Browse the city whose `bounds` hold the device's point (boxes overlap: the smallest box holding it), else `citySlug` |
| `comingSoon` | That country is in preview, or nothing in it has rows right now | The coming-soon screen for `citySlug` (the bounds' city first), and record demand |
| `none` | We are not there, or that country is hidden | Say so and record demand. `citySlug` is null. May browse the top-level `defaultCitySlug`, **never described as near them** |

**The gate holds by id too.** Everything under `/events/:id` that goes through
event access (the page, RSVP, favourite, interest, Lobby, rating), the check-in
door, `/venues/:id` and its `upcoming`, `live` and `regular`, and the places offered
by `POST /checkins/inside` answer 404 (or leave the row out) for a hidden city, and
for a preview city unless you preview it; public share pages answer unavailable.
Room routes need a live check-in, whose door is gated. **Somebody checked in when a
city closes keeps the event and its room until the check-in ends.** Upcoming lists
at a venue leave out an event in a closed city, and an event names no closed venue.

A city is read through one normaliser, on every write: surrounding whitespace,
zero-width characters and anything after a comma go, so `Toronto, ON` is Toronto.
A row with a NULL city, or a spelling nothing matches (`Toronto Downtown`), has no
signal: it opens and lists under Elsewhere. The gate is launch visibility, and an
unknown city in a served country must not vanish.

`citySlug` is only ever a city in `device.country`. The top-level
`defaultCitySlug` (a live city with rows: a live country's default, else the
busiest; a live default with none only when no live city has rows) is for no
device country, or for `none`; it is null only when no live country has a city,
and otherwise always in `cities` for a `travel1` client (as `comingSoon` when it
has no rows). `device.citySlug` prefers the same way within its country. Do not fall back to the first row of `cities`: that is the busiest
city in the world.

Pass `city` straight back to `GET /events`, `GET /events/search` or
`GET /venues`. A city with `eventCount: 0` is still a city: its Places list is
full. `placeCount` uses the venues route's visibility, except that a venue an
event has taken over right now is still counted.

**`centre` is where the home map goes when the city is picked** (plan v2
step 2): the mean of the city's listed events' points, folded on the same key
as the counts. Events with no point, or the 0,0 an unset point reads as, are
left out. A catalogued city with none falls back to its catalogue centre; `null`
only for an uncatalogued city with none, and the app leaves its map where it
is. A mean rather than a stored point, so it follows where the city's events
actually are (`cityCentres`, lib/address.ts).

**A city listed with N events opens with N events.** The counts apply the same
visibility, end-time and age rules as the browse query, so the two cannot drift
— a picker that promises three events and opens empty gets blamed on the app,
not the filter. Events with no city appear in neither, which is the same rule
applied consistently; `npm run backfill:cities` gives older rows a city.

Spellings differing only by case or whitespace are folded into one entry,
labelled with whichever spelling is most common.

### POST /events/demand

Fire-and-forget. Call it when the device's city is **not** in `GET /events/cities`
— the user is standing somewhere we have not launched.

```json
{ "city": "Saarbrücken", "country": "Germany" }
```

**One row per person per city.** Reopening the app is not a new signal, so send
this at most once per session; a second write from the same user changes the
count by nothing. That constraint is the measurement — *"forty people in
Saarbrücken"* has to mean forty people, and a log of opens would let one
enthusiast outrank a crowd.

No coordinates are stored. City and country are what a launch decision needs;
a per-open GPS trail would be a much larger promise about privacy than this
feature is worth. Rows cascade on account deletion.

### Pagination Response
```json
{ "pagination": { "page": 1, "limit": 20, "totalCount": 100, "totalPages": 5, "hasMore": true } }
```

### The door code (gate 13)

A guest whose GPS cannot place them types the code on the host’s screen. The
code changes every 30 seconds, is per event occurrence, and is never returned
by any mobile endpoint: only the host's dashboard Door shows it.

- **When it exists:** `GET /events/:eventId` carries `doorCode: { available }`,
  true while the door is open (doors, start − 90 min, to the end), the event is
  published and the code is not paused. Never the code.
- **When to offer it:** a refusal of `POST /events/:eventId/checkin` with
  `reasonCode: DOOR_CODE_OFFERED`: an `OUT_OF_RANGE` within 1 km of the fence,
  or a fix over 150 m accuracy (now recorded as `weak_fix`), while the code is
  live. The server decides; the app does no distance maths.
- **The request:** the usual body plus `doorCode` (string, at most 12; lower
  case, spaces and dashes accepted; 8/B, 5/S, 2/Z read as one) and
  `deviceInfo.gpsAccuracy` (required with a code), optionally
  `deviceInfo.mocked`. Every other gate runs first, unchanged.
- **The answers, in order** (`errorCode`, status, sentence):

| `errorCode` | Status | Sentence |
|---|---|---|
| `DOOR_CODE_PAUSED` | 400 | The door code is paused. Ask the host. |
| `DOOR_CODE_LOCKED` | 429 | Too many tries. Try again at 10:52 PM, or step outside and use GPS. (5 wrong in 10 minutes; the time is on the event's clock) |
| `DOOR_CODE_LOCKED` | 429 | Too many tries tonight. Step outside and use GPS. (10 wrong in the night, or removed from the room by the host) |
| `DOOR_CODE_FAR` | 400 | You need to be at the venue to use the door code. (no accuracy, over 1000 m, a mocked fix, or more than 1 km short) |
| `DOOR_CODE_CHANGED` | 400 | That code just changed. Read the new one on the host’s screen. (not counted as a guess) |
| `DOOR_CODE_WRONG` | 400 | That code didn’t match. Check the host’s screen; it may have just changed. |
| `DOOR_CODE_UNAVAILABLE` | 503 | The door code isn’t available right now. Try GPS. (the counters cannot be read; GPS is unaffected) |

A valid code checks in exactly as GPS does, same response; the row records
`method: door_code`. An App Review account at a `review_demo` event ignores the
code (`method: review`). Wrong codes count per person and per event; 30 wrong
in 10 minutes with more wrong than right pauses the code for 10 minutes and
tells the host's Door.

### A venue day's id is not an event's

A venue's live room hangs off a hidden `events` row (`kind = venue_day`,
docs/VENUES.md). Its id is **not an event** to `GET /events/:eventId`, RSVP,
favourite, interest, the Lobby, the room preview, rating or the plain
check-in: each answers `404` as for an unknown id. Go Live is its one door. The
room's own routes — `GET /events/:venueDayId/checkins`, `/matches`,
`/matches/likes`, `/matches/preferences`, `/waves`, `/presence`,
`/checkout`, `/chat` — work with it, for somebody live there now.

---

## Tickets (SCRUM-1011)

Behind the server's `TICKETING` flag, off by default: with it off every route
below is a 404 and `GET /events/:eventId` has `ticketing: null`. The shared
contract is `.context/plans/ticketing-api-contract.md` (v1 + §8 v1.1). Money is
integer minor units plus an ISO currency. Payment happens on the hosted pay
page, never in the app, and only Razorpay's signed webhook marks an order paid.

### GET /events/:eventId — `ticketing`

`null`, or:

- `{ mode: "external", externalUrl, externalSite }` — `externalSite` is the
  link's own hostname with `www.` stripped, derived on the server from
  `externalUrl`, never stored or sent separately.
- `{ mode: "native", currency, fromMinor, feesAbsorbed, refundPolicy, types, mine }` —
  `types` sorted by position, never a hidden or a free (`priceMinor: 0`) type;
  each has `status` (`on_sale` · `sold_out` · `not_started` · `ended`) and
  `remaining` only while on sale with 20 or fewer left. `mine` is
  `{ ticketCount, orderIds }` for the viewer's paid orders, else `null`.

### POST /events/:eventId/ticket-quote · POST /events/:eventId/ticket-orders

Body `{ lines: [{ typeId, quantity }] }` (1–20 lines). The quote holds nothing:

```json
{ "currency": "INR", "subtotalMinor": 99800, "bookingFeeMinor": 8382, "totalMinor": 108182, "taxLabel": "GST",
  "feeParts": { "serviceMinor": 4990, "taxMinor": 898, "processingMinor": 2494 },
  "lines": [{ "typeId": "…", "quantity": 2, "unitMinor": 49900 }] }
```

With fees absorbed, `bookingFeeMinor` is 0 and `feeParts` is absent. An order
holds the seats for 10 minutes and answers 201
`{ orderId, status: "pending", totalMinor, currency, holdExpiresAt, payUrl }`;
`payUrl` is `<PAY_BASE_URL>/pay/o/<orderId>?t=<token>`, the token signed,
15 minutes, bound to the order and its buyer. Treat it as opaque.

First the RSVP's door, with exactly the answers `POST /events/:eventId/rsvp`
gives: 404 for a draft or a stranger's private event, 403 `AGE_RESTRICTED`
(`reasonCode` `AGE_RESTRICTED` / `AGE_UNKNOWN`) under the event's minimum age or
for an account known to be under 18,
403 `FORBIDDEN` + `PROFILE_INCOMPLETE` for an account not set up: whoever may
not say "going" may not buy their way in. Then refusals are 409 with the code in
`errorCode`: `sold_out`, `not_on_sale`, `over_order_limit`, `over_buyer_limit`
(10 seats a buyer an event, held, paid and refunded by themselves together), `unknown_ticket_type`,
`private` (someone the door lets in, such as its organizer), `age` (backstop);
orders also `too_many_holds` and `busy` (`retryAfter: 1`, retry at most twice). 503: Razorpay cannot take the payment (the
hold is given back). Limits: quote 60/min a user and 240/min a network; order
10/min a user and 30/min a network.

### GET /ticket-orders/:orderId · DELETE /ticket-orders/:orderId

Buyer only; anyone else's is the same 404.
`{ orderId, eventId, status, holdExpiresAt, totalMinor, currency, paymentFailed, refund, refundOffer, tickets }` —
`tickets` empty unless `paid`; `paymentFailed` is the latest checkout
attempt's failure (Razorpay `payment.failed`), cleared when the pay page starts
another. DELETE lets a pending hold go (204, `cancelled`); 409 `not_pending`
otherwise.

`refund` (SCRUM-1113) is `null`, or
`{ state: "started" | "refunded", amountMinor, currency, requestedAt, refundedAt }`
whoever asked for it. `refundOffer` is `null`, or
`{ amountMinor, bookingFeeMinor, currency, until }`: what the buyer gets back if
they ask now, the booking fee that is kept (0 when the organizer absorbed the
fees), and the last moment to ask. Show these amounts; never compute them.

### POST /ticket-orders/:orderId/refund-request

The buyer refunds their own order, automatically, inside the event's
`refundPolicy` window (`until_7d` / `until_24h` before its start as it is now).
No body. The whole order, the full ticket price. 200 with the order (as GET,
its `refund` set) plus `message` to show as it is. `refund.state` is `started`
while Razorpay has not confirmed it (the server retries a failure) and
`refunded` after; asking again is the same 200. While it is `started` the
tickets stay on `GET /me/tickets` but neither the door nor check-in takes them;
once `refunded` they, and the RSVP, are gone.

409 with the code in `errorCode`: `refund_policy_none`, `refund_window_closed`,
`ticket_used` (a ticket of it was let in; the host can still refund),
`payout_released`, `event_canceled` (that refund is the full one), `not_paid`.
404 for anyone but the buyer. 503 while payments are not set up. 10/min a user.

### GET /me/tickets?eventId=

Tickets of my paid orders, newest event first, not paginated:
`{ ticketId, orderId, eventId, typeName, doorCode, qrPayload, redeemedAt, event: { id, title, startsAt, endsAt, timezone, venueName, coverUrl }, refund, refundOffer }`.
`refund` and `refundOffer` are the ticket's order's (above), the whole order's
amounts on each of its tickets. `qrPayload` is `<ticketId>.<mac>`, derived on the server, never stored.

### RSVP on a ticketed event

`POST` and `DELETE /events/:eventId/rsvp` answer 409 `tickets_required` on a
native ticketed event while `TICKETING` is on: the paid order writes the RSVP
`going`, a full refund removes it.

### The pay page and the webhook

`/pay/o/:orderId?t=` (the admin app; `pay.blendn.app` once its DNS exists)
draws the order and the hold's clock and opens Razorpay Standard Checkout; it
polls `/pay/o/:orderId/status?t=` until the webhook has marked the order paid,
then offers `blendn://ticket/<orderId>`. No indexing, no referrer, no caching.
`POST /api/webhooks/razorpay` settles `payment.captured` / `order.paid` for a
ticket order (amount and currency must equal `total_minor`), re-seats a late
payment only if a hold for it would be granted now (every gate: the RSVP's
door, buyer standing, event still selling, sale window, minimum age, capacity,
the seat cap) and otherwise refunds it in full, records `refund.processed` for a refund it asked for,
and marks `payment.failed`. Buyer terms of sale: `/terms/tickets` (draft).

## Venues — the Hotspots feed

### GET /venues

The venue-shaped twin of `GET /events`. The Pulse answers *what is on*; Hotspots
answers *where is worth going*, and one screen switches between them — so this
takes the **same** `page`, `limit`, `search`, `city`, `lat`, `lon` and `radius`
vocabulary, meaning exactly what it means there.

```json
{ "success": true, "data": { "venues": [{
  "id": "…", "name": "The Humming Tree", "address": "12 Indiranagar",
  "city": "Bengaluru", "latitude": 12.97, "longitude": 77.59,
  "capacity": 300,
  "venueType": "live_music_venue", "venueTypeLabel": "Live music venue",
  "area": "Indiranagar", "areaSlug": "indiranagar",
  "tonight": { "opensAt": "18:00", "closesAt": "01:00" },
  "floors": 3,
  "distance": 1.4,
  "upcomingEventCount": 2,
  "liveNow": "quiet",
  "tier": "open",
  "nextEvent": {
    "id": "…", "title": "Friday session", "slug": "friday-session",
    "coverImageUrl": "https://…", "startTime": "…", "endTime": "…",
    "timezone": "America/New_York"
  }
}], "pagination": { "…": "…" } } }
```

| Parameter | Notes |
|---|---|
| `search` | Matches name, address, city **and area** (the neighbourhood), so "Indiranagar" finds its venues |
| `city` | Exact, case-insensitive. Venues with no city are unreachable this way, as with events |
| `lat` + `lon` | Enables `sortBy=distance` and populates `distance`. **Does not filter** |
| `radius` | km. **No default.** Only bites when you send it |
| `bbox` | The map's view, as on `GET /events`: `minLon,minLat,maxLon,maxLat`. Only venues inside it; `pagination.totalCount` is how many are. Never with `radius` (400) |
| `venueType` | One of the 35 slugs, or a comma list (`pub_bar,brewery`): a venue of any of them. An unknown slug is a 400. `venueTypes` is the same filter under its plural name; send both and a venue of either matches |
| `area` | A neighbourhood by `areaSlug` (`koramangala-1st-block`). A venue with no area is in none |
| `area` / `areaSlug` (on every item) | The neighbourhood a person would name, from Overture's own division polygons (`scripts/places/areas.sql`, set by `scripts/backfill-venue-areas.ts`); both `null` when unknown, never guessed: fall back to the address or city. The list of areas is `GET /venues/summary` |
| `tonight` (on every item) | `{ opensAt, closesAt }` (`HH:MM`, wall clock in the venue's own timezone) from `venues.hours` for the weekday of the venue's current day, or `null` when no hours are given for it. A close at or before the open runs past midnight. A day with two openings answers with the later one (the dashboard writes one a day, SCRUM-1154). `null` until the venue's owner sets its hours |
| `sortBy` | `name` (default) or `distance` |
| `tier` (on every item) | `live`, `open` or `quiet`: the tier `order=live` ranks by, computed by the same rule whatever the order — `live` if `liveNow` is not `quiet`; `open` if open tonight (hours for the venue's current day, or its next public event starts before that day ends); else `quiet`. Under `order=live` it is read from the sets that ordered the page, so it can never disagree with the order; a caller whose `liveNow` is null is never shown `live` |
| `order` | `live`: three tiers — **live now** (`liveNow` not `quiet`), then **open tonight** (`venues.hours` has a row for the weekday of the venue's current day, or a public event starts before that day ends), then the rest. Each tier is in the chosen sort with the id as tiebreak, so pages never repeat or skip a venue; read until the first quiet venue and nothing open tonight is lost. A caller who may not go live (`liveNow` null) gets the last two tiers. The response echoes `pagination.order: "live"` when applied; without it the server did not honour the order. A venue can change tier (somebody goes live) between two page requests, so **de-duplicate by venue `id` across pages** |

`floors` is the 3D map's height override for the venue's building, set by its
owner or an admin on the dashboard (1–200): draw it `floors × 3.2` m tall,
the rule our building tiles are baked with (scripts/map-buildings). `null` means
the map's own height. The same field is on `GET /venues/:venueId`.

60 a minute per person, then 429 — every row carries a live count, as on the
venue page.

**Active venues only.** `archived` is how a venue is retired without deleting
the events that happened in it, so it never appears in discovery.

**A venue a real event has taken over is not listed** (plan v2 step 2). From an
hour before an event at it starts until that event ends, the place is the
event's: the venue is left out of this list (and its `totalCount`), Go Live
there answers `EVENT_LIVE_HERE`, and the event's card on `GET /events` names the
venue (`venue`). The event must be published, public and not deleted; its link
not `disputed` (an unset link is a link); linked by a `confirmed` link, or with
its area at the venue; judged per day of a multi-day run (D-2), so the nights
between days hide nothing; and one the caller may attend (D-3), so a 21+ night
does not hide its venue from a 19-year-old. A venue's own Go Live day never
hides it (F3). One rule, `lib/venue-visibility.ts`, for this list, the venue
page and the door.

**A claimed venue its owner took off Blendn is not listed** (D-13, step 18).
The venue's owner (or an admin) can switch "Open on Blendn" off on the
dashboard; the venue then leaves this list, and so Places and the home map. Its
events are untouched: they stay on `GET /events` and still name the venue. An
unclaimed venue is always listed. `GET /venues/:id` and Go Live are unchanged.

**`liveNow` is a bucket, never a number** — `quiet` (fewer than 5, none
included), `5-9`, `10-19` or `20+`: the same figure as `live.liveNow` on
`GET /venues/:venueId` (both count through `liveGuestIds`: distinct guests,
never staff), read at most once a minute per venue and slow to fall (D-19,
F14). You are left out only when the figure counted you, so going live or
leaving inside the minute moves nothing you see. **`null`** for a caller the
venue page would refuse — not onboarded, or no known adult age — and the app
hides the chip.

**Order** is by name, then id (or distance, then id): two venues with one name
keep one order, so a page boundary between them never repeats or skips one.
A venue taken over between your page reads shifts the offsets (a venue may be
skipped, none repeated); dedupe by `id` regardless.

**The card image comes from the next event.** `venues` has no image column.
Rather than a wall of grey cards or an invented placeholder, each venue carries
the soonest public event it is hosting — which supplies the artwork and doubles
as the reason to tap. Nothing upcoming returns `nextEvent: null` and
`upcomingEventCount: 0`, so no card claims something is happening when nothing
is; draw the type-based fallback.

**`upcomingEventCount` and `nextEvent` are one question asked once.** Same
filter object, so a card cannot say "3 upcoming" and then headline an event that
is not one of them. An event whose link the venue disputed is in neither: the
owner said it is not theirs.

**The age gate applies here too.** `nextEvent` is a real event shown to a real
person, so it passes the same `min_age` rule as the browse query — otherwise the
18+ event the feed correctly hides reappears, title and cover art intact, as the
headline of a venue card. An **unknown** age hides nothing, matching `GET /events`.

`distance` is kilometres, or `null` when either side has no fix — not `0`, which
a client would render as "here".

**No "most going on" sort, yet.** That is the ordering Hotspots actually wants,
and it is absent rather than faked: Prisma's `orderBy: { events: { _count } }`
counts *every* related row, so it would rank by an all-time total including
cancelled drafts — a different number from the one on the card. Ranking the page
you were handed is not ranking the set, and the difference shows the moment
there is a second page. Needs raw SQL.

### GET /venues/summary

Counts of places, never of people, for the Places screen: `?city=` (optional;
`lat` and `lon` are accepted and ignored).

```json
{ "success": true, "data": {
  "total": 1513, "liveCount": 4, "openTonightCount": 61,
  "types": [{ "venueType": "pub_bar", "label": "Pub or bar", "count": 640 }],
  "areas": [{ "slug": "indiranagar", "name": "Indiranagar", "count": 36, "liveCount": 1,
              "typeMix": ["pub_bar", "cafe", "restaurant", "brewery"] }]
} }
```

It counts exactly the venues `GET /venues` lists for you in that city (active,
not deleted, not taken off Blendn by its owner, not taken over by an event for
your age), so `total` is the list's `totalCount`. `liveCount` and
`openTonightCount` are venues, by the list's own reads (`liveNow` not `quiet`;
tier `open`), and `liveCount` is 0 for a caller who may not go live (their
`liveNow` is null). `types` is most first; an unclassified venue is in `total`
only. `areas` is live venues first, then places, at most 100; a venue with no
area is in none. The type and area split is one grouped query; the answer is
kept 60 s per city (and per your age and whether you may go live). 60 a minute
per person, then 429.

### GET /venues/:venueId

One venue, as the Go Live screen needs it. 404 for an unknown, archived or
deleted venue; 403 `FORBIDDEN` (`reasonCode` `PROFILE_INCOMPLETE`) for a profile not onboarded, `AGE_RESTRICTED`
(`reasonCode` `AGE_UNKNOWN` when no age is on file, `AGE_RESTRICTED` for an account known to be under 18) for one without a known adult age (as at its door). 60 a minute per person, then
429.

```json
{ "success": true, "data": {
  "venue": { "id": "…", "name": "The Humming Tree", "address": "…", "city": "Bengaluru",
             "latitude": 12.97, "longitude": 77.64,
             "venueType": "live_music_venue", "venueTypeLabel": "Live music venue",
             "floors": null, "claimed": false,
             "capacity": 300, "dayResetHour": 6, "timezone": "Asia/Kolkata",
             "hours": [{ "day": 5, "open": "17:00", "close": "01:00" }],
             "description": null, "amenities": ["Live Music", "Outdoor Seating"],
             "upcoming": [{ "id": "…", "title": "Friday session", "slug": "…", "coverImageUrl": null,
                            "startTime": "…", "endTime": "…", "timezone": "Asia/Kolkata" }],
             "upcomingTotal": 12, "upcomingNextCursor": "eyJ0Ijoi…" },
  "live": { "open": true, "closedReason": null, "eventId": null,
            "liveNow": "quiet",
            "youAreLive": true, "expiresAt": "2026-10-02T21:20:00.000Z", "stay": false, "stayUntil": null,
            "venueDayId": "…", "chatGroupId": "…" },
  "tonight": { "id": "…", "title": "Friday session", "slug": "…", "coverImageUrl": null,
               "startTime": "…", "endTime": "…", "timezone": "Asia/Kolkata" },
  "claim": { "url": "https://dashboard.blendn.app/claim/venue/…" }
} }
```

| Field | Meaning |
|---|---|
| `live.open` | Whether going live here would be accepted now, the fence aside |
| `live.closedReason` | `event_live_here` (a real event has the venue: check in to `live.eventId`) or `no_check_in_area` (nobody drew this venue's area — judged against the same area as the door: today's copy once anybody went live) |
| `live.liveNow` | `quiet` (fewer than 5, none included), `5-9`, `10-19` or `20+`. **Never a number** (D-19, D-x2): a count that moved from 4 to 5 as you watched would tell you somebody just walked in. Guests only (not the venue's staff), never counting you, read at most once a minute per venue, and slow to fall (it drops a bucket only once one more person would not hold it) |
| `live.youAreLive` … `chatGroupId` | Your own window. Count down from `expiresAt`, never from the tap; open the room by `venueDayId` / `chatGroupId` |
| `live.stayUntil` | The furthest "stay" can carry your window (four hours from the first stay today); null until you chose stay |
| `venue.hours` | Opening hours, `[{ day: 0-6 (Sun-Sat), open: "HH:MM", close: "HH:MM" }]` in the venue's own timezone (a close at or before the open runs past midnight); null until given. Set by the venue's owning organisation or an admin on the dashboard venue page (`setVenueHours`, SCRUM-1154): one opening a day, opening at or after `dayResetHour` and closing by the next `dayResetHour`, never at the time it opens |
| `venue.description`, `venue.amenities` | Free text about the place (null) and amenity names from the shared vocabulary (`[]`) until given |
| `venue.capacity`, `venue.dayResetHour`, `venue.timezone` | The venue's capacity (null if unknown), the local hour its day starts (0-23) and the IANA timezone (`Asia/Kolkata`, `UTC`) that hour is in. Read the two together: the phone derives neither from a time such as `dayEndsAt`, which is wrong across timezones |
| `venue.upcoming` | Its next public events, at most 5, soonest first: the Places card's filter (published, public, not ended, link not disputed by the venue, within your age) — never its own live rooms |
| `venue.claimed` | False: the app may offer "Own this place? Claim it" |
| `claim` | `{ url }` for an unclaimed venue: the public claim page (`/claim/venue/:venueId`) on the dashboard host, built for the environment the app talks to — open it as given. Null once claimed. As `claim` on `GET /events/:eventId` |
| `tonight` | The next public event here before the venue's day resets (06:00 local by default), age-filtered for you, or null. Like each `upcoming` item it carries the event's own IANA `timezone` (`events.timezone`), which can differ from `venue.timezone` |

**Not on it:** the check-in area (no payload draws the boundary), and who is
live. People are the venue day's roster and grid
(`GET /events/:venueDayId/checkins`, `/matches`), which only somebody live
there may read — you see people only while you can be seen.


**`upcoming` is the first five; `upcomingTotal` is all of them** (every event
coming at the venue, whatever the page holds) and `upcomingNextCursor` resumes the
rest (null when `upcoming` is whole). Both are additive, so an installed client
that lists five is unchanged.

### GET /venues/:venueId/upcoming

"See all" for the venue page: every coming event, soonest first, a page at a
time. The same filter and age rule as `upcoming` (published, public, not ended,
link not disputed, within your age; never a venue's own live rooms), the same
gates and 404 as `GET /venues/:venueId`.

```json
{ "success": true, "data": {
  "events": [{ "id": "…", "title": "Friday session", "slug": "…", "coverImageUrl": null,
               "startTime": "…", "endTime": "…", "timezone": "Asia/Kolkata" }],
  "pagination": { "limit": 20, "hasMore": true, "nextCursor": "eyJ0Ijoi…", "totalCount": 12 } } }
```

`?limit=` 1-100 (default 20), `?cursor=` the previous `nextCursor` (not ours: 400).

### POST /venues/:venueId/live

Go Live: be visible at this venue for a window you choose.

```json
{ "latitude": 12.9784, "longitude": 77.6408, "deviceInfo": { "gpsAccuracy": 12 },
  "minutes": 20 }
```

`minutes` is `20`, `45` or `60`; or send `"stay": true` instead — 60 minutes,
then each presence ping **inside** the area carries it on 20 minutes past the
ping, up to four hours from the first time you chose "stay" at this venue
today (choosing it again does not restart the four hours). Anything else is
`400`.

```json
{ "success": true, "data": {
  "venueDayId": "…", "chatGroupId": "…",
  "expiresAt": "2026-10-02T21:20:00.000Z", "stay": false, "stayUntil": null,
  "checkIn": { "id": "…", "status": "checked_in", "checkInTime": "…" },
  "revealSuggestion": false, "intentNeeded": false, "left": []
} }
```

- **No window runs past the venue's reset** (06:00 local by default): a session
  open then ends `expired` there, and tomorrow is a new room with new
  pseudonyms. In the last five minutes before the reset, Go Live opens
  tomorrow's room.
- **Going live again while live extends**, never shortens, and the room is not
  told of an arrival. Going live somewhere else, or checking in to an event,
  ends it as a switch.
- **When it ends** you are checked out (`departed_source = expired`), and the
  venue's room is closed to you at that second — reading, posting, the socket,
  the roster and the grid answer `403 NOT_LIVE` ("You're not live here any
  more. Go live at the venue to join today's room."). Your sockets get
  `live:ended` (docs/SOCKET_EVENTS.md) and leave its rooms. Leave early with
  `POST /events/:venueDayId/checkout`.
- **When a public event at the venue starts** — its link confirmed by the
  venue, or its own area at the venue — everyone live there is checked out
  (`ended`) and pushed once: "An event just started here — tap to check in"
  (`kind: event_update`, `data.eventId`). The words are ours, never the event's.
- `POST /events/:venueDayId/presence` answers `expiresAt` too, and a ping past
  the end answers `{ status: "checked_out", reason: "expired" }`.

| Refusal | When |
|---|---|
| 404 | Unknown, archived or deleted venue, or today's room there was deleted |
| 403 `FORBIDDEN` (`reasonCode` `PROFILE_INCOMPLETE`) / `AGE_RESTRICTED` (`reasonCode` `AGE_UNKNOWN` when no age is on file, `AGE_RESTRICTED` for an account known to be under 18) | Not onboarded / no adult age (an unknown age is refused here) |
| 409 `EVENT_LIVE_HERE` | A public event at this venue (link confirmed, or its own area at the venue) is on, or starts within the hour. The body carries `eventId`: hand off to that event's check-in. Checked before the fence |
| 400 `GPS_TOO_VAGUE` | A fix worse than 150 m (`deviceInfo.gpsAccuracy`): a better fix where you stand, not directions |
| 400 `VALIDATION_FAILED` | `deviceInfo.gpsAccuracy` below 0 (a platform's "no fix"): leave the field out instead. Also on `POST /checkins/inside` |
| 400 `NO_CHECK_IN_AREA` | Nobody has drawn this venue's area: no position fixes it |
| 400 `OUT_OF_RANGE` | A position outside the area — "You're not at ‹venue› yet.", never a distance. Before step 5 this code also covered the two rows above; the event check-in still uses it for all three. A refusal writes nothing: no venue day is made for it |
| 403 `PLUS_REQUIRED` | `stay` where Blendn+ is gated in the venue's city and you hold neither Plus nor a live Night Pass — open the paywall. Asked last, so it only stands where "stay" would otherwise have worked. In a city's launch season "stay" is everyone's (see Blendn+, below) |
| 429 `RATE_LIMITED` | 20 a minute per person; ceilings per address and per venue |

```json
{ "success": false, "error": "Friday session is on here. Check in to it instead.",
  "errorCode": "EVENT_LIVE_HERE", "eventId": "…" }
```

### POST /checkins/inside — which places am I inside

The places whose door would admit you where you stand (SCRUM-704). Light the
disc and dock the pass from this alone: the phone's own "nearest pin within
100 m" disagreed with the doors, which judge the real fence.

```json
{ "latitude": 12.9784, "longitude": 77.6408, "deviceInfo": { "gpsAccuracy": 12 } }
```

```json
{ "success": true, "data": {
  "places": [
    { "kind": "event", "eventId": "…", "venueId": null, "name": "Neon Nights",
      "venueName": "Toit", "startTime": "…", "endTime": "…",
      "going": true, "saved": false, "checkedIn": false },
    { "kind": "venue", "eventId": null, "venueId": "…", "name": "Toit",
      "venueName": null, "startTime": null, "endTime": null,
      "going": false, "saved": false, "checkedIn": false }
  ],
  "total": 2,
  "current": { "eventId": "…", "kind": "event", "venueId": null, "name": "Fandom" }
} }
```

- **Judged as the doors judge:** the event's fence (or a venue's Go Live area,
  today's copy once somebody went live), the accuracy allowance, the event's
  day (a cancelled day or one not yet open is out), onboarding, the age rule,
  a private event's guest list, and a venue a linked event has taken over (the
  event is listed instead). A fix worse than 150 m is inside nothing.
- **Order** — the first is the one the pass docks: an event you're `going` to
  or `saved`; events before venues; the event whose day started first; the
  nearest. At most 10, with `total` ("2 here · Switch").
- **`current`** is the room you're in now, or null. Beside a place that is not
  `checkedIn`, say "Checking in here takes you out of {current.name}." before
  the hold — the switch is never silent (SCRUM-635).
- **A venue never carries an `eventId`**: its door is Go Live by `venueId`, and
  `checkedIn` is true there when your live day is at that venue.
- **No distance**, ever: a venue's area is shown to nobody. POST so the
  position never sits in a logged URL. 20 a minute per person (`429`).

### One room at a time, and the switch

You are checked in to one place at a time — the database holds it (one open
check-in per person, SCRUM-705), so two doors at once leave exactly one open:
the later one. Checking in somewhere else (an event's door or Go Live) takes
you out of where you were, and both doors now say so: their responses carry
`left`, the rooms the switch took you out of, for the toast "You left {name}."

```json
"left": [{ "eventId": "…", "kind": "event", "name": "Fandom" }]
```

`kind: "venue_day"` is a venue's room, and `name` is the venue's. Empty when
you were in nothing, when you checked in again where you already were, when a
Go Live you had there had already run out, or when it was an earlier day of the
same event (that day is over, and its room is this one). A venue's room also
gets `live:ended { reason: "switched_event" }` on your sockets, as before.

---

## Batch Operations (30 req/min)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/events/checkins/batch` | Batch check-in statuses |
| POST | `/events/interests/batch` | Batch interest statuses |
| POST | `/events/interest-counts/batch` | Batch interest counts |

Body: `{ "eventIds": ["uuid", ...] }` (max 50)

---

## Chat

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/chat/groups` | List user's chat groups |

**Rooms of every kind (step 7).** A room has a kind: an event's room, a Lobby
post's (its author and the askers the author accepted), a crew's (its members
now — see Crews), and a Mix's (see Mixes). The `/chat/groups/:chatGroupId/...` routes take a room of any kind and
admit whoever its owner admits — for a room that is not an event's, a
membership row alone is not enough, and a refusal reads exactly as "not a
member". Every id they send is a handle in that room's own scope (see Room
handles). `GET /chat/groups` lists event rooms in `groups` (each
`kind: "event"`, with its `event`) and crew and Mix rooms in `rooms` — see
below; a Lobby post's room is not listed. A Lobby post gets its room on the
accept that brings its second asker in (`PATCH /board/requests/:id`
`accept`, step 10): the room and a member row for the author and every
accepted asker, under the event room's pseudonyms, in the accept's own
transaction; each later accept adds its asker, and a row somebody left or was
banned from is never put back. **Nobody is seated beside somebody they are kept
apart from** — a block either way, a closed conversation, or otherwise, between
any two people in it: in accept order, such an asker is accepted 1:1 as usual and
silently not seated. A suspended or erased asker is not seated. In a Lobby
post's room, as in every room, the history, live delivery, typing and roster
leave out anybody you closed a conversation with or reported, as they do
anybody in a block (*Who a room's lists leave out*). In a Lobby post's room the roster (`/participants`) lists only the
people its owner admits, an asker in a block with the author is out, writes
stop 12 hours after the event ends (`CHAT_CLOSED`), and a withdrawn or
taken-down post closes the room (404). To block or report somebody there, use
the Lobby's own routes (by post or by ask): the user routes read a Lobby
room's handle as an unknown id. In an event's room the roster (`/participants`) lists the
people **in the room now** — here now at its event, as `hereCount` counts
them (a guest silent for 30 minutes drops off until their next ping) — and its hosts (`admin`, `moderator`) whether or not they are; a member
who checked out or whose window expired is not listed, nor anybody the deck
leaves out (a block, a closed conversation, somebody you reported, a friend).
Its `totalCount` is the people listed, not the headcount: "show online status"
off and those people are counted in `hereCount` and listed nowhere here. In a crew's room people are named by **first
name** (history, live messages, typing, roster, reply push) — they are there
because a friend invited them and they said yes — and a member who leaves or is
removed is out of the room at once, their row kept `left` for the history.

### GET /chat/groups
Lists every **event** room the caller is still a member of: `active` and **`muted`** memberships (a mute silences, it does not banish — the room stays readable and a post is refused with the reason), in `active` and **`locked`** rooms (read-only until the organizer reopens it). Each row carries `membership.status` and the room's `status` so the client can label _Muted_ / _Locked_. Banned and left memberships, and archived rooms, are not listed.

**`rooms`: crews' and Mixes' rooms (step 9).** Beside the paged `groups`, the
response carries `rooms` — the caller's crews' chats and their Mixes' rooms,
each `{ id, kind: "crew" | "blend" | "board_post", name, crewId, blendId, closesAt,
unreadCount, mute, lastMessageAt, lastMessage, membership, status }`, newest
message first, not paged (at most ten crews and a night's few Mixes) — sent
with the first page, and `[]` on later pages. Each is
listed as its door admits the caller now: a crew's while they are in the crew;
a Mix's only while it is open (`closesAt` is its clock — gone from the list
then, sweeper or not) and never to two people a block across it parted.
`lastMessage.user` is named as that room names people: a crewmate's first
name; in a Mix, tonight's pseudonym (a reveal names people on `GET /blends`,
never in the chat). `lastMessage.type` (S-7, additive, on `groups` rows too) is
the message's kind: a crew's "liked … for the crew" line is `system`, so the
preview drops "You:" before it. Own list rather
than more `groups` rows because an installed app reads `event` off every
`groups` row, and these rooms have none. A hidden crew's chat stays listed to
its members — hiding takes a crew off every surface outside it, not its own
chat (C12) — while a Mix with a hidden side is gone for everyone.

**Lobby rooms in `rooms` (Flow 5 C5 · B-A, "Your ride").** A Lobby post's room
(`kind: "board_post"`) is listed to the people it seats — the post's author and
its accepted askers — while the post stands, the caller is not in a block with
its author, and the room is open: it closes with its event's room, a day after
the end (`closesAt`), and an archived room is gone. Banned and left members are
not listed. The row carries `name` (the post's words, clipped), `boardPost:
{ id, eventId, kind, subKind, yours }` (`subKind: "ride"` on an `offer` is "Your
ride" to its author) and `others: { names, count }`: up to three room
pseudonyms of the others seated, the author first, and how many there are in
all ("With Lunar Fox and 2 others"). Never the caller, never somebody in a
block with them, never an asker whose ask no longer stands; no account id, real
name or photo. `lastMessage.user.name` is the sender's pseudonym in that room.
The others are read in one statement for every room on the list. The ride's
place and time are not separate fields: the post's words carry them, as `name`.

**Nothing in a row comes from somebody the room's history hides.** On every
row, `groups` and `rooms` alike, `lastMessage` and `unreadCount` leave out
messages from anybody in a block with you either way, anybody you closed a
conversation with, and anybody you reported — the same filter the room's
history applies (SCRUM-1476) — so such a line is never previewed, named or
counted. Your own messages are never unread. **`unreadCount` stops at 10** on
every row (SCRUM-1223): the app says "9+" above 9, and a capped count reads at
most ten rows a room however long its history, a room with a read marker only
after it. Reading a room's newest page
(`GET /chat/groups/:chatGroupId/messages` without `before`) marks it read, as
`GET /events/:eventId/chat` does for an event's room. On `rooms`, `lastMessageAt` is the time of the newest message you can
see, and the list is ordered by it. (A `groups` row's `lastMessageAt`, and the
paging order, are still the room's own last message.)

**An advert counts as nothing in the list** (SCRUM-624/625/924): a sponsored send (`metadata.sponsored_message_id`, a
sponsored poll, or the `sponsored` type) is never `lastMessage`, never in `unreadCount`, and never moves a room's
`lastMessageAt` or its place in the paging order.

### POST /message-requests
**`message` is required.** A request with no message is indistinguishable from a
like with a reveal stapled to it, and the two are separate actions:

| | Like | Connect (message request) |
|---|---|---|
| Who learns | nobody, unless mutual | the recipient, immediately |
| Identity | stays pseudonymous | **sends `sender.name` and `sender.image`** |
| Conversation | opens on mutual, pseudonymous | opens on accept, real names |

The reveal is deliberate, not a leak: the anonymity exists to stop people being
*identified*, not to let people send unsolicited messages without
accountability. Anonymous plus unsolicited is the harassment shape. It is also
what makes the recipient's decision possible — "Someone wants to connect" is a
coin flip.

**Limits.** 20 requests per sender per day (`429`), on top of the per-minute
limit. An account under 24 hours old sends **3 a day**. And **at most 10
unanswered at once**: requests from the last 7 days that were not accepted (a
decline and a block are never told, so they hold a slot as a pending one does),
plus the silent `201`s below, so the cap cannot tell those apart either. Each
answers as every rate limit does: `429`, `errorCode: "RATE_LIMITED"`,
`retryAfter` and `Retry-After`. All three are checked before the recipient is
read, so a refusal says nothing about them (SCRUM-1050). The `message` goes through the deterministic text check (keyword and
contact details); a hit is `400` `VALIDATION_FAILED` with `reasonCode:
"TEXT_NOT_ALLOWED"` and `field: "message"`, its `error` a sentence to show as
is. Nothing is stored or sent.

Guards, in order: rate limit, self-send, recipient exists **and is listed** (`show_online` on; off answers `404 User not found`, by handle or id, as for an id nobody has: SCRUM-904), blocks either way,
`haveSharedAnEvent` (the same `404 User not found` too, so an
id never says whether its owner was at one of your events; it was a `400`,
SCRUM-1050), existing request, existing conversation. A pair that left each
other (an unmatch) has a conversation, so it is that last guard: to anybody
the room keeps a stranger the synthetic `201` with nothing written (a 404 on
one handle named the person from another room, SCRUM-1476), and to a caller
who can see who this is `404 User not found`, never the `409`, so the refusal
never says "this person ended it". And
`@@unique([sender_id, recipient_id])` means **one request per pair for all
time** — decline it and that person can never send another.

**A pending request names its sender to its recipient** beyond the request list too: `GET /users/:userId` answers them with the sender's identified profile and `connection.request: "received"`, so the profile offers Accept/Decline (SCRUM-975). Never the recipient to the sender; a block or a decline ends it; and not while a pseudonymous conversation between the two still holds (that chat's id would tie the name to its pseudonym). Until the request is accepted, a sender named only by it has no `bio` on `GET /users/:userId` and no `profile.bio` or `profile.orientations` on `GET /profiles/:userId` (owner ruling A-32); a friend who also asked keeps both.

**The last two refusals are said only to someone who can see who this is**
(SCRUM-371). An existing request or conversation is a fact about the pair, and a
room handle hides the pair: a friend DM would otherwise answer 409 and pick the
friend out of a roster. To a caller for whom `identityVisible` is false they
answer `201` with the created-request shape and a fresh id, write nothing and
notify nobody. The 409s are unchanged for everyone else — the app can read the
same facts from `GET /users/:userId`'s `connection`.

**A request across the recipient's own report** (they reported its sender) is the
ordinary `201`, and is kept as one already declined: the recipient gets no push,
no bell row and no entry in their pending list or badge.
To its sender it is a request like any other from then on (SCRUM-1630).

### GET /message-requests: where you met (`metIn`)

Each request carries `metIn: { kind: "event" | "venue_day", name } | { kind: "board_post", name, subKind, yours } | null`, for
the Requests row's "Met in the room at …" (Flow 5 · B-A). A request records the
room of the handle it was sent by (`message_requests.met_in_event_id`), and only when
the two shared that room by `haveSharedAnEvent`'s rule for that one room (a
venue day: windows that overlapped). A handle that travelled, or a request
allowed by another room they shared, records nothing.

- `name` is what a page calls the room: the event's title, or a venue day's
  venue name (never the stored "Venue day · …" title).
- Nothing else about the room: no event id, no handle, and never the sender's
  pseudonym in it. The request already names its sender; `metIn` does not tie
  that name to a room name.
- `null` for a raw id, a request from before the column, and a room that is
  deleted (`ON DELETE SET NULL`), soft-deleted or hidden (`draft`).
- Recipient only. The create response does not echo it, and no host or
  dashboard surface reads it.

**From a Lobby room (Flow 5 C5, "Met in the Lobby · Your ride").** A Lobby
(board post) room's handle names nobody outside its room, except here: `POST
/message-requests` takes one back while that room seats **both** the sender and
the person named — the post's author or an accepted asker, a member not banned
or gone, the post standing, the room not over (its event's room closes a day
after the end). Then the shared room stands in for a shared check-in, and the
request records the room (`met_in_room_id`). Otherwise the handle is answered
as nobody (404 "User not found"), as a forged one is. The list then says
`metIn: { kind: "board_post", name, subKind, yours }`: `name` the night's name
as above, `subKind` what the post is about (`ride`, `spots`, `ticket`, `buddy`
or null), `yours` whether the reader wrote the post ("Your ride"). Never the
room's or the post's id, a handle or a pseudonym. `null` once the post is
withdrawn or taken down or its event is gone or hidden; erased with the
sender's account, like `met_in_event_id`. An app that knows only `event` and
`venue_day` shows no line for it.

### Lists are paged (SCRUM-760)

Every list a person accumulates is a **cursor page with a total**, so a person
with thousands of friends or a busy inbox never costs a full read, and the app
never needs to hold the whole list:

| Route | Page size for a client that pages (default; 1-100) | Without `limit` or `cursor` (installed builds) | Rows |
|---|---|---|---|
| `GET /conversations` | 50 | up to 200 | `conversations` |
| `GET /friends` | 100 | up to 200 | `friends` (and `count`, the whole list) |
| `GET /friends/requests` | 50 each | up to 200 each | `incoming`, `outgoing` |
| `GET /users/blocked` | 100 | up to 200 | `users` |
| `GET /events/:eventId/board` | 100 | 100 (the same) | `posts` (it was cut at 100 with no way to the rest) |
| `GET /crews` | 50 | up to 200 | `invites` (of the newest 200 open ones), with `invitesPagination` |

**A request with neither `limit` nor `cursor` is a build that cannot page**, and
gets up to **200** (`LEGACY_PAGE`), which is what it always got in practice
without an unbounded read. Anything that names a `limit` or a `cursor` is a
client that pages: it gets the default in the table unless it says otherwise,
1-100. So a new client **must send `limit` on its first page**, or it is given
the 200 and a `pagination.limit` of 200; a cursor with no `limit` is the
default. `pagination.limit` always says what this page was sized to, and
`hasMore` / `nextCursor` say whether 200 was enough. The Lobby has no legacy
page.

`?limit=` (1-100) and `?cursor=` (the previous page's `pagination.nextCursor`,
opaque). The answer carries `pagination: { limit, hasMore, nextCursor,
totalCount }`; `totalCount` is the whole list whatever page this is, and
`nextCursor` is null on the last. A cursor that is not one of ours is `400`.
`GET /friends/requests` has two lists, so its `pagination` is `{ incoming,
outgoing }`, each as above; ask for one alone with `?list=incoming` (or
`outgoing`) plus `cursor`, and only that array comes back (a cursor without
`list` is 400). The order is newest first and total: rows sharing an instant
(a bulk insert) are neither repeated nor lost at a page edge. In the inbox a
conversation with nothing said yet leads, as before, and each row's
`lastMessage` is the newest message the thread would show (a hidden or
moderated one never previews). All of it is additive.

**`GET /friends?q=`** keeps the friends a word of whose name starts with `q`,
case-insensitively (1-40 characters, trimmed; longer is `400`; blank is no
filter). It is `GET /events/:eventId/friends-here`'s rule over the name a friend
card shows (the profile's, else the account's), and it combines with `limit` and
`cursor`: `count` and `pagination.totalCount` are then the filtered total. `%`
and `_` are letters, not wildcards. Friends only, as ever: this searches your
own list, and nobody else can be looked up.

**`GET /crews` pages its invites**: `invites` are the newest 200 open invites an
accept would take, a page at a time (`?limit=`, default 50; `?cursor=`, from
`invitesPagination.nextCursor`), newest first with the invite id breaking ties.
`invitesPagination` is `{ limit, hasMore, nextCursor, totalCount }`, and
`totalCount` is the invites in that cap, the ones listed, so the number never
exceeds what paging shows. An installed build, with neither `limit` nor `cursor`,
gets up to 200 as before. `crews` is not paged.

**The Going lists page by page number or by cursor** (`GET /me/rsvps`,
`GET /users/:userId/favorites`, `GET /me/attendance`). `?page=` and `?limit=` mean
what they always did (a response with `page` is the old block, `totalPages` and
all) and now also carry `nextCursor`; `?cursor=` (the previous
`pagination.nextCursor`, opaque) pages by keyset instead, answering
`pagination: { limit, hasMore, nextCursor, totalCount }`. The order is total, so
a page edge neither repeats nor loses a row that shares an instant: RSVPs by
start time then RSVP id, saves newest first then id, nights newest first then
event id. A cursor that is not ours, or does not name a row id, is `400`. With
none of `page`, `limit` and `cursor` (an installed build), up to 200. Where
Blendn+ gates `/me/attendance`, the cursor pages the free nights (those still
running and the latest 3 ended) and stops at them (`lockedCount`, `totalCount`
as before).

### GET /conversations
Each conversation carries **`fromMatch`** — it opened from a mutual like rather
than from an accepted message request.

It has to be a server field. The payload carries the *resolved* name and
`theyRevealed`, and `mayShowRealName` returns `true` for **both** a
never-pseudonymous conversation and a revealed match, so `theyRevealed` cannot
tell them apart. Anything built on it would greet every accepted message request
as a new match. Derived from `user1_pseudonym`/`user2_pseudonym`; the pseudonyms
themselves are never sent.

Each conversation (list row and `GET /conversations/:id`) also carries
**`pseudonymous`** — whether there is anything left to reveal. It is `false` for
a conversation from an accepted message request, which has real names from the
moment it exists because the request was the crossing. The app used to infer
this from the reveal fields being *absent*, and the routes always sent them, so
an accepted request drew the match header — "You can see their name. They can't
see yours." — and a reveal button the server refuses with 400.

### GET /events/:eventId/chat
The response carries a **`write`** block:

```json
{ "allowed": false, "reason": "window_closed",
  "message": "This chat has closed. Event chats stay open for 24 hours after the event ends.",
  "closesAt": "2026-08-17T22:00:00Z", "eventEndedAt": "2026-08-16T22:00:00Z" }
```

`reason` is one of `locked | archived | window_closed | not_open_yet | hidden |
not_live | muted | banned | left`, or `null` when writing is allowed; `message` is null
when allowed and for `muted`, `banned` and `left`. The composer used to guess: every refusal came
back as a single `NOT_CHECKED_IN` covering several unrelated situations, so the
app either showed the wrong reason or let someone type a paragraph and then threw
it away. `closesAt` lets the room show an honest countdown.

**`mutedBy`** (additive) says who muted you, while `reason` is `muted` and only
then: `auto` (the room's filter), `host`
(a person running the event, from the dashboard) or `staff` (Blend'n). It is
one word, never an id or a name. It is absent when nobody can be named (the
muter's account is gone), and on a server older than this field: treat an
absent or unknown value as muted, by nobody named. `GET
/chat/groups/:chatGroupId/messages` carries it in its `write` too, and a 403
`USER_MUTED` on a send or a reaction carries it beside `error`, whose sentence
follows the same word:

| `mutedBy` | `error` |
|---|---|
| `host` | The host has muted you in this room. |
| `auto` | You are muted in this room. Your messages have been flagged for policy violations. |
| `staff`, or absent | You are muted in this room. |

**`status`** (S-12, additive) is the room's own state, `active`, `locked`
(the organizer's lock) or `archived`, the same for everybody in it. Read the lock from it,
not from `write.reason`: that is the caller's own answer, and names their
mute or ban before a lock.

**Who the room is for (D-064, SCRUM-1545).** An event's room admits somebody
who **checked in at that event** (open or checked out, its point kept or
forgotten, any night of a run, by GPS or the host's door code) and the people
**running it** (`eventPermissions().canOperate`: the organizing org's owners,
admins and staff, any member of the claimed venue's org, an `app_admin`; the
role is read from the database). Nobody else. Going or saved opens the Lobby
only; it used to open this room from anywhere, which is how a guest wrote in it
at the pilot three hours before reaching the venue. A venue day's room is
unchanged (Go Live is its door), and so is every room that is not an event's.

A member row is **not enough**: the rows an RSVP wrote before are kept, and
refused by every door until their person checks in. Every door answers the
same refusal: the room's read and send here, `GET`/`POST
/chat/groups/:id/messages`, `GET …/participants`, reactions, poll results and
votes, the rejoin (`DELETE …/leave`), and the socket's `join:chat`
(`error { message, code: "FORBIDDEN", reasonCode: "CHECK_IN_REQUIRED", eventId }`):

```json
403 { "success": false, "error": "Check in at the venue to open the room.",
      "errorCode": "FORBIDDEN", "reasonCode": "CHECK_IN_REQUIRED",
      "eventId": "<the event's id>" }
```

`eventId` is the room's event, so a room opened by its link alone
(`blendn://chat/<room id>`) can offer the event (SCRUM-1560). The same refusal
goes to somebody with **no member row** in the room, on every
`/chat/groups/:id/*` door above, the poll routes and the socket, when the
event's own page opens for them (`GET /events/:id` would answer 200: published,
not deleted, not a private event they are not part of, a city open to them, old
enough). They can read the room's id on that page already. Anybody that page
refuses keeps the answer they got before, with no `reasonCode` and no `eventId`:
403 `FORBIDDEN` "You are not a member of this chat group" on the history read,
send, participants and reactions, 403 "You are not in this chatroom" on poll
results, 409 `CONFLICT` `NOT_IN_ROOM` on a vote, 404 on the rejoin, the
socket's plain `FORBIDDEN`; a hidden or closed room stays a 404 where it was
one.

`errorCode` stays `FORBIDDEN` on purpose: installed builds show it as "not in
this room", and an unknown `errorCode` would read as a failed load. Branch on
`reasonCode`. Nothing is written on a refusal: no room for an event that has
none, no member row. Checking in (`POST /events/:eventId/checkin`) writes the
row and opens every door at once; checking out keeps it. Such a row is not in
`GET /chat/groups`, so it has no unread count, and it gets no room push. A host
with no check-in reaches the room from the event, not from that list.
`GET /events/:eventId` says it ahead of time: `chatGroup.checkInRequired` is
true when the room would refuse you, so the page shows the Lobby and "Check in
at the venue to open the room." rather than a Room tab.

**Before the room opens.** The room opens at doors (`start_time` − 90 minutes).
Somebody it admits who asks earlier (a host; a check-in cannot happen before
doors) — `GET` or `POST /events/:eventId/chat` — gets a refusal that says when,
so the app can count down; it writes nothing (no membership):

```json
403 { "success": false, "error": "The room opens when the doors open.",
      "errorCode": "CHAT_CLOSED", "reasonCode": "NOT_OPEN_YET",
      "opensAt": "2026-08-15T18:00:00.000Z", "chatGroupId": "…" }
```

`chatGroupId` is present only if the room row already exists. Anybody else
gets `CHECK_IN_REQUIRED` (no `opensAt`, no `chatGroupId`), so the start of an
event they have no stake in is not readable from here. Read
`reasonCode ?? errorCode`.

**Write access is attendance, not presence.** A check-in at the event (or
running it) is the test, not the member row; checking out does not revoke it.
See `eventRoomAdmits` and `mayWriteToRoom` in `lib/chat-window.ts`.

**Except in a venue's room.** A venue day's room is for the people live in it:
read, write and the socket join answer `403 NOT_LIVE` once your Go Live has
ended, and there is no auto-join — going live is the only way in. It closes at
the venue's reset (`closesAt` is the reset, not a day later).

### GET /chat/groups
A venue's room (a venue day) is listed only while your Go Live there is open;
once it ends the room leaves the list — its last message and counts are not
readable from outside a room you can no longer open. Its row's `event.kind` is
`venue_day` (an event's room says `event`): name it by the row's `name`, which
is the place, not by `event.title` ("Venue day · ‹place› · ‹date›", bookkeeping).
`event.venueId` is the place ("Go live again" opens it). Its `hereCount` and
`memberCount` are **null**: an exact count of a venue's room, moving as people
go live and expire, is the differencing the venue's bucket exists to stop (D-19).

An event's room carries `hereCount`: how many are **in the room now**, the
Room's own number — here now (seen within 30 minutes), attendees, not suspended (`hereNowFor`, the
same figure as `room-preview`, the events list, `GET /events/:id`'s
`stats.hereCount` and the sockets' `hereCount`). Never the room's members: a
member row outlives the check-in (a checkout or an expiry leaves it `active`),
so a count of members was everybody ever in who had not pressed Leave.
`memberCount` is the same number under its old name, for the apps installed
before `hereCount`. `earlierCount` is the people still checked in and not seen
for 30 minutes (null with `hereCount`); `hereConfirmed` is deprecated and equals
`hereCount`. `isCheckedIn` below is the caller's own check-in and does not look
at pings.

Each group carries `isCheckedIn` — the caller is `checked_in` to that event with
no `check_out_time`, so the room is live for them right now. The app lifts those
rooms into The Banter's "Live now" rail and leaves them out of Recent.

It is a server field because the client cannot derive it: it has the room and the
event's times, but "the event is underway" is not "I am there". Someone who never
turned up, or who left an hour ago, has a room whose event is mid-flight.

### GET /chat/groups/:chatGroupId/messages
| Param | Type | Description |
|-------|------|-------------|
| before | uuid | Cursor: message ID to fetch before |
| limit | int | Messages per page (default 50) |

**The shape is the stored row, snake_case** — `created_at`, `is_edited`, `edited_at`, `parent_id`, `client_id`, `deleted_at`, `deleted_by`, `moderation_status`, plus `moderation_hidden`, `user`, `reactions` (tallies), `parent_message` (`{ id, type, metadata, content, user: { id, name } }` or null) and `_count.replies`. It is not the camelCase message of `GET /events/:eventId/chat`; `pagination` is `{ hasMore, nextCursor }`. The response also carries `status` (the room's state) and `write: { allowed, reason, reasonCode, message }` — whether you may send now, for every kind of room (event, crew, Mix, Lobby post), the answer `POST` gives (`reason` is `locked`, `archived`, `window_closed`, `not_open_yet`, `hidden`, `not_live`, `muted`, `banned`, `left` or `not_member`; `reasonCode` equals it; `message` is a sentence for a closed room and null for a mute, ban or leave). `GET /events/:eventId/chat`'s `write` carries `reasonCode` too. In a **crew's** room `user.image` (and the participants' `avatar`, and `userImage` on the socket's `chat:message`) is the member's photo, except for a member who chose to keep themselves anonymous; no other kind of room sends one.

**A sponsored message names its brand (SCRUM-1072).** In this history and in `GET /events/:eventId/chat`, a sponsored send's `metadata` is returned as stored (the event route nulls it on a message moderation hid; this one does not): `sponsored_message_id`, `creative_id`, `sponsor_id`, `media_url` / `media_type` on a photo or a clip, and `sponsor_name`, the brand's name (one line, no control, bidi or zero-width characters, at most 120 characters), when the brand has one and it is the name the running creative was approved under (compared exactly; SCRUM-1540). Otherwise, or with no usable name, the key is absent, never empty: after a rename the app says "Partner" until a creative is approved under the new name. The content keeps its `📣 [Sponsored]` head, which builds that predate the field read to say "Partner" and to keep an advert out of the chat list. The socket's `chat:message` carries the same name as `message.sponsorName`.

**Who may read (SCRUM-205):** an `active`, `muted` or `left` member. A `banned` member gets `403 USER_BANNED` — "The host has removed you from this room." when a person pressed Ban. A ban nobody pressed is the one a suspension leaves behind, and only a restored account can reach this point, so it reads "Your account was restored, but you are not back in this room yet. Check in at the event to rejoin it." Checking in lifts that ban (SCRUM-291). A draft or deleted event's room (or a closed room of any other kind) answers `404 NOT_FOUND`; when the caller has a membership row it also carries `reasonCode: "ROOM_CLOSED"`, `roomKind` and `roomName`, so the app can say what closed. A caller with no membership row gets the bare 404, so a guessed id never learns a name. The same rule (`roomReadDenial`, `lib/chat-window.ts`) governs `GET …/participants`, `GET /events/:eventId/chat` and the socket's `join:chat`; before it, the three GETs served the room to anybody with a membership row, banned included.

### POST /chat/groups/:chatGroupId/messages
```json
{ "content": "string", "type": "text", "parentId": "uuid?", "clientId": "uuid?" }
```
**Words only (R9, SCRUM-626).** A room takes no media: `type` other than `text`, or any `metadata` at all, is `400 VALIDATION_FAILED` with `errors[].message` "Photos can’t be sent in a room". `metadata` was `{ mediaUrl }` (SCRUM-426), and before that a free record an attendee could use to draw a message as a sponsored card; the server's own writers (sponsored messages, broadcasts) still set a message's `metadata` and `type`, and older image messages are still read back as they were. The same rules apply to `POST /events/:eventId/chat`.

**Moderation (pre-emit):** Messages go through a 3-layer pipeline **before** being broadcast to other users:
1. **Spam check** (sync) — burst rate, duplicate, link density → blocks with 429. A resend with a `clientId` that already landed is answered with the first write before this check, on both room write paths, so it never counts toward the burst (SCRUM-1050)
2. **Keyword filter** (sync, <1ms) — slurs/profanity in 9 languages → saves as hidden, returns `moderation_hidden: true`
3. **OpenAI Moderation** (pre-emit, 1s timeout) — AI content analysis → hides before broadcast

If caught before the send returns, response returns `{ moderation_hidden: true, content: null }` and the message is never emitted via socket.
If OpenAI has not answered within 1s, the message is broadcast and moderation falls back to async (socket delete event), except in a busy event room, which waits for the verdict (below).

**While OpenAI is down** (5 consecutive failed calls open a 30 s breaker per server process): a room of 200 or fewer inside, and every room that is not an event's, still delivers the line, and a sweeper re-checks every `unchecked` room message from the last 24 h each minute, hiding or flagging late through the usual actions. A **busy event room (more than 200 inside now) refuses instead**: when the 1 s race has no verdict the route waits for the call in flight (its own 8 s deadline); with still none it deletes the row it just wrote (nothing was emitted) and answers `503 MODERATION_UNAVAILABLE`, `retryAfter: 5` in the body and `Retry-After`, error "This room is busy and messages can’t be checked right now. Try again in a few seconds." With the breaker already open the refusal comes before anything is written. Resend with the same `clientId`. A missing `OPENAI_API_KEY` is not an outage and never refuses.

**Error codes:** `USER_MUTED` (403), `USER_BANNED` (403), `CHAT_LOCKED` (403), `NOT_CHECKED_IN` (403), `LEFT_ROOM` (403), `NOT_LIVE` (403, a venue's room after your Go Live ended), `SPAM_BLOCKED` (429), `MODERATION_UNAVAILABLE` (503, busy event rooms only, above)

**`SPAM_BLOCKED` says when to try again** (SV13): a send refused for a burst (5 in
10 seconds) carries `retryAfter`, whole seconds until the oldest of the five is 10 seconds old (a rolling window: never more than five in any 10 seconds, and a refused try is not counted), in the
body and in `Retry-After`, as a `RATE_LIMITED` 429 does. A message refused for
too many links has none: sending it again would not pass. The same on the event
chat and DM sends (`docs/API.md`, *Direct messages*). `errorCode` is unchanged;
`retryAfter` is optional and an older client ignores it.

**`SPAM_BLOCKED`'s `error` is a sentence for a person, and `reasonCode` says which
rule** (SCRUM-624). A burst is `reasonCode: SPAM_BURST` with "Slow down a moment,
then try again." (the countdown is `retryAfter`; the sentence has no number in it,
so it never goes stale); too many links is `reasonCode: SPAM_LINKS` with "You can
include up to 2 links in one message." The detector's developer text ("Burst rate
exceeded (6 messages in 10s)") now stays in the logs and the audit. Same on the
event chat and DM sends. A client can show `error` as it is.

**Rate limit:** 30 sends a minute per person, across this route and `POST /events/:eventId/chat` together, whichever token or device they send from → `429 RATE_LIMITED` (SCRUM-439).

### Event Chat: POST /events/:eventId/chat
Same moderation pipeline and error codes apply.

### Leaving, muting and reporting a room

| Method | Endpoint | Result |
|--------|----------|--------|
| POST | `/chat/groups/:chatGroupId/leave` | `{ chatGroupId, left: true }` — idempotent |
| DELETE | `/chat/groups/:chatGroupId/leave` | Rejoin → `{ chatGroupId, left: false }` — idempotent |
| POST | `/chat/groups/:chatGroupId/mute` | Body `{ until?: ISO \| null }` → `{ chatGroupId, mute: { muted, until } }` |
| DELETE | `/chat/groups/:chatGroupId/mute` | → `{ chatGroupId, mute: { muted: false, until: null } }` |
| POST | `/chat/groups/:chatGroupId/report` | Body `{ reason, description? }` → 201 `{ reported: true }` |

All five answer one `404 NOT_FOUND` for a malformed id, an unknown room, a draft
or deleted event's room, a room whose owner does not admit you, or a room you
have no membership in (report alone still accepts a room whose event was taken
down). **Reporting a room is an event room's only** — it is filed against the
event — so it answers 404 for a room of any other kind; report its messages one
by one (`POST /messages/:messageId/report`), which works in every room.

**Leaving** marks the membership `left` with `left_at` — kept, not deleted,
because your pseudonym on past messages resolves through it. Until you come
back the room is closed to you: `GET /events/:eventId/chat` answers
`403 LEFT_ROOM` with `chatGroupId` in the body **instead of rejoining you**,
history, roster and polls answer as for a non-member, a post or reaction is
`403 LEFT_ROOM`, the socket join is refused, and no push from the room reaches
you. Your live sockets leave `chat:{id}` and the room gets `chat:memberLeft`.
Opening the room never rejoins you — the Room tab loads it for the event you
are checked in to, so it would undo the leave the moment the tab was shown.
**Two ways back:** checking in to the event again (the check-in clears
`left_at`), or `DELETE …/leave` while the room is open. A person muted by the
organizer when they left comes back muted. The sweeper's `left` (archived room)
and account deletion's keep their old behaviour; only `left_at` marks a choice.

**Muting** is yours and silent: it stops the room's pushes to you — a reply to
you, an organizer's announcement and its bell row — and nothing else. Not the
organizer's mute (`member_status = muted`), which stops a person posting.
Stored in `chat_group_members.notification_preferences` as
`{ muted, muted_until }`; a lapsed `until` reads as not muted. `until` must be
in the future and at most a year away. The state is returned as `mute` by
`GET /events/:eventId/chat` and on each `GET /chat/groups` item.

**Reporting a room** is for what no single message shows. Members only, any
status — somebody who left or was banned may need it most. Stored in
`event_reports` with `chat_group_id`; the admin queue shows it as "Room" and
does not offer Delist.

---

## Private Conversations

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/conversations` | List conversations, newest first, a page at a time: 50, `pagination.nextCursor`, `pagination.totalCount`; see *Lists are paged* |
| POST | `/conversations` | Open a conversation — **requires an accepted request**; a closed pair gets 409 "This conversation was closed and cannot be reopened", as the respond route answers (SCRUM-300) |
| GET | `/conversations/:id` | Get conversation |
| GET | `/conversations/:id/messages` | Get messages |
| POST | `/conversations/:id/messages` | Send message. Words only: see **Words only** below. With somebody deleted, suspended or locked as under 18, `404` "Conversation not found", as for a closed conversation |
| DELETE | `/conversations/:id` | **Leave — closes it for both people, permanently** |

#### Opening a thread, delivery, replies and retries (SCRUM-406, 408, 409, 410)

- **`GET /conversations/:id/messages`** (first page, no `before`) returns `firstUnreadId` and `unreadCount`, answered **before** anything is marked. The app opens at that message with an "Unread messages" divider. The same call then marks the **whole** thread read and delivered, not only the page, so the inbox count clears. Older pages mark nothing.
- **Delivered.** Each of your own messages carries `deliveredAt`: null until the recipient's app has it, which is any of:
  - a socket ack (`private:delivered`);
  - loading this thread;
  - loading the inbox (`GET /conversations`).
  The sender is told over the socket. Delivered is shown whatever the recipient's `read_receipts` setting; read stays gated.
- **Replies.** `POST` takes `replyToId`, which must be a message in the same conversation, otherwise `400`. Every message carries `replyTo: { id, senderName, text, mediaType, unavailable }`. `senderName` resolves through the reveal rules (a pseudonym until revealed). A quote of a hidden message is `unavailable: true` with no text.
- **Retries.** `POST` takes `clientId` (a uuid the app makes per message). A repeat with the same `clientId` returns the first write instead of writing a second; a `clientId` already used in another conversation gets `409`. Both room write paths accept `clientId` the same way.
- **Rate limit.** 30 sends a minute per person → `429 RATE_LIMITED`, counted before the conversation is looked up, so sends refused with `404`/`403`/`400` count too (SCRUM-451). A retry of a send that landed is answered over the limit and does not count.
- **Words only (SCRUM-1165).** `{ "text": "…", "replyToId?": "uuid", "clientId?": "uuid" }`; `text` is required, 1–5000 characters. A send carrying `mediaUrl` (any value, with or without `text`, a `clientId` retry included) is `403 FORBIDDEN` "Photos can’t be sent in messages yet.", a sentence the app shows as it is, and nothing is stored. Photos sent before are still returned in `mediaUrl` and `mediaType` on `GET`, signed (SCRUM-427).

`POST /conversations` does not create a channel out of nothing. It requires an
accepted message request between the two people, or a conversation that already
exists — otherwise `400`. A block in **either** direction makes both this and
sending return as though the other person were not there.

#### What checks a direct message

**Deterministic checks only: keyword, spam, contact details. No model, and that
is a decision rather than a gap.** A model check sends an unreviewed private
message to a third party and, on a hit, turns it into something a human may
read. Nothing here is read by anybody unless the recipient reports it.

Until this landed, a DM was checked by **nothing at all**. `lib/moderation` was
imported by exactly two files and both were group chat — so the one channel
where somebody is alone with a stranger was the one channel nobody was watching,
and `contact-info.ts`'s own docstring names the DM as where the harm it targets
lands.

| Check | What happens |
|---|---|
| **Spam** | Refused, `429 SPAM_BLOCKED`. A flood is the one failure the recipient feels immediately — so it is stopped at the door and the sender is told. Counted per conversation, so messaging ten people is not throttled as flooding one |
| **Keyword** | Stored hidden, never delivered, and the sender is told (`moderation_hidden: true`). Not a silent drop — somebody who thinks a message arrived and gets no reply concludes they were ignored |
| **Contact details** | Flagged and **delivered**. Refusing teaches the sender exactly where the boundary is, and the next attempt is spelled out with nothing behind it |

A hidden message is stored and not sent. It has to be stored:
`moderation_flags.message_id` is a `NOT NULL` foreign key to `chat_messages`, so
a flag against a DM is structurally impossible and the row itself is the only
record a later report can rest on. It is excluded from the recipient's thread,
from the inbox preview, and from the unread count — the last is the one that gets
forgotten, and leaving it in is a badge nobody can clear on a thread with
nothing in it to clear.

**The sender still sees their own hidden message (RC8).** `GET
/conversations/:id/messages` returns it to the sender only, as a removed
message: `moderation_hidden: true`, `text: null`, `mediaUrl: null`,
`replyTo: null`, `isRead: false`, `deliveredAt: null`. `mediaType` is kept so a
withheld photo draws the photo-sized frame. The recipient never receives the
row, and the inbox preview, unread counts, pushes, badge and mark-as-read are
unchanged.

**`private_messages.moderation_status` is NULL for an ordinary message, and NULL
is not "clean".** No model runs here, so there is no clean bill to record;
writing one would store an unchecked message as checked, which is exactly the
defect `G3` describes in the group pipeline.

### Profile photos

Every photo added through `PUT /profiles/:userId` is checked before it is
stored. Three gates, cheapest first:

1. **Ours, and yours.** The URL must point at an object in our bucket under
   `profile/<your-id>/`. Anything else is refused with `not_ours` — upload
   through `POST /uploads/presigned-url` and post back the `publicUrl` you were
   handed. This gate exists because the other two *fetch* the URL, and a field
   the server fetches is an SSRF primitive otherwise.
2. **Not blank** (`too_small`). One metadata call, no download. A solid colour
   or a lens cap compresses to a few KB where a photograph is hundreds.
3. **Not harmful** (`unsafe`). OpenAI omni-moderation, which is free.

What is stored, checked and moderated is a copy of the upload with a key of
its own (SCRUM-425), so `photos` comes back with different URLs from the ones
you sent. Send those back when you reorder or remove. The blank and size gates
are applied to the copy; a file that is not an image is `wrong_type`.

Only URLs not already on your profile are checked, so re-saving is cheap, and
the checks run concurrently.

Moderation **degrades open**: if it cannot run, the upload succeeds and the row
records `checked: false` for a later sweep. A vendor outage must not stop
somebody having a profile picture.

**A photo moderation pulls stays pulled** (SCRUM-479). The check runs after
the response, and a `hide` verdict takes the photo off `photos` (and
`User.image`, and a primary's `blur_photo` with it). The object leaves the
public bucket, so its URL answers 404 for everyone who was already served it.
It is kept privately for its 180 days, per docs/RETENTION.md. A later save that
still lists the URL, or re-sends that `blur_photo`, has it dropped silently. The
rest of the save goes through, so the app should re-read `photos` from the
response.

**It does not verify the photo is of you**, or of a person at all. Moderation
scores harm, not subject matter — a photo of a dog passes.

**`User.image` is a mirror of `photos[0]`**, nothing else. Provider avatars from
Google are no longer taken at signup: an avatar is not a choice, and it had
never been through the checks above. Clearing every photo clears it too.

**`blur_photo` is the blurred copy of `photos[0]`** (SCRUM-476), and what a
viewer who cannot identify you sees instead of your photos (`blurPhoto`). Make
it on the device (40 px wide), upload it like a photo, and send its `publicUrl`
as `blur_photo` — with the photos or after them. It is held to the photo rules
with two differences:

- **Small, not large:** anything over 4 KB is `too_large` — the app's 40 px
  JPEG is 1–2 KB, and a file much bigger is sharp enough to be the photo. There
  is no blank-image floor. It is moderated and recorded like a photo.
- **It never outlives its photo.** A save that changes `photos[0]` without a new
  `blur_photo`, or leaves no photos, clears it; so does moderation pulling the
  primary. A blur sent with no photo on the profile is refused (`no_photo`).

Like `photos`, it comes back as the sealed copy's URL; sending that back
unchanged does not copy it again. `null` clears it.

### Swap names

A conversation opened by a mutual like carries **the same pseudonym the match
card showed**. Identity is a **mutual swap** (identity model, owner 2026-11-11):
nothing shows until both sides have tapped, then both at once — each other's
**first name** and one photo (`otherUser.image`), **in that chat only**. Never
the full name.

| Endpoint | Effect |
|---|---|
| `POST /conversations/:id/reveal` | Tap Swap names → `{ revealed: true, mutual }`. Your tap is the ask: the other side reads `revealRequested: true` |
| `DELETE /conversations/:id/reveal` | Take your tap back while they have not tapped → `{ revealed: false }`; 409 once both have |

On the conversation payloads: `youRevealed` is your tap, `theyRevealed` is true
once you may see their name (both tapped, or never pseudonymous), and
`revealRequested` is "they tapped, you have not". `{ "ask": true }` is gone. A
one-way reveal from before the swap is a pending tap now: it names nobody until
the other side taps. Nobody starts swapped in a match — not even somebody named
in the room (a room reveal no longer carries into its DMs). **An accepted Lobby
ask opens already swapped** (both see first name + photo at once) — only when
both apps showed the copy first: the ask sent `namesOnAccept: true` (`POST
/events/:id/board/:postId/requests`, stored on the ask) and so did the accept
(`PATCH /board/requests/:id { action: "accept", namesOnAccept: true }`). An ask
or accept from an older app opens unswapped; asks accepted before this shipped
stay a swap.

Pushes (no names on the lock screen): a first tap sends `reveal_request` "A
match wants to swap names" — once per conversation, whatever taps and cancels
follow; the swap completing sends `reveal` "Names swapped"
to the one who tapped first. Taking a tap back sends nothing.

A swap never opens the profile (SCRUM-752, and now past the swap too): `GET
/profiles/:id` and `GET /users/:id` answer a match's or a board post's
`otherUser.id` exactly as they answer anyone you may not see — `name:
"Attendee"`, the blurred photo, no bio or photos — and carry no `friend`. A
room-level reveal, a friend who turned on `friends_see_me_in_rooms` and a
conversation that never was pseudonymous still identify as before.

**The other person's id in a match's or a board post's DM is always a handle — swapped or not.** In `GET
/conversations`, `GET /conversations/:id`, `POST /conversations`, a message's
`senderId` / `sender.id` and the `private:*` socket events, the other person of
a match or a board post is an opaque `rh_…` handle scoped to that
conversation (the same one on every one of those surfaces, so a sender still
matches the other person). Your own id is always your real id. A swap does not
change it (first name and photo, this chat only). The handle is accepted by `POST
/users/:id/block`, `POST /users/:id/report`, `POST /conversations` and `POST
/friends/requests` (a swapped pair may ask by it; anyone else gets the plain
404), and by no profile route (they answer it as an id nobody has): it names a person
only inside that DM. It exists because every other surface that carries an
account id also carries a name, so the id beside a pseudonym was a join key.
`private:message` is sent per recipient (their copy names the sender by the
handle; the sender's devices get their own id); `private:typing` and
`private:read` go to the other person alone while the sender is a pseudonym to
them. `private:revealed { conversationId }` goes to the other
person's `user:{id}` room when somebody reveals in a DM (the route, or a room
reveal carrying into it), and to both once both have revealed; nothing but the
id, so the app re-reads the conversation, and nothing at all for a closed pair.
A mutual like between two people who already know each other — any
conversation between them, a friendship, or a friend request waiting — is not a
match: the like is recorded and answers exactly as a like nobody returned
(`mutual: false`, no `room:match`), under the pair's lock. Opening one would
hand back the old DM or link this event's pseudonym to the first one's. A
conversation made with pseudonyms is pseudonymous on both sides: a side the room
never named is `Attendee`, never null (null reads as real names). A handle
carries no photo, ever: the stored blur is one URL for every room.

**In a room, a recognised person is named by first name only** (SCRUM-493): the roster,
room info, an arrival, a wave, a deck card, and a profile opened by a room handle. The full
name is for people who matched or talked (a raw id, a conversation).

Like the room handles, a conversation handle is keyed to the server secret:
rotating `NEXTAUTH_SECRET` retires every one a client holds, and the next inbox
fetch hands back fresh ones (the DM itself is addressed by `conversationId`,
which does not change). Blocking by a handle severs the friendship with that
person, as `POST /users/:id/block` always has.

**A friend request between two people who are still pseudonyms is held.**
`POST /friends/requests` still answers `{ state: "requested" }`, but when the
pair's only conversation is a pseudonymous one (a match, a Lobby post) not yet
revealed on both sides, no push goes out, it is absent from the recipient's
`incoming`, `friend.state` is `none` for the recipient, and accepting it is a
`404`. When both have revealed it is released: it appears in `incoming` and the
push goes out then (from the reveal route, or from a reveal in the room carrying
into the DM); two people who had each asked become friends at that moment. An
unmatch closes the pair as it always did. For such a pair that are already
friends, `GET /friends/:id` has `conversationId: null` and `POST
/friends/:id/conversation` answers `409` as for a closed pair (the app shows
"The conversation didn't open. Try again."); they keep talking in the inbox.
`friend_requests.held_at` (migration `20261022120000_friend_request_held`)
records it. A held request is shown only on a positive test — the pair's
conversation is open AND both sides have revealed — so a closed conversation
never releases anything, and an unmatch before both swap (or a block) deletes what was held.
Asking again after a withdrawal while the pair is still pseudonymous is held
too. A released request is announced exactly once (the release clears `held_at`
in one statement and only what it cleared is pushed) and carries no `via`: it
may have come by invite link. Migration `20261022140000_pseudonym_and_held_backfills`
repaired existing rows (a conversation with one null pseudonym becomes
`Attendee`; requests between a pair still pseudonymous became held).

**A request may stay held for good** (SCRUM-1635), one that was waiting too: no
push, not in `incoming`, not open in the bell, and `404` to an accept or a "Not now"
by its id, as one taken back. To its sender it is `{ state: "requested" }`, a request
like any other. Two people who are friends already stay friends.

`GET /events/:id/peer-ratings` lists the people you matched with **at that
event** (conversations born of a mutual like there), each by the id the inbox
shows for them: a handle until they reveal, their id after. `POST` takes that
ref, or a handle from before they revealed; a raw id for somebody still a
pseudonym is `403`.

**A Lobby ask between people who already have a link is silent.** The link is
`pairIsLinked`: a friendship, any conversation (open or closed), any friend
request (including withdrawn and dismissed), or a report by either of them about
the other (SCRUM-1501). The same question decides a mutual like or wave (`mutual: false`,
no match) and a Lobby ask, so they cannot drift.
`POST /events/:id/board/:postId/requests` for such a pair answers `201` and
`status: "pending"` exactly as for a stranger, and records the ask as declined
with `board_requests.silenced_at`: no push to the author, not in their lists,
not answerable (`PATCH /board/requests/:id` is `404`), no seat taken. If the pair
becomes linked between ask and accept, or has blocked, the accept (a `PATCH`) is
that same `404` and the ask is silenced; there is no `409` for a closed pair any
more. A real accept always returns the new `conversationId`.

`POST /message-requests` to somebody you matched with who has not revealed to
you answers the same synthetic `201` it gives a stranger, never the `409`: the
409 would say a request or DM exists for an id the pseudonym is hiding.

Each side moves independently — revealing is a standing offer, not a trade, so
going first does not expose the other person and waiting is not a refusal. It is
**not retractable**: nothing can unsee a name and a face, and there is no path
back to `false`.

Revealing without a name and a photo is refused with `reveal_incomplete`.
Otherwise the switch turns on and the other person's screen is unchanged, so
they conclude the feature is broken rather than that the profile is empty.

**Asking has no decline.** The request is one boolean on the side being asked,
so asking twice writes the same value and cannot nag, and there is deliberately
no refusal to deliver. Someone who does not want to reveal simply does not, and
the asker sees "requested" rather than "refused". Asking somebody who has
already revealed is a `400` — there is nothing left to ask for.

**A side already public in the room starts revealed.** If you were visible on
the match card, the person who saw it has nothing left to be shown, so your side
is seeded `true` at match time and only theirs is pending. Revealing in the room
later carries into DMs from that room; un-revealing there does **not** carry
back.

`GET /conversations` and `GET /conversations/:id` return `youRevealed`,
`theyRevealed` and `revealRequested`, and gate the other person's `name` and
`image` on their state — the inbox has to hold the pseudonym on its own, since
it renders before anything is opened.

`GET /conversations/:id` also returns `lens` (`{ key, question }` or `null`):
the lens of the room a match was made in (`origin_event_id`, resolved as the
room does in `lib/tonight.ts`), so the thread can open with tonight's question
(Flow 5 D-A). It is category data, never anybody's answer, and the same for both
sides. `null` for a message request, a match with no room, or a room that maps
to no lens. `yourPseudonym` is your own room pseudonym in the conversation (the
reveal strip draws your side as they see it), `null` for a message request.

Conversations from an accepted **message request** have no pseudonym and show
real names throughout, as they always have.

`GET /users/:id` also carries `badges` (top level, the same list and rule as
`profile.badges` on `GET /profiles/:id`: present when `show_badges` is on and
you may see who they are), so the app needs no second read for either.
`GET /conversations/:id`, `GET /profiles/:id` and `GET /users/:id` (for somebody
you may see, never yourself) carry **`friend: { state, canAdd }`**; the
`GET /conversations` LIST does not (it is per row of an unpaginated list and no
client reads it there) — whether to offer "add as
friend". `canAdd` is true only for a match (not a message request or a Lobby
conversation) that is open, where **both** sides have revealed, and you are not
friends or waiting on them. `state` is `none | requested | incoming | friends`
from your side; `incoming` (they asked you) is still `canAdd: true`, because
asking back accepts. While the other person is still a pseudonym to you it is
always `{ state: "none", canAdd: false }`: any other answer would say which
pseudonym is already your friend. The button calls `POST /friends/requests`
with `{ userId }`.

### Notifications from a match

Three. **None carries a name.** The match push carries the room pseudonym and
nothing else (owner, approval 7 P-A, 2026-11-12); the two reveal pushes carry
not even that.

| Moment | Body |
|---|---|
| Mutual wave (or like) | Title "You both waved", body "You and {pseudonym} both waved" — the pseudonym the conversation snapshotted, never a real name, even for somebody who revealed |
| Reveal requested | "Someone you matched with wants to see who you are." |
| They revealed | "Someone you matched with showed you who they are." |

A lock screen is not an authenticated surface, and a dating match visible to
whoever picks the phone up is a safety problem rather than a UX one. A body that
carried a name would also have to branch on reveal state to stay correct, and
the branch that leaks is the one that ships. Each carries `conversationId` in
`data` so the app can deep-link; identity lives in the app, behind auth.

The match notification goes to the **earlier** waver (or liker) only. The person
who just tapped is holding the phone and gets the mutual in the response.

### Blocking

Blocking is `POST /users/:id/block`, and it now reaches every surface rather
than only DMs:

- the conversation between you **closes** (see above) — block implies unmatch
- their messages leave your **event room history**, live socket stream and push
  notifications, in both directions
- you are not told when they check in to an event you are at
- pending message requests are cancelled **both ways**, and an old request
  cannot be accepted into a conversation between two blocked people

Unblocking (`DELETE /users/:id/block`) restores profile visibility and the
ability to receive a request. It does **not** restore the match: leaving is
permanent whichever door it came through.

### Leaving a conversation

`DELETE /conversations/:id` **closes**, it does not delete. The conversation
leaves **both** inboxes, refuses new messages, drops out of both people's socket
rooms, and the pair never appears on each other's match cards again. There is no
way back: a later mutual like returns `{ "mutual": false }` and an accepted
message request returns `409`.

Two things it is worth being precise about:

- **It is mutual, not a personal hide.** A one-sided hide would leave the other
  person writing into a conversation you had left. They would get no reply, but
  they could keep sending.
- **Nothing is destroyed.** The rows are retained so a report filed about the
  conversation still resolves to readable content. This route previously
  hard-deleted and cascaded the messages, which meant the subject of a report
  could erase the evidence against themselves.

**Leaving and reporting in one call.** `POST /conversations/:id/leave` takes
`{ action: "unmatch" | "block", report?: { reason, description?, messageId? } }`
and does all of it in one transaction. That is why it exists alongside `DELETE`:
composing close and report as two client calls can half-fail into a closed
thread whose evidence is out of reach, which is the state this design exists to
prevent. Omit `report.messageId` to report the person rather than a message.

**Report limits (all report routes).** `reason` is at most 200 characters and
`description` at most 2000 (`400` beyond). Every report route (message, user,
event, room, and a conversation leave that carries a `report`) shares one
allowance of 30 reports per user per day: `429` after that (except the leave, below). One allowance
across every report door, the Lobby's, crews' and offers' included: 30 in total, not 30 per kind (SCRUM-1050). A conversation
leave over the allowance is never refused: the leave and block still happen, the
report is dropped, and the response says `reportAccepted: false`.

Reporting a message requires that you could see it — group membership, or being
a participant in the DM. It deliberately does **not** require the conversation
to still be open, so somebody who leaves and only later decides to report still
can.

Leaving also removes the identity you had shown: `GET /users/:id` returns a
pseudonym afterwards, even though the mutual likes still exist. It does **not**
un-reveal anything already seen — nothing can.

---

## Message Requests

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/message-requests` | List pending requests |
| POST | `/message-requests` | Send a message request |
| POST | `/message-requests/:id/respond` | Accept / decline / block. From a deleted, suspended or locked sender, accept and decline are the same `404` as an id nobody has; so is an accept or a decline of a request already declined. A block is stored whatever became of the request |

**Only an accept tells the sender** (SCRUM-621): a push and a bell row, "Message
request accepted" / "Your message request was accepted", naming nobody (launch
gate 7, SCRUM-1266: a lock screen is not an authenticated surface; the
conversation shows who). The request's own push is "New message request" /
"Someone wants to connect", without the sender's name. `decline` and `block` send nothing and write nothing the sender reads;
the product has no declined state and a no is silent. The response to the
responder is unchanged.

**You can only request someone you have shared an event with** — both of you
checked in to the same event at some point. Ever, not currently: messaging
someone the morning after is the ordinary case. An RSVP does not count; only an
actual check-in puts you in the room.

`respond` with `block` writes a real `blocked_users` row, whatever became of the
request: one that still waits becomes `blocked`, an answered one keeps its
status, and the answer is `200` each time. A request that is not yours to answer is `404` — the same as one
that does not exist (it was `403`), so a sender cannot use `respond` to check
which request ids are real.

---

## Friends in rooms

The owner's rule (2026-10-22): **two friends never meet as strangers in a
room.** A friend is never a card, a face, a row, an arrival, a wave, a like or a
message request to the other, whatever either switch says. To you, a friend who
is not in "Friends here" is exactly what someone with "Show online status" off
already is: counted in the headcount, listed nowhere.

- **Absent for a viewer's friends:** the match deck / Meet next / was here
  (`GET /events/:id/matches`), the roster page and its `pagination.totalCount`
  (`GET /events/:id/checkins`), the room preview's taste count, an event room's
  participants list (`GET /chat/groups/:id/participants`; that list also now
  honours "Show online status" off, as the roster does — crew and Mix rooms are
  unchanged), and the live arrival (`event:room:checkin` is not sent to the
  arriver's friends). On `event:checkin` and `event:checkout` a friend's copy has
  no `userId` (the count only).
- **Refusals that must look like an unlisted stranger's:** a like at a friend is
  `200 { mutual: false }` and writes nothing; a wave is `403 RECIPIENT_NOT_HERE`
  (the show-online-off body); a message request is the synthetic `201` with
  nothing written, even when no friend DM exists yet.
- **Likes between friends go inert for good:** becoming friends deletes the
  `event_likes` between them, so an unfriend cannot resurrect a match.
- **Friends here:** `GET /events/:id/friends-here?order=recent|name&limit&cursor&q`
  → `{ friends: [{ userId, name, photo }], total, nextCursor }`. Your friends
  here now at the event (checked in and seen within the last 30 minutes,
  SCRUM-1573; nothing is sent when a friend crosses the 30 minutes, the next
  read has it) who turned on "Friends can see I'm here"
  (`friends_see_me_in_rooms`) and have "Show online status" on, by REAL id (open
  the DM with `POST /friends/:userId/conversation`). Not reciprocal (it is the
  friend's consent). Not listed: staff, suspended, checked out, a match still
  pseudonymous. `recent` (default, `limit` 8, max 50): the friend you last talked
  to first, then the newest arrival. `name`: A-Z, `cursor` is opaque, `q` filters
  (1-40 chars, a word prefix). `total` is every friend listed for you, never the
  page. No event, room or arrival time in the payload. 403 `NOT_CHECKED_IN` when
  you are not checked in. The socket event `room:friends { eventId }` says "refetch".
- **An ended friendship keeps the pair apart for 24 hours** (table
  `ended_friendships`, migration `20261023120000_ended_friendships`): an unfriend
  is silent, and without this the ex-friend's stranger card would appear in the
  other's deck at that moment. For 24 h the pair stay off each other's deck,
  roster and arrivals, and the like/wave/message-request refusals above apply.
  Re-friending deletes the row; a block writes none (it already hides both ways).
- The helpers are `lib/room-people.ts` (`notStrangersTo`, `knownToEachOther`,
  `strangersApartBetween`); a guard test fails the build when a people surface
  does not use them.

## Friends

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/friends` | My friends, newest first, a page at a time, and `count` (the whole list). `?limit=` (100), `?cursor=`, `?q=` (a word-prefix search of their names; `count` is then the filtered total); see *Lists are paged*. `?order=name`: A–Z with `letters` (below) |
| GET | `/friends/:userId` | A friend's profile (404 for anyone else). Carries the about line as `GET /users/:userId` sends it to somebody who may see who this is: `work_field`, `expertise`, `languages`, `homeState`, `sign` (labels), and `badges` unless they turned `show_badges` off (additive, 2026-10-24) |
| DELETE | `/friends/:userId` | Unfriend — silent, leaves any DM alone |
| POST | `/friends/:userId/conversation` | Open (or find) a DM with a friend → `{ conversationId }` |
| GET | `/friends/invite` | My invite link `{ token, url }`, made on first ask |
| POST | `/friends/invite` | Reset it — the old link stops working |
| GET | `/friends/invite/:token` | Who sent this link → `{ person, state }` |
| GET | `/friends/invite/:token/preview` | **No auth.** Signed-out invite screen → `{ name, photoUrl }` — first name only. Per-IP limit (20/min). Same 404 |
| GET | `/friends/requests` | `{ incoming, outgoing, pagination }` — 50 of each; `?list=incoming\|outgoing&cursor=` pages one alone. Each incoming row carries `via`: `"link"`, `"match"`, or `null` (below) |
| POST | `/friends/requests` | Ask: `{ token }`, or `{ userId }` for a swapped match → `{ state: "requested" \| "friends" }`. 404 `PERSON_UNAVAILABLE` for anything else, a match not swapped on both sides included |
| POST | `/friends/requests/:id` | `{ action: "accept" \| "dismiss" }` — recipient only |
| DELETE | `/friends/requests/:id` | Withdraw — sender only. Kept as withdrawn: asking again later neither re-notifies nor undoes a "Not now" |

**A–Z (`GET /friends?order=name`, Flow 7 1-A, 2026-11-20).** The friends in the
app's letter order (`lib/friends-by-name.ts`, the client's `letterOf` byte for
byte): Latin A–Z with accents folded (Ábhi under A), then each other script's
first letter in its own order (प्रियंका under प, not "#"), then `#` for a name
that starts with no letter; inside a letter by name, accent- and case-blind,
then id. The answer adds `letters`, every head and its count over the whole list
(after `q`), whatever the page:

```json
{ "friends": [{ "userId": "…", "name": "Aarav", "photo": null, "since": "2026-11-02T18:00:00.000Z" }],
  "count": 8,
  "letters": [{ "letter": "A", "count": 2 }, { "letter": "E", "count": 1 }, { "letter": "प", "count": 1 }, { "letter": "#", "count": 1 }],
  "pagination": { "limit": 100, "hasMore": false, "nextCursor": null, "totalCount": 8 } }
```

Page with its own `nextCursor`, or jump with `?from=<letter>` (one letter, case
and accents folded, or `#`): the page starts at the first friend under that
letter, or under the next letter that has any (a scrubber letter with no names,
as iOS Contacts does). `cursor` and `from` together are a 400, as is an
unknown `order` or a `from` that is not one letter. `?order=newest` is the
default and unchanged.

**Where a request came from.** Each `incoming` row of `GET /friends/requests`
carries `via`: `"link"` (they opened your invite link) or `"match"` (a match
you both revealed in), and `null` for a request made before the source was
recorded (`friend_requests.via`, CHECK `friend_requests_via_known`). A withdrawn
request asked again takes the new ask's source. Outgoing rows carry none.

**Nobody can be looked up.** There is no search. A request reaches someone only
through their invite link (`https://www.blendn.app/f/<token>`, 128 random bits,
resettable) or, by `userId`, a **revealed match** (owner, 2026-10-22: "if users
have matched and they have revealed themselves we can then give an option to add
as friend"). `revealedMatch(me, other)` in `lib/friends.ts` is true only when
there is an open (`closed_at` null) conversation between the two, it came from a
match (`cameFromMatch`: not a message request, not a Lobby conversation), **both**
sides have revealed, and `mayConnect` passes (not deleted, not blocked, not
closed). A room-level reveal, `friends_see_me_in_rooms` and an accepted message
request no longer open this path. A room handle still resolves, but one its room
keeps anonymous is refused as unknown even for a revealed match: a 200 would say
which pseudonym in that room is them.

Every refusal a stranger could reach answers with the **same 404**: an unknown,
malformed or reset token, a deleted account, a block either way, a pair who
left each other, an id you have no relationship with, and a match not swapped
on both sides (until both swap neither may name the other, so a reason would say
who a pseudonym is; `NOT_A_REVEALED_MATCH` is no longer sent). A swapped match
asks from the DM by the chat's handle (`otherUser.id`). A request made
this way notifies with `data.via = "match"` (so the app can say "from your
match"), and never names an event or room. The invite-link path is unchanged.
`GET /profiles/:id` also carries `friend` (same shape as above) for somebody you
may see, and never for yourself or a stranger — nor for a swapped match, whose
profile a swap does not open: their offer is the DM's `friend`.

A pair whose conversation began as an accepted message request or a Lobby post
is never on this path: only a conversation born of a mutual like counts, however
well they know each other. They can still become friends by invite link.

Opening a link, asking and accepting all need a finished profile (the
participation gate, SCRUM-331). Ask, accept and block take a lock on the pair,
so two people asking each other at once become friends once, and an accept
racing a block never leaves a blocked person on the list. Refusals cost the
same work as a link that never existed, so timing tells a caller nothing either.

**Why a send, an accept or an invite open was refused.** An unfinished profile
is `403` `errorCode: "FORBIDDEN"` with `reasonCode: "PROFILE_INCOMPLETE"`; an
account known to be under 18 is `403` with both codes `"AGE_RESTRICTED"`; a
rate limit is `429` `errorCode: "RATE_LIMITED"` with `reasonCode:
"RATE_LIMITED"` and `retryAfter` (seconds; also the `Retry-After` header) —
on `POST /friends/requests`, `POST /friends/requests/:id`, `GET
/friends/invite/:token` (and the friend DM's profile gate). The `errorCode`s are
unchanged; read `reasonCode ?? errorCode`.

**"Not now" is never delivered.** `dismiss` hides the request from the
recipient; the sender keeps seeing it in `outgoing`. Asking again neither
notifies again nor un-dismisses. Two people who ask each other are friends at
once.

**Friends are still pseudonyms in a room.** Friendship shows real names on the
friend surfaces above, because both people said yes. It is *not* a branch of
`maySeeIdentity`, which every room surface asks — unless the person turned on
`friends_see_me_in_rooms` (see Settings). A DM opened from `/friends/:userId/conversation`
is marked `origin_friendship`, so it does not open that gate either. A friend
you can recognise in a room is left out of your match pool; one who has not
turned the switch on stays in it, as the stranger they chose to be — leaving
them out while the roster lists them would say which handle is your friend.

**A block** deletes the friendship and any request between the pair; unblocking
does not restore it. **Deleting your account** removes your friendships,
requests and link.

Pushes: `friend_request` (`requestId`) and `friend_accepted`. Neither names
anybody — both render on a lock screen.

**The signed-out preview** (`/friends/invite/:token/preview`) is the one
friends route a stranger can reach. It says only the owner's **first name** and
one photo — no full name, id or friend state, since the link may have been
forwarded — and refuses with the same 404 for a malformed, unknown or reset
token or a deleted or suspended owner. A caller who sends a bearer token also
gets the signed-in link's rule, so the public door never shows what the
signed-in one hides.

## Crews

Friends who go out together (plan v2 §6). 2–25 people, made from the friend
graph, with a crew chat (a room of kind `crew`), "We're here", and crew cards
at an event. `lib/crews/`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/crews` | My crews `{ crews, tagIdeas, invites, invitesPagination }` — open invites waiting for me that an accept would take, by the inviting friend's first name, a page at a time (`?limit=`, `?cursor=`; see *Lists are paged*) |
| POST | `/crews` | Make one: `{ name, bio?, intent?, tags?, openToSolo?, inviteUserIds?, revealConsent: true, keepMeAnonymous?, emblemSeed? }` → 201 `{ crewId, chatGroupId, invited }`. `emblemSeed` is the emblem's look as the app's Shuffle left it, 16 lowercase hex characters (`^[0-9a-f]{16}$`, else 400); omitted, the server draws one. It never changes after: PATCH has no such field |
| GET | `/crews/:crewId` | One of my crews: members by first name and photo, each by their handle in the crew's room |
| PATCH | `/crews/:crewId` | The owner edits `name`, `bio`, `intent`, `tags`, `openToSolo` |
| DELETE | `/crews/:crewId` | The owner ends the crew for everyone → `{ ended: true }` (below) |
| POST | `/crews/:crewId/invites` | Any member invites their own friends `{ userIds }` → `{ invited }` |
| POST | `/crews/:crewId/join` | Accept my invite `{ revealConsent: true, keepMeAnonymous? }` → `{ chatGroupId }` |
| DELETE | `/crews/:crewId/join` | Decline my invite — told to nobody |
| PATCH | `/crews/:crewId/members/:userId` | My own settings (`userId` = my id): `{ keepMeAnonymous }` |
| DELETE | `/crews/:crewId/members/:userId` | Leave (my id), or the owner removes a member (their handle) → `{ dissolved }` |
| POST | `/crews/:crewId/here` | "We're here" `{ eventId }` → `{ notified, repeated }` |
| POST | `/crews/:crewId/plans` | "Going together": mark the event's next night `{ eventId }` → `{ planned, repeated, occurrenceId }` |
| DELETE | `/crews/:crewId/plans` | Take the plan back (its planner or the owner) `{ eventId }` → `{ planned: false }` |
| POST | `/crews/:crewId/report` | Report a crew's card `{ reason, description? }` → 201 `{ reported: true }` |
| POST | `/chat/groups/:chatGroupId/members/:userId/report` | Report a person in a crew's or Mix's room by the handle that room showed you, `{ reason, description? }` → 201 `{ reported: true }`. Members of that room only; 404 for any other room, a foreign or forged handle, or somebody not in it; 400 for yourself. Same admin queue as `POST /users/:id/report` |
| GET | `/events/:eventId/crews` | The crews here now, as cards, a page at a time (`?limit=&offset=`) → `{ crewsEnabled, crews, myCrews, total, hasMore }` |

**Made from friends.** Every invitee must be a friend of whoever invites them —
at creation and on every later invite, by any member. Anybody else (a stranger,
an erased account, an id nobody has) is the **same 404** and nothing is
written, so inviting cannot be used to learn who uses the app. Crews are 18+
with a **known** age and need a finished profile (403 otherwise, an account
with no age included).

**Who is asked, and who is skipped.** `invited` is always how many friends you
asked for, so the answer says nothing about any of them. Each is invited, or
skipped without a word: already in the crew, or invited and the invite still
open; **declined in the last 30 days** (a no is not re-asked or re-pushed for a
month; after that, asking is a new ask); **removed by the owner** (only an
owner's invite brings them back, and clears the removal); **kept apart from
anybody in the crew** — a block or a closed conversation, either way, or
otherwise. An
invite **lapses after 14 days**: it stops showing, holds no seat, and can be
sent again. One invite push per inviter and invitee a day, whatever the crew
(read from the invites, so it holds across restarts).

**Accepting asks again**, under the crew's lock: the invite open; whoever sent
it still in the crew and still your friend; nobody in the crew kept apart from
you. Any of those failing is the same 404 as no invite. A block or an unfriend
also withdraws the invites between the two people at once. `GET /crews` lists
only an invite that would pass these checks now: one the accept would refuse is
not on the screen, so a 404 after a listed invite never says a block is there.

**Caps.** You can own 3 standing crews and be in 10 (409 past either), and make
3 new crews in 24 hours (429).

**2–25.** `CREW.MAX_MEMBERS` is 25 (12 until 2026-11-14). An invite that would take members plus open
invites past 25 is 409 ("A crew has at most 25 people."), and an accept counts the members under a row lock on
the crew, so two accepts at once can never both take the last seat. A crew left
with fewer than two **active** members — suspended and erased people do not
count — **dissolves** (D-15): its chat archives and closes (404 from then on),
the rest are let go, open invites are withdrawn. A crew without an active owner
passes to the active member who has been in it longest — when its owner leaves,
is erased or is suspended. The chat sweeper repairs any crew left below two or
without an owner every 15 minutes, so a suspension (which writes no crew row)
or a failed erasure settle is not left standing. **Except a crew still waiting
on its friends:** every crew starts as its owner and the invites out, and the
sweeper leaves a crew of one standing while it has an open invite or is younger
than an invite lives (14 days) and has only ever had the one member row. An
invite counts while it is open and its sender is still an active member — the
accept's own rule. Once every invite has lapsed, been declined or lost its
sender, and the crew is past 14 days old (or had a second member, now
suspended), the next pass dissolves it. A departure is not a
wait: a crew somebody leaves down to one dissolves at once.

**End the crew** (crews 5A): `DELETE /crews/:crewId`, the owner only, ends the
crew whatever its size, exactly as D-15: dissolved for good (it cannot be
undone), every member and invite row gone (an open invite is void), its chat
given one last line — `"{crew} has ended"`, type `system`, metadata `{ kind:
"crew_ended" }` — then archived and closed (404 from then on) with every socket
taken out, and its open Mixes closed. Its "Out together often" badge goes with
its members. Friendships stay. Nobody is pushed. A member, a stranger, a crew
that does not exist and a second call all get the same 404. `write` limiter.

**Joining is consent.** Creating or joining requires `revealConsent: true`. The
app shows, beside it: *"Anyone in this crew can reveal the crew — your name and
photos — to people you match with."* `keepMeAnonymous` is the personal override
("Keep me anonymous even when my crew reveals"); changing it later applies from
then on — a reveal already made can't be unseen (D-10).

**The name and bio** — 2–32 characters (not unique) and ≤ 140 — are shown to
strangers on the crew card. They are **folded** first (`lib/moderation/fold.ts`):
compatibility forms to ordinary ones (fullwidth `９８４５`, ligatures, `․` to
`.`), any script's digits to 0–9 (`९८४५`), and Cyrillic and Greek look-alikes to
Latin inside a word that mixes them with Latin (`Lоt` with a Cyrillic `о` is
stored `Lot`). A word in one alphabet is stored as typed (`Москва` stays
`Москва`), but every check reads it with its look-alikes folded too, so a word
spelled wholly in look-alike letters is still refused. A name with an invisible
character (zero-width space, bidi override; an emoji's own joiner aside) is
400; a bio has them stripped. Then the moderation pipeline and a **strict**
contact-detail check (`findProfileContactInfo`): phone numbers, any @handle,
emails and web addresses, written out or spelled ("nine eight four…",
"ninefour fivezero…", "at gmail dot com", "dot in"). A refusal is 400 with a sentence naming what was
found, and nothing is stored. Intent is the person intent enum.

**Tags are the crew's own hashtags** (owner 2026-11-14; until then ten curated
slugs, at most 3). Up to 5 (`crews_tags_max` holds the count in SQL). Each tag
is folded like a bio, trimmed, its leading `#` stripped and its spaces closed
up (`" # late night "` is `latenight`), then must be 1–24 characters (an emoji
is one) of letters or digits in any script, `_` or emoji: no `.`, `/`, `:`,
`@`, `+` or `-`, so no link, e-mail, handle or phone number (400 otherwise).
Deduped case-folded — `#RunClub` and `runclub` are one tag — with the first
spelling kept and shown as typed. The tags are then moderated **each on its
own and all together** — one clean tag cannot dilute a bad one, and a number
split across tags is still a number: the crew-name keyword list (so `bc`, British
Columbia, is a tag), the contact-detail check, and OpenAI moderation. A refusal is 400 with
`field: "tags"`, `tag` (the one refused, when one tag is to blame — absent for
a number split across several), and `reasonCode: TEXT_NOT_ALLOWED` when the
text itself was objectionable ("This can't be a crew's tag."). The ten old slugs (`quiz-team`, `run-club`, …) are still taken
as they are and read back by their label. Every read answers tags as
`[{ slug, label }]`: an old slug by its label (`{ slug: "quiz-team", label:
"Quiz team" }`), a crew's own as typed (`{ slug: "sundayrunclub", label:
"SundayRunClub" }`). `GET /crews` carries `tagIdeas` — the old ten as hashtags
(`quizteam`, `runclub`, …), without the `#` — for the "Add your own" ideas.

**One OpenAI request, and it fails closed** (SCRUM-1052, owner 2026-11-14).
After the keyword and contact-detail checks, a create or an edit asks OpenAI
**once** for every text it carries — the name, the bio, each tag and the tags
together — bounded at 2.5 s, and maps a flag back to its field and tag. If
OpenAI times out or errors (its circuit breaker open included), nothing is
written and the answer is **503** `errorCode: MODERATION_UNAVAILABLE`, `error:
"Couldn't check that just now. Try again in a moment."`, with `field` (and
`errors[]`) only when the request wrote one text field; no `retryAfter`. Send
the same request again. A crew card is read by strangers, so unlike chat (which
delivers and re-checks) an unchecked crew text is never saved. A server with no
OpenAI key configured (local, CI) is not an outage and lets the text through.

**Card fields.** `GET /crews` and `GET /crews/:id` carry `hidden` (a moderator hid
it) and `apart` (somebody in the crew is missing from `members` because **you**
blocked them — never because they blocked you or a conversation closed, which
would say a crewmate hides from you). An invite carries `invitedByPhoto`, the
sender's first photo, shown to exactly who is shown their name, and
`expiresAt`, when it lapses (14 days after `invitedAt`, the accept's own
limit) for the card's "Open for N more days". A crew name or
bio refused for its words answers 400 with `field: "name" | "bio"` (and the same
in `errors`).

**Reports.** `POST /crews/:crewId/report` (`reason`: `spam`, `offensive`,
`contact_details`, `impersonation`, `other`) files a `message_reports` row
(`message_type: "crew"`, the name and bio as they read then). Nobody in the
crew is told. In the admin queue a moderator can **hide** the crew — off every
surface outside it: no card, no like, no Mix; its members keep their crew and
its chat — or **dissolve** it (D-15). Both are audited.

**Inside a crew people are named** — first name and one photo, never the full
name — on `/crews` and in the crew's room. Member ids are handles in the crew's
room (yours is your own id); `DELETE /crews/:crewId/members/:userId` takes that
handle back, and a raw id or another room's handle names nobody (404). Two
members kept apart (a block or a closed conversation) are not listed to each
other on `/crews`, and not counted to each other either — `size` is the
members that viewer is shown, so a size one bigger than the list never says
somebody is hiding — and the crew chat already hides each one's messages and
roster entry from the other. Each member carries **`isFriend`** — one of the
viewer's friends (never true for the viewer) — so an invite picker can leave
out a friend already in without the client ever holding another member's
account id.

**"We're here"** needs the tapper checked in at the event now (403 otherwise)
and checks **nobody else** in: every member checks in by their own GPS. It
writes a line in the crew chat (type `system`, `"We're here 👋"`, metadata
`{ kind: "crew_here", eventId, occurrenceId }`) and sends `crew_here`
(`crewId`, `chatGroupId`, `occurrenceId`, `count`: how many it names) to every other member who has not muted the crew
chat or blocked the tapper — **once per person per crew per occurrence**; a
second tap answers `repeated: true` and tells nobody. The line itself is the
record (read and written in one transaction under a lock), so it holds across
restarts and replicas; the next occurrence is a new night. A member who turned
notifications off (`push_enabled`) gets the bell line, not a push. The push,
titled with the crew's name, names **who is in with the crew** by first name
and never who is not, never a place (owner 1a, a lock screen is read by whoever
holds the phone): *"Priya and Arjun are in. Hold to Blend’n when you get
there."* — up to three names, then "and N others"; a member already in gets the
names without the second sentence; each recipient's list leaves out anybody
kept apart from them (a block or closed conversation, either way). A crew
invite sends `crew_invite` (`crewId`), naming nobody.

**"With {crew}" at the hold** (crews S1): `POST /events/:eventId/checkin`
takes an optional `withCrewId`. On a successful check-in it runs the same
"We're here" write for that crew — no second tap — and answers `crewTold:
true` (also when the crew was already told tonight; the field is there only
when `withCrewId` was sent). It never checks anybody
else in. A crew that is not yours, crews off at the event, or a room ban is
ignored silently: the check-in is unchanged and `crewTold: false`. The client
shows the chip on by default only when the crew planned the night (owner 1b);
tapping it off sends no `withCrewId`, and you are not on the crew's strip.

**Going together** (crews S4, 4-A1): `POST /crews/:crewId/plans { eventId }`
— any active member marks the event's next night not yet over: a published
event, not a venue day, that they may take part in by the RSVP's own door
(`attendeeEventAccess` "participate" — a private event they were not let into,
an age line they are under or a closed city is 404, nothing written). One plan per crew per night
(`crew_plans`, unique): the first mark writes a crew-chat line (type `system`,
`"Going together 🗓"`, metadata `{ kind: "crew_plan", eventId, occurrenceId }`)
and sends one push — kind `crew_here` with `data.kind: "crew_plan"` (it opens the
crew chat; the "Your crew" category; the bell never titles it as an arrival), titled with the crew's name, *"Priya wants to go together. Open the
crew to see the night."*, never the place — to every other member who has not
muted the crew chat or blocked the planner. A second mark answers `repeated:
true` and tells nobody. 403 crews off, 400 no night left, 429 after 3 nights
told by the crew in 24 hours — counted on the crew-chat lines, which taking a
plan back never deletes, so plan → take back → plan neither refunds the cap nor
tells the crew twice (a night planned again is stored quietly). `DELETE` with the same body takes it back: the member who
marked it or the owner; nobody is told. `GET /events/:eventId`
`userStatus.myCrewPlans` lists **your own** crews with a plan for a night of it
not yet over — `{ crewId, name, emblemSeed, occurrenceId, startsAt, going }`,
`going` being crewmates whose own RSVP is `going`, shown as the crew room shows
them (handle, first name, photo unless they keep themselves anonymous), never
anybody kept apart from you. `GET /crews/:crewId` carries `plans` (`{ eventId,
title, occurrenceId, startsAt }`, soonest first, at most 10) **as the viewer
may see them**: a plan for an event the viewer cannot open (private, under its
age line, closed city) is left out, title and all. The chat line carries only
the event's id, which the event door answers for each reader. Members only:
nothing of a plan reaches a stranger, a card or a host. The check-in's "With
{crew}" chip is on by default only for a crew with a plan for tonight (owner 1b).

**The strip** (crews S2): each of `myCrews` carries `here`, the members
checked in now **who told the crew** (by the chip or "We're here"), first in
first, as `{ userId, name, photo, you }` — `userId` is their handle in the
crew's room (yours is your own id); `name` and `photo` are the crew room's own
(`namesInRoom` / `crewMemberImages`, as its chat shows them): a first name, and
a photo only for a member who did not choose "keep me anonymous" (null
otherwise). An erased or suspended member is never on it. The push takes its
names from the same place. Somebody who came in
on their own is not on it, nor anybody kept apart from you. `presentCount`
still counts every member checked in, for installed builds. `here` is never on
a crew card: strangers get counts only.

**Presence is derived, never stored.** A crew is *here* when two or more of its
active members are checked in at the same occurrence now (`checked_in`, no
checkout; at a venue day, while live). `GET /events/:eventId/crews` is for
people checked in there now (403 `NOT_CHECKED_IN` otherwise) and lists the
crews here, never your own (those are `myCrews`, what a like is sent as). A
card is the emblem seed, name, bio, `size` ("Crew of N", active members),
`presentCount`, tags and intent — **counts, never people**: no name, photo,
id or pseudonym of anybody on it (a list of pseudonyms beside a crew that later
reveals would single out the ones who stayed anonymous). Matching v2 adds
`overlaps` and `badges`: up to two lines of what the crew **holds** (at least
two of its active members and a third of the crew — members, not only those
here, so a line does not change as each one walks in) in common with your crew here or, alone,
with you — `Both crews are into Techno`, `Two RCB crews ❤️`, `This crew picks
chai over filter coffee, like you` — never a member and never a count;
languages and home states only between crews of four or more here in a room of
eight or more, one line at most. `badges` is `Out together often` — a tier, never a count (`kind` stays
`nights_together`) — once two or more members have checked in at the same
occurrence on at least 2 nights since they joined. `GET /crews` and
`GET /crews/:crewId` send it too, with `seatsLeft`: how many more people the
crew can take, open invites counted (SCRUM-830, SCRUM-836). Ranked from your side: crew-held interests by rarity across the crews here,
plus shared intent, damped by half when one crew is more than twice the
other's size here (crew ↔ crew only); then most here, then by id; `limit` 30
by default, at most 50, `offset`, with `total` and `hasMore`. Hidden from you: a hidden crew, and any crew with a member kept
apart — a block or a closed conversation, either way — from you or from any
member of your crews here, or with somebody you reported in it. Here without a crew of your own, you see crews only
after opting in ("Open to joining a crew tonight", `open_to_crews_until`: it
lasts until the end of the occurrence you said it at), and only crews with
"room for one more" (`openToSolo`) of 6 or fewer active members. When the host
turns crews off (`events.crews_enabled`, the dashboard's "Allow crews at this
event" switch), the list is `crewsEnabled: false` and "We're here" is 403.

**Safety.** A suspended member is on no crew surface (cards, counts, the crew
room). Reinstating them does not undo what the suspension did: the ban it wrote
into the crew chat stays until a person lifts it (as in every room), and a crew
that dissolved or passed to another owner meanwhile stays that way. Deleting
your account takes you out of every crew — inside the erasure's transaction,
the crews locked first — and deletes every crew invite to or from you; each of
those crews is then settled (dissolved below two, owner handed on). Your
messages in a crew chat stay, as in any room.

### Mixes — crews matching crews, or a crew and one person

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/events/:eventId/crews/:crewId/like` | Like a crew here: `{ asCrewId? }` — as one of your crews here, or as yourself → `{ liked: true, blend }` |
| POST | `/events/:eventId/crews/:crewId/wave` | "Wave for {crew}": the like, shown to them → `{ liked: true, waved: true, blend }` |
| POST / DELETE | `/crews/:crewId/hide` | Block a crew = hide it from you for good / show it again → `{ hidden }` |
| GET | `/crews/hidden` | Settings → Blocked: the crews you hid, `page`/`limit` |
| POST | `/events/:eventId/matches/likes` | With `asCrewId`: like one person on your crew's behalf → `{ liked: true, blend }` |
| POST | `/events/:eventId/waves` | With `asCrewId`: wave at one person on your crew's behalf → `{ sent: true, mutual, blend? }` |
| PUT | `/events/:eventId/matches/preferences` | `openToCrews` — "Open to joining a crew tonight" (until the end of your occurrence) |
| POST | `/blends/:blendId/reveal` | One tap reveals your crew **in this Mix** → `{ revealed: true }` |
| GET | `/blends` | My open Mixes: room, clock, both sides' people |

**No voting.** Any member of a crew that is here (two or more checked in) likes
on the crew's behalf; the crew chat gets a line, *"liked Crew Nebula for the
crew"*, from the member who tapped — transparency instead of a quorum. Only
for a like of a crew: a like of a person gets no line, because a line only for a
like that stood would tell the crew what the answer hides. Nobody else is told: no push, no bell row, and the card's
`youLiked` is only ever about your side. Liking twice is liking once. When the
host turned crews off, every crew like is 403. **30 crew likes a day** per person
(both doors: a crew, and a person with `asCrewId`), counted before anything is
looked at, as a `429` rate limit (SCRUM-1050).

**Crew waves** (crews 5-A, SCRUM-1094). `…/wave` is the like with the other
side told: the same row (`crew_likes.is_wave`), body, guardrails, refusals and
Mix, and the same 30 a day (likes and waves together, never also in the person
Wave's W3/W4). The waved-at crew's chat gets a system line from the system
user — *"Nebula waved at your crew"*, `metadata: { kind: "crew_waved", eventId,
occurrenceId, fromCrewId }`; for a person, *"Lunar Fox waved at the crew"* by their pseudonym
here, with `fromUserId` = their handle in the event room, which Wave back sends
to `POST /events/:id/matches/likes` with `asCrewId`. Their card gets
`wavedAtYou: true` and comes first until they answer; yours `youWaved: true`.
Your own crew chat says *"waved at Orbit for the crew"* (`kind: crew_wave`). No
push for a single wave. A wave or a like back makes the one Mix; when a wave
made it the push is *"Orbit and Nebula both waved. Say hi in the Mix."* and no
received line is written. A wave over your side's own like from an installed
build turns it into a wave and tells them once. `…/wave` and `…/like` from
outside the room are `403` *"Check in before you wave here."*, as is
`POST /events/:id/matches/likes`.

**A `crew_waved` line, per reader** (SCRUM-1110). In `GET
/chat/groups/:id/messages` it carries `answered: boolean`. For a crew's wave:
this crew has waved or liked back that night, whether or not a Mix came of it.
For one person's wave: this crew has a Mix with them. No other line has the
field. A wave from a crew **you** hid is not in your history, your chat list's
`lastMessage` or `unreadCount`, or your `chat:message`, and a reply quoting it
has the quote taken down; your crewmates read it, and showing the crew again
(`DELETE …/hide`) brings it back. `chat:message` carries a system line's
`metadata`, as the history does; a live `crew_waved` is always unanswered.

A crew's wave at one **person** (S5 b2) is `POST /events/:eventId/waves {
toUserId, asCrewId }`: the crew → person like with `is_wave`, shown to that
person alone — `crewWaves` on their room list, `crewRooms` on `GET /waves`, a
`room:crew_wave` ping and `wavedAtYou` on the crew's card — and never a line in
your crew's chat nor a push (C7). The like's guardrails and the 30 a day apply,
and refusals about your own crew say so (403). Every refusal about THEM — not
here, not open to crews, a block across the crew, a friend, banned, a forged
handle — is `{ sent: true, mutual: false }` with nothing stored. Their wave
back at your crew opens the Mix (`blend` in the response when yours met theirs).
`matches/likes` with `asCrewId` stays the secret like for installed builds.

**Block on a crew** (owner 2026-11-13) hides that crew from you for good:
`POST /crews/:id/hide`. Only you — the crew is not told, your crewmates still
see it, and a Mix it makes with your crew opens for you too. Its card is gone
from your rooms and your like or wave at it is the 404 of a crew not here.
`DELETE` shows it again; `GET /crews/hidden` lists them (a crew that ended is
not listed). Erased with your account. "Hide this crew tonight" is the app's.

### Crew invite links (crews 3-B, S7)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/crews/:crewId/links` | Any member: a link → `201 { token, url, expiresAt }` |
| DELETE | `/crews/:crewId/links/:token` | Revoke an unused link: its sharer or the owner → `{ revoked: true }` |
| GET | `/crews/links/:token` | The invite card: `{ crewId, name, emblemSeed, size, invitedBy: { name, photoUrl }, bio, tags, expiresAt, member }` |
| POST | `/crews/links/:token` | Join by it: `{ revealConsent: true, keepMeAnonymous? }` → `{ crewId, chatGroupId }` |
| GET | `/crews/links/:token/preview` | No sign-in (20/min per visitor: the landing's `x-share-client` when it sends the `x-share-proxy` secret, otherwise the caller's network): `{ name, emblemSeed, size, invitedBy: { name, photoUrl } }` |

`url` is `https://www.blendn.app/c/<token>` — `/c/`, never `/f/`, which an
installed build reads as a friend's link. A link works **once, for 7 days**, and
only while its sharer is still an active member of a standing, unhidden crew (a
sharer who leaves takes their links with them). Up to **10 links a day** per
person, every crew (`429`). An open link holds **no seat**: the 25 are counted at
the join, under the crew lock, and a full crew is `409` with the link unspent; so
is being in 10 crews. Joining makes you and the sharer **friends** in the same
transaction. Already in: your room back, nothing spent. Every way a link cannot
be used — malformed, unknown, used, revoked, lapsed, its sharer gone, the crew
ended or hidden, or you are kept apart from somebody in it — is the friend link's
one `404` (`errorCode: NOT_FOUND`, `reasonCode:
INVITE_UNAVAILABLE`), and spends nothing. Links you shared or joined by are
deleted with your account. Decided per advisor, 2026-11-21.

**Crew ↔ crew has no size guard** (owner 2026-11-14): two crews of any size
Mix, and the Mix room is the members of both sides here when it matched — up to
50 for two crews of 25. The 6-member ceiling below is crew ↔ person only, and
stays: one stranger facing a big group is a safety concern, not a size choice.

**Crew ↔ person** has guardrails (§8.3): the person turned on `openToCrews` —
which lasts until the end of the occurrence they said it at, and `false` clears
it (403 for their own like until they do — it is their switch); the crew has
"Room for one more" (`openToSolo`) and 6 or fewer **active** members (403 for a
crew member's like until it does); and if the crew is out for dating, the
person must be too. A crew member's like of a **person** tells them nothing
about that person: not here, not opted in, not out for dating, kept apart
from anybody in the crew, or a member of your own crew (by their room handle:
a 404 said "this handle is in my crew", SCRUM-1476) — each answers
`{ liked: true, blend: null }`, exactly
as a like that stood, and nothing is stored. Anything about the other side of a
like of a **crew** — not here, hidden, a guardrail, anybody on one side kept
apart (a block or a closed conversation) from anybody on the other, two crews
sharing a member — is the same 404 as a crew that does not exist. The block
check is asked again inside the transaction that would write the like and the
Mix: a block landing in between aborts both.

**A like or a wave may stay without a Mix for good** (SCRUM-1631), one liked or
waved back included, and a wave might not be shown to the side it was for. To the
side that made it it is a like or a wave like any other, in the answer, on the
card and in their own crew's chat. A Mix that is open stays open.

**A Mix.** Crew A liked crew B and B liked A (any members), or a crew and a
person liked each other: `blends` gets one row — two likes at the same instant
still make one, under a lock on the pair and a unique per pair per occurrence —
and a room of kind `blend`. A Mix between the pair that has closed stays
their one row for the occurrence: liking again answers `blend: null`. Everyone
it lets in but the person whose like made it gets `blend` (`blendId`,
`chatGroupId`): *"It's a Mix"*, naming nobody.

**Who is in it: who was here when it matched.** The room gets a member row for
each member of either crew **checked in at the occurrence at that moment**, and
the person — a snapshot. A crewmate who arrives later is not in it (no row, and
every door to a room starts from the row). A member who leaves their crew
leaves its Mixes (out live, refused after); a suspended or erased one is out
too. They speak in **tonight's pseudonyms** (the ones they carry in the event's
room), handles scoped to the Mix's room. `GET /blends` lists the snapshot as
its door admits it now, minus anybody kept apart from you and anybody who
turned "show online" off. Anyone may leave on their own
(`POST /chat/groups/:id/leave`); the room stays for the rest.

**What `GET /blends` adds for the reveal sheet.** There is deliberately no room
size: any figure for "everyone a reveal reaches" would count people who turned
"show online" off. Per side: `revealedCount` / `privateCount` (the same numbers as
`revealed` / `keptPrivate`: their side only, null on yours) and `crewRevealed`
(yours only, null on theirs): whether anybody on your side has tapped reveal
here. It is stored per side when the tap happens (`blends.a_revealed_at` /
`b_revealed_at`), whoever consented, so it never depends on which crewmate said
yes or no — one bit about the tap, never which member and never a count.

**A block inside a Mix hides that pair; the room goes on** (D-9). Anybody on
one side kept apart from anybody on the other — a block, or a closed
conversation, either way — is refused by the Mix's door, both of them, and
every writer of a block takes their sockets out at once; everyone else keeps
the room. A Mix handle (from its roster) is enough to block somebody: the
block route opens it for the people that Mix lets in, and for nobody else.

**It closes** 12 hours after the occurrence ends — the door on the clock, the
sweeper archiving it from `blends.closes_at` (`blends_open_closes_at`) — and
earlier when either side's crew dissolves or a moderator hides it. Crew likes
that never made a Mix are deleted 12 hours after their occurrence ends.

**The crew reveal is scoped to one Mix** (owner decision (a), C2). In an open
Mix, any member taps reveal: each member of their crew who is checked in now
and in the Mix's room, and has not switched on "keep me anonymous" (read
again as the reveal is written) — consent was given on joining — is revealed
**to that Mix's people only** (`blend_reveals`): first name and one photo on
`GET /blends`. Not to the event's room, its roster or deck, not in any DM, not
in another Mix. The matched person in a crew ↔ person Mix reveals only
themselves. `GET /blends` says *"N revealed · M keep it private"* for the
**other** side only. Your own side is you and a count (`mine: true`, `count`,
`people` = you alone, `revealed` and `keptPrivate` null), and the reveal
answers `{ revealed: true }` with no count: your crewmates' faces beside one
pseudonym, or "1 keeps it private", would tell your crew which of you said no.
Switching "keep me anonymous" on afterwards applies from then on (D-10): a
reveal already made is not undone. A reveal may stay unshown to somebody in the
Mix (SCRUM-1631): to them that person reads, in every field, as one who keeps it
private. Deleting your account deletes your reveals.

---

## Matching inputs on the profile

`PUT /profiles/:userId` also accepts what ranking reads.

| Field | Values | Who sees it |
|---|---|---|
| `intent_default` | `dating` · `networking` · `friendship` · `just_here` | the shared subset only, via `sharedIntents` on a match card |
| `gender` | `woman` · `man` · `non_binary` · `prefer_not_to_say` | **nobody but the owner** |
| `interested_in` | array of the same values | **nobody but the owner** |
| `orientations` | array of `straight` · `gay` · `lesbian` · `bisexual` · `pansexual` · `queer` · `asexual` · `prefer_not_to_say` — **up to three**, distinct, and `prefer_not_to_say` alone | **nobody but the owner**, unless `show_orientation` *and* `maySeeIdentity` |
| `work_field` | a slug from `GET /work-fields` | anyone who can see the profile |
| `languages` | up to five slugs from `GET /profile-options` (besides English; `kannada_learning` is "Learning Kannada") | as a shared line on a card (Tier B); the labels to whoever can see who you are |
| `home_state` | a region slug from `GET /profile-options` (an Indian state or union territory, a Canadian province or territory), or `abroad`. With a home city in a country that has its own lists (India, Canada) the slug must be one of **that country's** (the city sent in the same save, else the one on file): otherwise 400 `VALIDATION_ERROR` "Not a province we list for your home city". With no home city, any region we list (installed builds) | the same |
| `homeCitySlug` | a `slug` from `GET /events/cities`, or `null` to clear. A preview city is accepted; an unknown or hidden one is 400 `VALIDATION_ERROR` and nothing is written. Read back as `profile.homeCitySlug` on your own GET and PUT | **nobody but the owner** |
| `sun_sign` + `sign_system` | opt-in: a sign slug and `western` or `rashi`, **both or neither** (400 otherwise; `profiles_sign_shape` in the table). Null both to take it off | the same, plus your own `sign` chip on cards |
| `shows_up_badge` | boolean, default false | turns on the "Shows up" badge |
| `show_badges` | boolean, default true | off: no badges on your card at all |

**Changing them is limited.** A real change to `languages`, `home_state`,
`sun_sign`/`sign_system` or `work_field` (once onboarded) is allowed three
times a day — the fourth is 429 `RATE_LIMITED`, "You can change your languages,
home state, sign or field of work three times a day. Try again tomorrow." —
and stamps `tier_b_changed_at`: in a room you checked into before the change,
your new values print no shared line. Otherwise a viewer could edit their own
facts and read which cards light up, learning every card's Tier B one edit at
a time.

**Display only, never ranked (plan v2 §8.1).** Languages, home state and sign
are printed when two people share them and never enter a score: ranking by
origin would sort a room by region, and by sign, by stars. Your own profile
returns the slugs plus `suggested_sun_sign` — the Western sign of your birth
date, for the editor to prefill, never stored until you pick it. Nothing on the
profile is, or will become, caste, community, religion, kundli or veg /
non-veg (`__tests__/never-build-fields.test.ts`).

`GET /profile-options` serves the vocabulary (languages, home states, the
twelve signs with Western and rashi names, the this-or-that questions).
With no query it is India's, unchanged for installed builds. `?country=IN` or
`?country=CA` (either case) answers with that country's lists plus `country`
and `regionWord` (`"state"`, `"province"`): Canada's languages start with
English and French, its `homeStates` are provinces and territories (and
`abroad`), and its this-or-that leaves out India's five (filter coffee, Nandi
Hills, auto, cricket, Bollywood) and adds three of its own. Any other code, or
an empty one, is the neutral view — every language by name and none
"Learning …", no `homeStates`, only the questions asked everywhere, `country`
and `regionWord` null. Never India's.
`GET /me/this-or-that` returns `{ answers: { [question]: "a" | "b" } }`;
`PUT /me/this-or-that` takes `{ answers: { [question]: "a" | "b" | null } }` —
a choice sets, `null` takes back, an unknown question or choice refuses the
whole request (400), 409 `PROFILE_REQUIRED` before a profile exists.

**Interest leaves.** The ten IPL teams are leaves under `IPL` (`ipl-csk` …,
named by code) and food-and-drink loves (Cafe hopping, Street food, Desserts,
Bakeries, Italian, Pan-Asian — ways of going out, never a named dish, a diet or
alcohol) under `Food & Drink`. They are ordinary interests: picked through
`/profiles/:id/interests`, ranked by rarity, filterable as event categories.
The dashboard refuses to create or rename a category into a diet, faith,
caste, community, income, height, college or neighbourhood word
(`lib/never-build.ts`).

`intent_default` is the person-level default; the per-event override lives in
`event_match_preferences`, written by
`PUT /events/:eventId/matches/preferences`, and `effectiveIntents` prefers the
per-event value when one exists. **One row per person per event** — it used to
live on the check-in row, which stopped being one-per-event when check-ins went
per-occurrence, so on a multi-day event the answer you got back was whichever of
your check-ins the query happened to return. Until now the default could **only** be written
through that route with `remember: true`, which 403s without a check-in — so a
stable fact about a person was unrecordable until they had walked into a venue.

`gender` and `interested_in` are matching inputs, never card content. They are
absent from every response but the owner's, and a match card carries neither.

`reveal_by_default` is deliberately **not** settable here. Being named in a room
has to be something a person did in that room, not a profile switch they flipped
once — see `PUT /events/:eventId/matches/preferences`.

### Reveal is suggested, never applied

**Check-in always creates `revealed: false`.** It used to seed from
`profiles.reveal_by_default`, which meant walking into a room could name you:
someone who chose to be visible at a work meetup in March was visible at a club
in August without touching anything.

The default is not discarded. `POST /events/:eventId/checkin` returns
**`revealSuggestion: true`** for those accounts, and the app offers it — *"You
usually join as Sagar. Do that here?"* — applied by a tap. Suggesting rather than
undoing means there is no window in which somebody is named before they have
answered, and declining writes nothing at all because the row is already false.

### Intent is asked at the first door

Onboarding never writes `intent_default`, and `profileIsComplete()` needs one
intent before the Lobby opens — so every account that came through onboarding
was refused the Lobby for a field it was never asked. The question is asked
where it makes sense: at the door of the first room.

`POST /events/:eventId/checkin` returns **`intentNeeded: true`** while
`profiles.intent_default` is empty and nothing was chosen for this event. The
app asks *"Why do you go out?"* and sends the answer with **`rememberIntent:
true`** on `PUT /events/:eventId/matches/preferences`, which writes both the
per-event intent and the default. After that it is `false` at every later door,
and re-checking in to a room already answered for does not ask again. An
under-18 profile is refused `dating` on that PUT (403), as everywhere else.

**`remember` on the preferences route is split.** It set *both*
`intent_default` and `reveal_by_default`, while the app renders that switch
under the reveal toggle labelled "Do this at future events too" — so agreeing to
be named at future events silently overwrote a person-level intent set on a
different screen. Send `rememberIntent` or `rememberReveal`. `remember` is still
accepted and still means both, because a build in the store is a client you
cannot upgrade.

### Dating compatibility is a tag filter, not a pool filter

`lib/matches.ts` never read gender, so a straight man who ticked dating got
**"Both open to dating"** on cards for other straight men.

The fix removes the **tag**, never the person. Everyone stays in the list — two
men who both ticked dating still match on interests and on networking — and what
changes is whether `dating` appears in `sharedIntents`. A hard filter here would
be *"the partition the one-pool decision exists to avoid"*, and it would also
mean a card whose absence discloses something. It follows that a card reading
"Both open to dating" has already had compatibility checked, so it never has to
state anyone's gender to be accurate.

Compatibility is **mutual**: `A.gender ∈ B.interested_in && B.gender ∈
A.interested_in`. Anything undeclared **fails closed** — no tag, person still
listed.

**Under 18, none of this is collected.** `orientations`, `interested_in` and
`show_orientation` exist for dating, and dating is 18+, so `PUT /profiles/:id`
answers **403** `Orientation and who you're interested in are for 18+ only.` for
a profile under 18 (`Add your age to your profile first.` when the age is
unknown), and an age that drops below 18 clears all three on the row. The app
does not show the Orientation step to a minor.

**`interested_in` is what matching reads; `orientations` is what someone calls
themselves.** Both are stored, because the labels only *sometimes* imply the
set:

| Sent | Result |
|---|---|
| `interested_in` explicitly | stored as given — **client always wins** |
| `gender` + `orientations`, every label unambiguous | derived and stored |
| `gender` + `orientations`, any label ambiguous | **column untouched** — the app asks directly |

Ambiguous means what it says: "straight" plus "non-binary" has no defined target
set, and neither do `pansexual` or `queer`, which are identities rather than
tables. `asexual` derives to an **empty** set — a complete answer, not a missing
one. Sending only one of the pair re-derives against the stored other, so saving
gender and orientation in two steps ends up where sending both would.

**More than one label unions.** People hold more than one — "queer" alongside
"bisexual", "asexual" alongside a romantic orientation — so `orientations` takes
up to three and `interested_in` is the union of what they imply. Never the
intersection: adding a label must not narrow the pool, because nobody picks a
second word for themselves in order to be shown fewer people. A biromantic
asexual person is the case that settles it — `asexual` alone derives `[]`, and
an intersection would delete a real combination down to nobody.

**One unrecognised label makes the whole derivation unknown.** If any single
label returns "ask", so does the set, rather than unioning the ones that
resolved. A woman who picked `straight` and `queer` would otherwise derive from
`straight` alone and be pinned to `["man"]`, having just said in her second
label that this is not the whole picture.

`prefer_not_to_say` cannot be combined with anything — the same rule
`intentsAreCoherent` applies to `just_here`. Declining to answer is not a fourth
thing you are.

**The singular `orientation` is deprecated and still accepted**, writing one
label into `orientations`; a singular `null` clears them. It is kept because
dropping it fails silently — an old client's save would return 200 and store
nothing. Send `orientations`.

The precedence is the load-bearing part. Two writers to one column with no
ordering is how a hand-picked preference gets silently replaced by a derived
empty set on the next save.

### Field of work

`work_field` is a **slug from `GET /work-fields`**, never free text. Eighteen
buckets, no employer, no seniority.

It is deliberately a different column from `occupation`, which stays behind the
identity gate: "works in design" is an attribute, "Principal Designer at Swiggy"
is an address. So `work_field` is returned to anyone who can see the profile,
and appears on match cards as a **label** (`"Design"`) — a client never receives
a raw slug and never needs its own copy of the mapping.

Serving the list rather than hardcoding it is the lesson from `interests`, which
was collected as free text: "Software" and "software engineering" were two
buckets that could never match, and the fix cost two PRs. A validator that only
checked `z.string()` would repeat it exactly.

### Who is in the room, and when it opens

**No pre-event chat since SCRUM-1026.** The room opens at doors (`start_time` −
90 minutes, when check-in opens) and closes a day after the end; the Lobby is the
only "before". What follows is the history of the floor; the numbers are now
doors, not 24 hours.

**Since D-064 (SCRUM-1545) there is one way in again: a check-in at the event**,
plus the people running it. The `rsvp` and `interested` tiers (an RSVP or a
saved event admitted inside the window) are gone: on a public event that was
anyone, anywhere, and the room's promise is that everyone in it is there. See
*Who the room is for* under `GET /events/:eventId/chat`.

**The window has a floor**: the room opens at doors (`chatOpensAt` = `doorsAt`)
and closes a day after the end. A check-in cannot happen before doors, so the
floor only ever refuses a host who asks early (`NOT_OPEN_YET`).

**Being checked in ignores the clock**, deliberately: it is proof you were
there, and somebody standing inside an event that started early must not be
refused their own room.

**Two refusals, not one.** *"Check in at the venue to open the room."* and
*"The room opens when the doors open."* have different remedies: turn up, or
wait.

**A missing `start_time` means no floor.** Several callers select only
`end_time`; treating an absent start as "closed" would silently shut rooms that
used to open, which reads as the chat being broken rather than as a rule.

### Contact details in the room — flagged, never blocked

`lib/moderation/contact-info.ts` looks for phone numbers, social handles and
direct-message links in group chat. It **always returns `flag`** and can never
hide a message.

That is the design, not a first pass. Every deterministic detector has a next
bypass — `9876543210` → `nine eight seven` → `n1ne e1ght` → "the number of
fingers on two hands minus one" — and a filter that blocks teaches the boundary
in one message, after which you have the evasion **and** an empty flag stream.
A warning costs one tap when it is wrong.

**What it decodes:** stretched words (`Nineeee onEe`), leetspeak inside words
(`n1ne`), digit words (`nine one eight`), and any mix. Un-leeting is per token
and never global — applied to the whole string it would rewrite `9876543210` as
`987654321o` and destroy the thing being looked for.

**A run must reach 7 digits.** E.164's minimum, so it is the shortest thing that
can be a real number anywhere. A token that is neither a number nor a
number-word breaks the run, which is why *"I have 2 tickets and 3 friends"* does
not fire.

**Handles are keyed on the platform name**, not on `@word`. `@priya you coming?`
is a room working as intended; a rule that fired on it would fire constantly.

**Addresses are deliberately not detected.** *"Meet at the Blue Door on MG
Road"* is an address and is also exactly what an event chat is for.

**Known limits, and they are recorded rather than papered over:** it cannot tell
whose number it is — doxxing and self-disclosure are the same string, and the
report button is the remedy for the first — and a fully spelled date like
`16 08 2026` fires. Both are acceptable *because* the response is a warning.

**None of this touches profanity.** The keyword filter is a **slur** list and
contains no plain profanity, so *"fuck the party was good"* passes every layer.
Profanity is a property of a word; harassment is a property of a relationship,
and only the second is worth blocking.

### Broadcasting into an event's room

`POST /events/:eventId/announce` takes a `kind`, defaulting to `announcement`
(any other value is a 400 `kind is announcement or system`):

| kind | who | media |
|---|---|---|
| `announcement` | `canEdit` — the organising org, or an `app_admin`. **Not** the venue owner | no: 400 `Announcements carry text only` |
| `system` | `app_admin` only — it speaks as Blend'n | no: 400, as above |
| `sponsored` | nobody: **400** `Sponsored content goes out through a campaign`, nothing written | — |

**Sponsored content reaches a room only through a campaign** (SCRUM-1070,
D-050): `/api/events/:id/sponsored-messages` on the dashboard, sent by
`lib/sponsored-scheduler.ts`, where a person reviews the creative, a room has
at most one sponsored post every 20 minutes and every send is counted. The
gate below (`may_sponsor` and an approved placement) is that path's.

**This route used to compare two user ids.** `event.organizer_id !== caller.id`,
which is exactly the mistake `lib/rbac.ts` exists to end: an `app_admin` could
not announce, and a colleague at the organising org was refused for not being the
row's creator. `organizer_id` still records who *created* an event — a different
question, still useful for audit.

**A venue owner operates an event in their building and does not announce into
it** (R37). Every announcement is signed with the organising org's name, so one
from the venue would speak for somebody else. The dashboard composer and
`/api/events/:id/announcements` always required `canEdit`; this table said
`canOperate` until SCRUM-335, which let a venue owner post polls through
`createPoll`. A venue owner who hosts their own event is its organizer and
announces as one.

**Why `sponsored` needs its own flag.** It is a claim that somebody *paid*. If
everyone who can announce can also mark a message sponsored, the label stops
meaning anything and becomes a styling choice — an organizer could dress an
advertisement as an announcement or the reverse, and a reader has no way to tell
which they are looking at. `organisations.may_sponsor` is off by default and
turned on only by an admin (the Organisations toggle, or approving a sponsor's
application), because the word is only worth having if it is scarce.

It is an **organisation** flag rather than a role: the permission belongs to the
company with the commercial agreement, not to whichever of its staff is logged
in.

**Why `system` is admin-only.** It renders as Blend'n. An organizer who could
send one could issue a safety notice, or a "verified by Blend'n" claim, in the
platform's voice.

**This route carries words only, and that is a safety rule.** The event room
is pseudonymous, and a photograph is an identity — of whoever is *in* it, who is
not always the person posting. Attendee media is not built at all. An
announcement is a host addressing that same room, so it inherits the rule.
Media in a room is a campaign's creative alone (`broadcastMayCarryMedia`):
artwork that depicts nobody in the room, reviewed before it runs.

**Who it reaches.** The push goes to the room's `active` members who checked in
at the event (D-064), and the reach the dashboard shows before sending
(`roomAudience`) counts the same people. A member row an RSVP wrote is not in
it, and nor is a host with no check-in: they run the night and read the
announcement in the room.

**One refusal message for both kinds.** Which rule refused is not the caller's
to probe: `403 You cannot broadcast to this event`.

**The role is read from the database, not the token.** The mobile JWT carries
`{ userId, email }` and no role, which is the right call: with a 30-day refresh
cycle a role baked into a token outlives the decision that changed it, so an
organizer demoted this morning would keep broadcasting until it expired.

### Polls in an event room

```
GET  /events/:eventId/polls/:pollId          results, disclosed
POST /events/:eventId/polls/:pollId/vote     { optionId }
```

A poll is a `chat_messages` row of type `poll` with a `chat_polls` row hanging
off it, so it scrolls in the transcript, can be moderated, and is deleted with
the room. The question doubles as the message `content`, which means a client
that does not yet know the `poll` type still renders something meaningful rather
than an empty bubble.

**A `poll` message carries `pollId`** in `GET /chat/groups/:id/messages`,
`GET /events/:eventId/chat` and the `chat:message` socket payload (`message.pollId`):
the id to read and vote on above. It is absent on every other type, and `null`
on a poll message that moderation hid. An older client ignores it.

**Every vote refusal is a 409 `CONFLICT` with its reason in `reasonCode`**, the
sentence in `error` unchanged: `POLL_CLOSED` ("This poll has closed"),
`ROOM_CLOSED` ("The chatroom is not open"), `NOT_IN_ROOM` ("You are not in this
chatroom"), `NOT_AN_OPTION` ("That is not an option on this poll"), `NOT_LIVE`
(a venue day's room, after Go Live ended). A banned member reading the results
back is a 403 with the room's ban sentence.

**Why a result is hidden**: beside `suppressed` and `suppressedLabel`, a poll's
results carry `suppressedReason` (`hidden_until_close`: open, results not published until it
closes, label "Results appear when the poll closes"; `few_votes`: a count under
the floor or one that would give a hidden one away; null when nothing is
withheld), so the app can draw the two differently. Optional and additive.

**Who may read or vote is the room.** The poll must belong to the event in the
URL, and its message must not be deleted: otherwise `404 Poll not found`, as it
is for a draft event. The read then applies the room's own read rule
(`roomReadDenial`, the same one the history, roster and socket use): somebody
who was never in the room gets `403 You are not in this chatroom`, a banned
member gets `403` with the room's ban sentence, and `muted` and `left` members
still read. A vote additionally needs an `active` or `muted` membership and an
open room (`409`). Before SCRUM-298 the read loaded the poll by id alone.

Who may post one is the same table as above: a poll is an `announcement` and
needs `canEdit`. `createPoll` refuses `kind: "sponsored"` with `Sponsored
content goes out through a campaign` and writes nothing: a poll from a brand
would carry its name into the room outside the campaign's review, gap and count.

**Every count is disclosed before it leaves the server.** `null` means WITHHELD.
It never means zero, and rendering it as zero turns "we are not telling you" into
a false claim about the room.

The rule is four parts and each one is load-bearing:

1. any option under 5 votes is hidden
2. if *anything* is hidden, `total` is hidden too — otherwise you subtract
   `98 + 41` from `142` and recover the 3
3. if suppression would leave exactly one option visible, hide that one as well;
   a lone survivor *is* the complement
4. suppression is sticky — a figure hidden once is not republished because the
   number later grew

Rule 3 is the one that gets forgotten, and rule 2 is what makes rule 1 worth
anything. `lib/disclosure.ts` owns all four, and the poll module is not able to
return raw counts to anybody.

**Results are hidden until the poll closes** unless it was created with
`resultsVisible`. Two reasons, and the second is the stronger one: a running
total pushes later voters toward whatever is already winning, and streaming
counts is a timing oracle — in a room of four, everyone watching sees `0 → 1` the
instant somebody votes, which is the same leak shape as the typing indicator.
There is no per-vote emission to leak from; counts are computed on read.

**Closing time defaults to the end of the event, not the end of the room.** The
room opens before doors and stays open for a feedback window after, so "closes
with the room" would leave a poll posted during setup collecting votes for days
from people who have gone home.

**One vote per person, and it can be changed.** The unique on
`(poll_id, user_id)` makes that a database fact rather than an application
convention. Changing a vote is allowed while the poll is open — a misclick that
cannot be corrected is worse than a changed mind, and the count is recomputed on
read either way.

Voting requires being *in* the room (`active` or `muted` — a muted member still
reads it, and a poll is not speech). Anything the voter can act on comes back
**409** with the reason: poll closed, room closed, not a member, or an option
belonging to another poll.

### Expertise — the specialism inside the field

`GET /api/mobile/work-fields` also returns `expertiseByField`, keyed by the same
slugs, plus `maxExpertise` (3). One request, because the picker is one question
in two steps — field, then what you do within it — and a client holding only the
first would have to fetch between two taps of the same screen.

Slugs are **prefixed with the field that owns them**: `design_ux_research`, not
`ux_research`. Two reasons, and the second is the load-bearing one:

1. Nothing collides. "Research" is a real specialism in six of these fields and
   means six different things.
2. A stored value can be validated against the field without a second column —
   which is what makes the pruning below possible at all.

**Writes are pruned, not rejected.** `PUT /profiles/:userId` silently drops any
slug the resulting `work_field` does not own, and *the resulting field is the one
after this request*. So a body carrying only `work_field: "finance"` clears a
Design specialism that is already stored. Without that, somebody who changes
career keeps "UX Psychology" on their card indefinitely, under a heading that
contradicts it — a fossil of an attribute they have changed.

Rejecting instead would be worse: a work-field change is a legitimate edit, and
refusing it with *"your expertise is invalid"* asks the user to clear a field
they cannot see in order to change one they can.

**Reads return labels, never slugs.** `expertise: ["UX Research"]`, outside the
identity gate for the same reason `work_field` is — a subject, not a person.
That is only true because the vocabulary is curated: it carries no seniority and
no employer, so there is nothing in it to gate. A free-text version would have
belonged below the gate with `occupation`.

**"Something else" has an empty list, on purpose.** It is the bucket for people
the taxonomy failed; sub-dividing it would invent a structure they have already
told us they are outside of. The key is present rather than missing, so a client
can tell "no specialisms here" from "this field is unknown to me".

**Suppressed in small rooms.** A match card omits `workField` when the room has
fewer than 8 other attendees. The roster already gives an unrevealed person an
age band and a new / regular chip (D-030); adding a field of work makes four
attributes, and "25-34, a regular, works in fintech, into techno and board
games" is one specific person in a room of eight. Ranking still uses it there — the score never leaves the
server, so suppressing the *attribute* costs nothing in ordering.

**`sharedWorkField` is suppressed by the same floor, and must be.** The card also
carries a boolean for "they work in your field", which the ranking has always
computed for `WORK_FIELD_BONUS`. It is not a convenience copy of `workField` — it
is a *stronger* statement, because the caller knows their own field, so `true`
names the other person's exactly. Returning it below the floor while `workField`
is null would hand the suppressed attribute back through a second door. `false`
is weaker and not free either: it eliminates one field of nineteen per card, which
in a room of eight is a real cut. So below the floor every card gets `false` —
the same answer a caller with no field of their own receives, which is what makes
it uninformative.

This is the same failure shape as a `?workField=` query parameter, which is why
the client filters the payload it already holds instead: a feature meant to *use*
the data must not become the thing that leaks it.

### Dating is 18+

Enforced on **both** write paths — `PUT /profiles/:userId` and
`PUT /events/:eventId/matches/preferences` — because a gate on one of two is not
a gate, and the per-event route also writes the profile default via
`remember: true`. `PUT /profiles/:userId` applies it to `looking_for` as well:
that field is free text, so `"dating"` is matched in any case and spacing, and
an age that drops below 18 takes it out of `looking_for` (the other choices
stay) as it does out of `intent_default` (SCRUM-294). Refused with **403** and a
message that names the rule:

```json
{ "success": false, "error": "Dating is for 18+ only. Your other choices are fine." }
```

**An unknown age is refused too**, with different words (`"Add your age to your
profile before choosing dating."`) because the user's next action differs. This
matters more than it looks: `profiles.age` is nullable, OAuth accounts are
created without one, and in JavaScript `null < 18` is `true` — so the obvious
check admits exactly the case it was written to stop. The rule lives in
`lib/age.ts` and is tested there.

### The age is derived, never remembered

`PUT /profiles/:userId` accepts **`dateOfBirth`** as `"YYYY-MM-DD"`, and it is
what every age rule reads wherever a profile has one. `age` stays accepted and
is the fallback for rows written before the column existed — a number cannot be
turned back into a date.

Why it exists: **`profiles.age` was a snapshot that started decaying the day it
was taken.** Nothing ever rewrote it, so someone who signed up at 17 was refused
every 18+ event and the dating tag a year later, indefinitely, and the only way
out was to lie about their age — the opposite of what the gate wants. A birth
date does not go stale.

Four rules follow from that:

- **The date wins over the number, in both directions.** A stale 17 does not
  keep an adult out, and a stale 30 does not let a 17-year-old in.
- **A birthday counts from its first hour anywhere on earth** (the date in
  UTC+14), so nobody is refused on their own 18th birthday for the time zone
  they are in (SCRUM-1648). The age shown and an event's own minimum age move
  with it, up to 14 hours before the date begins in UTC.
- **Writing a date refreshes the number beside it**, so the fallback stays
  usable and the dashboard column stays true on the day it is set.
- **Nothing returns it.** Not `GET /profiles/:userId` even to its owner, not
  `GET /users/:userId`, not the check-in roster, and not the five auth
  responses or `GET /events?include=profile` — all of which return the
  *derived* `age` instead. Those seven each spread the whole profile row, which
  is a deny-list; they now go through `profileForSelfResponse` in
  `lib/self-profile.ts`. A birth date is a standard security-question answer
  and half of an identity-theft pair; the age derived from it is not. It is also
  cleared on account deletion along with the rest of the profile.

Malformed input is **400, not a silent no-op**: a date that does not parse, is
in the future, or implies an age over 100 is refused, because storing
nothing while telling the user their profile saved is the worse failure. A real
date under 18 is not malformed: it locks the account (below).

Five consequences worth knowing about:

- **Age and intent may be sent together.** The gate reads the age *after* the
  request, so the onboarding screens can save both in one call. Works with
  `dateOfBirth` in place of `age`, with the same precedence as everywhere else.
- **A new age or `dateOfBirth` under 18 locks the account** (D-027), so
  "set 25, tick dating, set 15" never lands. The answer is **403** `FORBIDDEN`,
  `reasonCode` `AGE_RESTRICTED`, “Blend’n is for people 18 and over. If your
  date of birth is wrong, write to grievance@blendn.app.”, and nothing else the
  request carried is written. `profiles.under_18_since` is set (a stamp already
  set is kept), no birth date or stored age is kept, and the orientation, `interested_in`,
  `show_orientation` and the account's push tokens are cleared; the account's
  next request is refused at once, its open sockets close and its open
  check-ins end. From then on it is a stamped account (below): an adult date
  sent after it is a bare 401, as every route is, and an account stamped before
  this server has read the stamp gets the same 403 for any `age` or
  `dateOfBirth`. Clearing the age (`age: null`, no birth date on file) makes it
  unknown, and unknown strips the tag.
- **Finishing onboarding needs an adult on file.** `onboarded: true` on a profile
  that is not yet onboarded is **403** "Blend'n is for people 18 and over. Add
  your date of birth to finish." unless the age after the request is 18+ — send
  `dateOfBirth` in the same call or before it. Google and Apple accounts start
  with no age, so this is where they are held. A profile already onboarded is
  not re-checked here; one known to be under 18 takes part nowhere (below).
- **Taking part needs the same.** RSVP, favourite, the Lobby, check-in,
  starting a conversation, a message request and a DM send answer **403**
  `FORBIDDEN` "Finish setting up your profile first. Blend'n is for people 18
  and over." to a profile that is neither onboarded nor of a known adult age
  (SCRUM-331), so the hold above is not only the app's. Viewing events is not
  gated; neither are replies to a message request (decline and block are
  safety actions), except that accepting one is refused for an account known
  to be under 18 (below). An onboarded profile with no age keeps taking part.
- **An account known to be under 18 takes part nowhere** (SCRUM-1169, D-026):
  a derived age under 18, or `profiles.under_18_since` set, onboarded or not.
  The same routes, and accepting a message request, answer **403** with `errorCode` and `reasonCode` both
  `AGE_RESTRICTED` and “Blend’n is for people 18 and over. If your date of birth is wrong, write to grievance@blendn.app.” The
  stamp is set by an under-18 entry on `PUT /profiles/:userId` (above), and by
  `scripts/under-18-accounts.ts --apply --limit <n>` (never on
  an account with a staff role or an organisation membership), which clears the
  same fields and ends the
  stamped accounts' open check-ins and erases a stamped account 14 days on
  through the same erasure as `DELETE /account`; staff clear it with
  `--correct` on a corrected birth date. **A stamp locks the account**: sign-in,
  Google, Apple, refresh and session answer 403 `FORBIDDEN`, `reasonCode`
  `AGE_RESTRICTED`, with the sentence above, once the account is proven (after
  the password or provider token, or with its own token); an access token
  issued before the stamp is a bare 401 on every route; the socket is closed
  and its handshake refused. A correction lets the account straight back in.
  Without a stamp, a derived age under 18 is refused at each of the routes
  above, as here.
- **Nobody starts contact with an account that cannot take part**: deleted,
  suspended, or stamped as known to be under 18 (`REACHABLE`,
  `lib/room-people.ts`). `POST /conversations`, `POST /message-requests`,
  accepting a message request or a Lobby ask from one, a friend request (by
  match or invite link), opening a friend's DM, a wave, a like, a crew invite,
  a crew's like of a person and asking a Lobby post's author each answer such
  an account exactly as they answer an id nobody has, and write nothing.
- **Such an account is listed and answered as a deleted one is** (`REACHABLE`).
  It is in no list that shows a person: `GET /friends` (and its `count`),
  `GET /friends/requests` both ways, `GET /message-requests` (and its
  `totalCount`), `GET /conversations`, the bell's friend, message and Lobby
  request rows (`open: false`), the Lobby's posts, Going's "Lobby · N new"
  and `GET /board/requests`, a crew's members and the invites it sends (whose
  accept is the 404 of a crew that does not exist), the waves waiting in a room,
  the add-friend offer on a match and the people to rate after one. The counts
  follow the lists: the app icon's badge (unread threads, message requests,
  Lobby asks), the Lobby summary's `asks`, and the cap on asks you have out. `GET
  /users/:id`, `GET /friends/:id` and a friend's invite preview answer it with
  their own 404. A send into a conversation that already exists with it is
  `404` "Conversation not found", as for a closed conversation, and writes
  nothing; reading the thread's history is unchanged. Declining its message
  request or Lobby ask answers as accepting does, `404`, as for an id nobody
  has; `block` and the asker's own `withdraw` are unchanged.
- **Check-in filters rather than refuses.** A profile written before this rule
  can still carry `dating`; copying it onto a check-in row drops it silently,
  because nobody should be kept out of a room over a stale profile field.

### Orientation is shown only when two things are true

`profiles.show_orientation` defaults **false** and is settable on
`PUT /profiles/:userId`. When it is true, `GET /profiles/:userId` returns
`orientations` — **and only to callers who also pass `maySeeIdentity`**.

Two gates, because they answer different questions:

| Gate | Question |
|---|---|
| `show_orientation` | may this be shown at all? |
| `maySeeIdentity` | shown to *whom*? |

**Why the second one exists.** The design asked for a single "show on profile"
switch, which would publish orientation to any caller holding a token. This API
withholds someone's real name and photograph from anyone who has not matched,
opened a conversation, or been revealed to — so a field more sensitive than a
name cannot be less protected than one. Co-presence at an event is enough to
send a message request; it is not enough to learn who someone is, and it is not
enough for this.

**Why the first one exists.** Orientation is special-category data under GDPR
Article 9. The lawful basis for showing it is explicit consent, and a column
that defaults on is not consent. It resets to false on account deletion.

`gender` and `interested_in` stay withheld from everyone regardless. They are
matching *inputs*; the compatibility they compute surfaces as a tag on a card —
"Both open to dating" — never as the values behind it. That separation is not
incidental: the allow-list this sits in was written because a deny-list once
shipped `orientation` and `gender` together to any authenticated caller.

### Events can require a minimum age

`events.min_age` is null for almost every event. When set:

- **Check-in returns 403 with `errorCode: "AGE_RESTRICTED"`** — this is the real
  door, and it refuses an unknown age as well as one below the line. An age that
  is not on file adds `reasonCode: "AGE_UNKNOWN"` (same `errorCode`, same sentence): the one the person can fix.
- **The events list and search omit the event** for anyone whose stated age is
  below it. An unknown age does **not** hide restricted events: OAuth accounts
  have no age, and hiding them all would empty the feed to punish a missing
  field. Discovery is permissive, the door is not.
- **`GET /events/:eventId` returns `minAge`**, so the detail screen can say
  "18+" — a shared link reaches that screen whatever the listing did. For a
  viewer whose derived age is **below** the line it returns 403
  `AGE_RESTRICTED` instead, like the door; an unknown age is shown the event.
- **RSVP, favourite/interest and the Lobby (`/rsvp`, `/favorite`, `/interest`,
  `/board`, `/board/:postId/requests`) refuse 403 `AGE_RESTRICTED`** (with `reasonCode` `AGE_UNKNOWN` when no age is on file) for an under-age
  *or unknown* age — these are the beginning of being there, so they take the
  door's posture, not discovery's. Until this, only the feed and the door
  applied the rule, and a 17-year-old could RSVP to, save and read the Lobby
  of an 18+ event by id (SCRUM-130). The rule lives in one place,
  `lib/event-access.ts`, which also answers a **draft** or a stranger's
  **private** event with 404 on every one of those routes. `DELETE /rsvp`
  included; **`DELETE /favorite` is never refused** — not on age, and since
  SCRUM-176 not on status either, because an event saved while published and
  then delisted (or hidden by its organisation's suspension, SCRUM-8) was a
  card that could be neither opened nor dismissed. It deletes your own row
  and returns `favoriteCount: 0` for an event you may not see. A private
  event admits its guests (an RSVP) and the staff of the organisation running
  it, not only the row's creator — at the door too, since SCRUM-147.

**`private` is not on offer.** With no invite mechanism a private event could
never gain a guest (seeing it needs an RSVP; RSVPing needs to see it), so the
dashboard form and both write schemas refuse `visibility: "private"` with a
sentence naming `unlisted` — hidden from the feed and search, opened by link.
The enum keeps the value for rows that already have it; they behave as above.
It returns with the invite that makes it true (SCRUM-147).

**Retired 2026-09-18 (SCRUM-166):** `GET /events/:id/analytics`,
`GET /events/:id/checkins/export`, `POST /events/:id/clone` — no client
called them; the dashboard owns each job. `PATCH`/`DELETE /events/:id` and
`POST /events/:id/announce` stay: the app's organizer tray calls them, and
`mobile-organiser-routes.itest.ts` holds their organisation-shaped rules.

**Status moves** (`lib/event-status-move.ts`). The dashboard `POST /api/events`
and `PATCH /api/events/:id`, and the mobile `PATCH /events/:eventId`, take a
status only along these moves; anything else is a **400** with a sentence:
a new event is `draft` or `published`; `published` only from `draft`;
`draft` only from `published` (unpublishing); `cancelled` from `published`,
or from a draft somebody has RSVP'd to (going, maybe or waitlisted: an event
an admin unpublished), never from a draft with nobody to tell; never out of
`cancelled`; `completed` is never written by a client, and a completed event
stays so. Saving with the status the event already has is no move, so a
completed event's edit sends `completed`. A status that moved between the
read and the write (a cancel landing mid-edit) is a **409**, never written
over. `cancelled` and
`completed` are public (the app and the share page open them), so before
this a client could reach either from a draft past every publish check.
The admin status control and curation keep their own rules.

**Razorpay's review organisation** (`lib/review-demo-org.ts`): those three
doors answer **403** to any move out of `draft` or any venue link for the
organisation `scripts/seed-razorpay-review.ts` made; it also cannot add a
venue, invite, send a domain email or file an event claim.

Set by the organizer in the dashboard event form, bounded 13–25.

**A moderator's delisting sticks** (SCRUM-1394). The report queue's `delist`
sets the event `unlisted` and records when and by whom (`events.delisted_at`,
`delisted_by`); its audit row (`report.delist`) keeps the title and
description as they were when it was delisted. From then on
`PATCH /api/events/:id` answers **403** with *"A moderator set this event to
Unlisted, so its visibility can’t be changed. Contact support to ask for a
review."* to a non-admin whose save changes `visibility`, and writes nothing
of that save; a save that sends the same `unlisted` goes through. An admin's change to `public` lifts the delisting (both columns
cleared, audited `event.relist` in the same transaction). A second delist
keeps the first one's time and moderator. `delisted_by` is `@ignore`d in the
Prisma client, so no answer carries it: which moderator acted is in the audit
row, never in a response an organizer reads. Duplicate (`/dashboard/events/new?from=`)
of a delisted event opens the plain form.

**A suspended organizer's events are drafts** (SCRUM-8). Suspending an
organisation flips its published events to `draft` and reinstating flips them
back, so everything above applies: absent from `GET /events` and
`/events/search`, 404 on `GET /events/:id` and every participation write, the
roster 404, the chat/counter/roster rooms refuse to join, and a message into
the room is refused with *"This event is no longer available."* RSVPs and
check-ins survive the suspension. People who had RSVP'd to one not yet over get
one `event_update` notification saying so.

---

## Settings

`PUT /profiles/:userId` accepts four preference booleans, all defaulting to
**true**, and `friends_see_me_in_rooms`, defaulting to **false**:

| Field | Governs |
|---|---|
| `push_enabled` | Push notifications |
| `show_online` | Whether others see you as active |
| `read_receipts` | Whether DM reads are reported back |
| `share_location` | Whether other attendees see your distance |
| `friends_see_me_in_rooms` | Whether friends see who you are in a room. Off: a friend is a pseudonym there like anyone else |

These had been shown in the app and stored nowhere — there were no columns, so
hydration fell back to `true` and every switch read ON whatever the user chose.
They default true because that is what the UI has always claimed, so nobody's
apparent settings change on the day they start being honoured.

`share_location` is **not** the GPS permission. Check-in still needs a fix
regardless; this governs only whether others see how far away you are.

**Send them at the top level, with exactly these names**, and read them back
from `profile.push_enabled` and friends on `GET /profiles/:userId`. There is no
`preferences` wrapper and no camelCase alias. The Expo app was sending twelve
variants of the four — nested and camelCased — and matching none of them, so
0.55.0's columns were written by nothing and the toggles still lied.

They are returned **only to the profile's owner**. Whether someone has push on,
or shares their distance, is a statement about how careful they are being and is
not other attendees' business. `show_online` is honoured by the three surfaces where another attendee can
see that you are in a room: `GET /events/:eventId/checkins` (the roster),
`GET /events/:eventId/matches` (the grid), and the live arrival on the socket —
no `event:room:checkin` is sent for you (SCRUM-620). With it off you are **counted and
not listed** — the room's numbers include you, nobody is offered your card, and
nobody can like you: `POST /events/:eventId/matches/likes` answers `404 User not found`
for you, by handle or raw id, as for an id nobody has, and a crew's like of you writes
nothing (SCRUM-669), and nobody can send you a message request: `POST /message-requests`
answers the same `404` (SCRUM-904), although a chat message hands out your room handle.
Chat is unaffected: posting a message is its own choice to be seen.

---

## Users & Profiles

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/users/:userId` | Get user profile. `:userId` may be a room handle, echoed back as `id`, and is then answered in that room's terms — see Room handles. When `identityVisible` is true it also carries `connection: { conversationId, request: "sent" \| "received" \| null, youRevealed, theyRevealed }` — your open conversation, the message request between you (`"sent"`: yours, until it is accepted, so a decline or a block still reads `"sent"`; `"received"`: theirs, while it waits for your answer, and it comes first if there are both; SCRUM-1630), and who has revealed in it as `GET /conversations/:id` says (both false with no open conversation; additive, for the one-sided copy); absent otherwise, so the side that has not been revealed to learns nothing |
| POST | `/users/:userId/block` | Block/unblock user (`DELETE` to unblock) |
| GET | `/users/blocked` | The people you blocked. `blocked_id` is an **opaque ref to the block** (`bk_…`), not their account id — somebody blocked by their Lobby post or room handle was never shown one, and this list must not be where it arrives. Send it back to `DELETE /users/:userId/block` to unblock; only a block you made is removed. A raw id still unblocks, for older clients, on your own block only. Name and photo appear only where the identity rules allow. Each row also carries `seen_as` (the pseudonym you were shown for them when you blocked — a room's, the Lobby's or a match's, never a real name; null when none was shown or the block predates 2026-11-20 outside a match), `seen_in` (where you blocked from: the event's title, a venue day's venue, or a crew's, Mix's or post's room name — a message request sent from a Lobby room keeps that room's name; null when not recorded) and `account_deleted`. `?q=` (1–100 characters, trimmed; longer is 400) searches on the server, case-insensitively, over `seen_as`, `seen_in`, a match's pseudonym and a real name **only where this list would show it** — a hidden name finds nobody — with `pagination.totalCount` the number of matches. 60 a minute |
| GET | `/users/:userId/favorites` | Get your saved events, each with `visibility` — your own id only (403 otherwise); drafts are dropped, cancelled ones stay with `status` set (SCRUM-176); also `changedAt`/`changedFields`, as on `GET /me/rsvps`, and `organizer` as `GET /events/:eventId` sends it (the org, never the creating user) |
| GET | `/profiles/:userId` | Get a profile. Your own carries `email` and the whole `profile` row except `date_of_birth` (`age` derived) — `name`, `gender`, `interested_in`, `intent_default`, `reveal_by_default`, `blur_photo`, `interests`, `created_at`, `updated_at` included, and `expertise` as slugs. Anybody else's `profile` is `id, age, onboarded, location, interests, work_field, expertise` (labels), plus `bio, occupation, education, photos` if you can see who they are, else `blurPhoto` with `age`/`location`/`ageBand`/`tenure` null and no `createdAt` (D-030); no `email`, and `image` only if you can see who they are |
| PUT | `/profiles/:userId` | Update profile |
| GET | `/profiles/:userId/interests` | Get category interests — 404 when either of you has blocked the other, as the profile answers (SCRUM-299); empty through a room handle for somebody that room keeps anonymous |
| PUT | `/profiles/:userId/interests` | Update interests |
| POST | `/profiles/:userId/interests` | Add interests (`categoryIds`, at most 10 held, `TOO_MANY_INTERESTS`). Leaves only: a category with children is a group heading and is refused, `400 VALIDATION_FAILED` with a `categoryIds` field error and `reasonCode: CATEGORY_IS_A_GROUP`, storing nothing (S-9). A top-level category with no children is its own option |

---

## Uploads

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/uploads/presigned-url` | Get S3 presigned upload URL |
| DELETE | `/uploads/delete` | Delete your own profile photo; any other URL (a chat upload included) is `403`. A photo moderation has not judged is kept until its verdict, one it pulled is held; the answer is `deleted: true` either way |

### POST /uploads/presigned-url
```json
{ "filename": "photo.jpg", "contentType": "image/jpeg", "folder": "profile|chat", "size": 183422 }
```
`folder` is `profile` or `chat`; anything else is `400`. Event media is uploaded
from the dashboard (`POST /api/uploads/presigned-url`), never from the app.

**`size` is required**: the file's byte length, signed into the URL as
`content-length`, so storage refuses a PUT of any other size. Omitting it is
`400` whatever the `X-App-Version` (SCRUM-1242), and a `size` above the folder's
ceiling (`maxSize` in the response) is `400`. The dashboard route
(`POST /api/uploads/presigned-url`) requires it too.

PUT the file to `uploadUrl` with **exactly** the `Content-Type` you asked for.
The type is signed into the URL, so any other type, or none, is refused by
storage with `403 SignatureDoesNotMatch` (SCRUM-425). The URL can write its
key for 15 minutes, so a profile or a message never stores it: attaching the
upload stores a **copy** under a new key nobody can upload to, and the URL you
get back (`photos`, a Lobby post's `photo.url`) is the copy's,
not the `publicUrl` you sent.

**`profile` and `chat` take photos only: JPEG, PNG or WebP, up to 10 MB**
(SCRUM-626). GIF, video and audio are `400` here. The copy is the picture
without its metadata (EXIF and its GPS position, XMP, comments), so a photo
never says where it was taken; the app also re-encodes before uploading.

**Chat media is private (SCRUM-427).** `folder: "chat"` uploads go to the
private bucket; `publicUrl` is the stored reference, which answers an
anonymous GET with `403`. A chat upload is a Lobby post's photo; a room
message and a DM take none. Wherever stored media comes back (a Lobby post, an
older message in history or a quote), its URL is a signed
URL valid for **15 minutes**. Load it when you draw the message, not later;
refetch the history for a fresh one. Profile photos, event media and sponsored
creatives stay public.

---

## Content Moderation (Admin API)

Base URL: `/api/events/:eventId/chat/moderation`
Requires admin session (NextAuth). Uses `canModerateChat()` RBAC (app_admin or event organizer).

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/events/:id/chat/moderation` | List moderation flags (paginated) |
| PATCH | `/api/events/:id/chat/moderation/:flagId` | Review a flag (approve/reject) |

### GET /api/events/:id/chat/moderation
| Param | Type | Default | Description |
|-------|------|---------|-------------|
| status | string | pending | Filter: `pending`, `approved`, `rejected`, `all` |
| page | int | 1 | Page number |
| limit | int | 20 | Items per page (max 50) |

Returns: `{ flags: [...], stats: { pending, autoHidden, total }, pagination }`

### PATCH /api/events/:id/chat/moderation/:flagId
```json
{ "action": "approve|reject", "notes": "optional review note" }
```
- **approve**: Restores the message (sets `moderation_status = "clean"`, clears `deleted_at`)
- **reject**: Keeps message hidden

### Moderation Pipeline

Messages go through a **pre-emit** pipeline — moderation runs before the message is broadcast to other users:
1. **Spam check** (sync, blocks before save) — burst rate (5 msgs/10s), duplicate detection, link density (max 2)
2. **Keyword filter** (sync, before save, <1ms) — Exact-match wordlists for English + 8 Indian languages. If matched, message saved as hidden and never broadcast.
3. **OpenAI Moderation API** (pre-emit, 1s timeout) — Multilingual AI detection for hate, harassment, sexual, violence, self-harm. If caught within 1s, message hidden before broadcast. If timeout, emitted and falls back to async, except in an event room with more than 200 checked in, which waits for the verdict (up to 8s) and refuses the send (`503 MODERATION_UNAVAILABLE`) without one.

Thresholds: `>=0.70` confidence → auto-hide, `>=0.40` → flag for review. Auto-mute after 3 hidden abusive messages in 1 hour (a message hidden only for a contact detail or a swear word does not count; a slur, or the model judging the line abusive, does). Auto-unmute after 1 hour with no new violations (checked on next send attempt).

Requires `OPENAI_API_KEY` env var: Railway production refuses to boot without it; elsewhere the server boots with a warning.

### Reports from the app

| Method | Endpoint | Writes |
|--------|----------|--------|
| POST | `/users/:userId/report` | `user_reports` |
| POST | `/messages/:messageId/report` | `message_reports` (`messageType: "group" \| "private"`) |
| POST | `/events/:eventId/report` | `event_reports` |
| POST | `/chat/groups/:chatGroupId/report` | `event_reports` with `chat_group_id` — shown as "Room" |
| POST | `/events/:eventId/board/:postId/report` | `message_reports` with `message_type: "board_post"` — shown as "Lobby · offer\|seeking\|chat" |
| POST | `/board/requests/:requestId/report` | `message_reports` with `message_type: "board_request"` — shown as "Lobby ask" |

**Reasons** (`reason`, at most 200 characters) are one list, `lib/report-reasons.ts`,
each with a severity (S1 first) and an urgent flag. The OpenAPI spec prints it.
Any other string is still accepted: it is stored as written and read as `other`,
so an older app's free text keeps working and keeps its words.

| Severity | Reasons |
|---|---|
| S1, urgent | `child_safety`, `intimate_image`, `under_18`, `impersonation`, `threat` |
| S1 | `unsafe` |
| S2 | `harassment`, `hate_speech`, `pile_on`, `inappropriate_content`, `inappropriate_messages`, `inappropriate_photos`, `offensive`, `fake_profile`, `host_conduct`, `organiser_conduct`, `unsafe_venue` |
| S3 | `spam`, `contact_details`, `misleading`, `misleading_listing`, `not_real`, `other` |

The crew, offer and Lobby report routes keep their own shorter enums, all from
this list.

**What a report keeps of the words**, copied when it is filed, in `excerpt`: a
message report (room or DM, and Unmatch/Block and report with a `messageId`) the
message itself; a person report the person's last 20 lines (500 characters
each) in the room or conversation it came from: named by a room's or a
conversation's handle, from a crew's or Blend's room, or from Unmatch/Block and
report without a message. Copied only from a room or conversation the reporter
is in. The copy is for staff review: no mobile response and
no data export carries it. A dismissed report loses it at 180 days
(`docs/RETENTION.md`).

### The Lobby

The routes keep their `/board` paths so installed builds keep working; the
screens call it the Lobby (SCRUM-1026).

| Method | Endpoint | Gate |
|--------|----------|------|
| GET | `/events/:eventId/board` | RSVP'd (any committed status) **or** saved; until the room closes. Posts by anybody blocked either way, a closed pair, anybody you reported, or a friend, are left out |
| POST | `/events/:eventId/board` | RSVP'd **going**, complete profile, under both caps, before doors; the text passes moderation |
| GET | `/events/:eventId/board/:postId` | The list's gate: one post, for a post link |
| DELETE | `/events/:eventId/board/:postId` | Your own post (anyone else's is a 404) |
| GET | `/events/:eventId/board/preview` | Anyone the event is open to: counts; the latest two posts only for a reader |
| GET | `/events/:eventId/board/summary` | A reader, or anybody checked in: "From the Lobby" for the room |
| GET, PUT | `/events/:eventId/board/alerts` | A reader: your three alert switches for this event |
| POST | `/events/:eventId/board/seen` | A reader: `{ at? }`, the newest post's `createdAt` on the page you were shown; moves your seen marker forward (never back; a future time is now; none is now). Answers `{ seenAt }`. Read by `lobby.newCount` on `GET /me/rsvps` |
| POST | `/events/:eventId/board/:postId/requests` | Same as posting, plus an author your Lobby shows (not blocked either way, somebody you reported or a friend: the 404 of a post that is gone; a closed pair's ask is taken and silenced, as a linked pair's is), not a `chat` post, not a full offer, and not asked before |
| GET | `/board/requests` | Yours, both directions |
| PATCH | `/board/requests/:requestId` | `{ action: accept \| decline \| withdraw }` |

Going alone, and looking for somebody to go with. This is what gives
`event_rsvps` a job — it has been a dead-end signal that existed only as a
dashboard number.

**Reading is cheap and posting is not, deliberately.** A favourite is one tap,
and somebody deciding whether to go is exactly who the Lobby is for: *"is anyone
else going alone"* is a reason to commit, and requiring the commitment first
inverts it. Posting takes `going`, because offering a seat in a car you may not
be driving to is worse than not offering.

The ask here — travel with me, share a car — is materially riskier than a
message in a crowded room, and it is the one place in the product where two
people arrange to meet away from a venue full of witnesses. So posting also
requires a **complete profile**: name, age, two structured interests, one
intent. Server-enforced, and deliberately not `profiles.onboarded`, which is a
client-set boolean no API has ever checked.

**No profile photo is asked for.** The Lobby is pseudonymous. A post may carry
one photo of its own (below).

Two caps, bounding different abuses: **5 unanswered requests at once** bounds a
spray, and **20 per rolling week** bounds persistence — the first alone is
defeatable by withdrawing and re-sending.

Authors are pseudonyms, the same handle the room uses, so somebody who posts and
then talks in the room is recognisably the same person *at that event* and
nowhere else. `requestCount` is a number and never a list: how many have asked
is useful, naming them would disclose who is looking for company to everyone
browsing.

#### One lifecycle (SCRUM-1026)

| When | The Lobby | The room | A post's room |
|---|---|---|---|
| publish → doors | open: read, post, ask | shut (`NOT_OPEN_YET`, `opensAt` = doors) | open |
| doors → end + 24 h | **read-only**: read, answer asks, withdraw, report, block | open | open |
| end + 24 h → | **closed** | closed | closed |
| close + 180 days | purged | messages purged | purged |

**Doors** are `start_time` − 90 minutes, when check-in opens (`doorsAt`,
`CHECK_IN_LEAD_MINUTES`). The room's 24-hour pre-event chat for people who
RSVP'd is gone: the Lobby is the only "before". A post or an ask from doors is
**403** `reasonCode` `LOBBY_READ_ONLY` (*"The doors are open, so the Lobby is
read-only now. The room is open instead."*); every Lobby route after the close is
**403** `LOBBY_CLOSED` (*"The Lobby has closed. The Lobby and the room close a
day after the event ends."*). An event the caller cannot open at all — a draft, a
private event they are not part of, a city not open to them — is **404** before
any of this, closed or not, exactly as its event page and an unknown id answer
(SCRUM-1033). The list carries `state` (`open` / `read_only`),
`doorsAt` and `closesAt`, and `phase`: `before` until doors, `live` from them
(on the list, a post, the preview and the room's card). A live Lobby nobody
posted in is an ordinary empty read — `phase: "live"`, `posts: []`, zero counts —
so the client can say "Nobody posted in the Lobby. The room is open." with
"Open the room".

**After the close nobody reads any of it in the app**, members included: the
room (`GET /events/:id/chat` answers 403 `CHAT_CLOSED` + `ROOM_CLOSED`; every
`/chat/groups/:id` read and the socket join answer as for a room that is gone),
a post's room (it used to close 12 hours after the end; it closes with the room
now), and the asks on `GET /board/requests`. It is kept server-side only, for
safety, reports and legal requests, and hard-deleted 180 days after the close by
the chat sweeper (`lib/lobby-retention.ts`): room messages, posts with their asks
and photos, the posts' rooms, the host's note. Removed or reported content is
held 180 days from its removal, and anything with a pending report until it is
decided. Alert switches go at the close. See `docs/RETENTION.md`.

#### Types, spots and the list

A post's `kind` stays `offer`, `seeking` or `chat`; `subKind` says what about —
an offer of a `ride`, `spots` or a spare `ticket`, a search for a `ride`,
somebody to go with (`buddy`) or a `ticket`. Optional; one that does not fit
its kind is **400** (and refused by `board_posts_sub_kind_fits`). Spots stay
`spacesLeft`; a spare ticket is `1` unless the author says otherwise. On an event
whose tickets are sold on Blend'n (`ticketing_mode: native`, with `TICKETING`
on), both ticket sub-kinds are hidden: refused with **422**
`LOBBY_TICKETS_HIDDEN`, left out of every read, and missing from `subKinds`.

`GET /events/:eventId/board` filters on the server: `?kind=`, `?subKind=`, and
`?filter=mine` (your posts) or `?filter=replies` (your posts somebody asked on,
and posts whose author said yes to you). Paged by `?limit=`/`?cursor=` as
before (pinned at 2,000 posts). The first page also has `counts`
(`all, offer, seeking, chat, offerRides, mine, replies`, exact — the 1.2k form is
the client's), `pinned` (the host's post) and `compose`
(`{ allowed, message, reasonCode }` for the composer's slot: `BOARD_NOT_GOING`,
`BOARD_PROFILE_INCOMPLETE`, `BOARD_TOO_MANY_OUTSTANDING`, `BOARD_WEEKLY_LIMIT`,
`LOBBY_READ_ONLY`) and `you` (`{ pseudonym }`: your own room name at this
event, the handle your posts go up under, for the composer's "Posting as"; never
anybody else's). Each post adds `eventId`, `subKind` and `photo`.

`GET /events/:eventId/board/preview` is the event page's card: `counts` (no
`mine`/`replies`) and `latest`, the newest two. Somebody who neither saved nor
RSVP'd gets `canRead: false`, the counts and `latest: []`.

`GET /events/:eventId/board/summary` is "From the Lobby" in the room: `joined`
(the posts you are in through an accepted ask either way — `postId`, `kind`,
`subKind`, `body`, `mine`, `author`, `others`, `chatGroupId` when it has a room
you are in, `requestId` for your accepted ask and `conversationId` for the 1:1 it
opened), `asks: { yours, waitingOnYou }`,
`pinned`, `readUntil` and `hasContent: true`. With nothing to show — no post you
are in, no host note, no ask waiting — it is only
`{ state, phase, readUntil, hasContent: false }`, never an empty card: the room
shows no card. A host note alone is content, and the card is just the note
(design H-A, picked 2026-11-06).

**Names on the screens** (owner, 2026-11-06): "the Lobby" and "the room"
(lowercase), "Posting as" in the composer and "Sending as" on likes, "asks" in
the Lobby ("Requests" stays for DMs), the filters "Mine" and "Replies to me",
and "room name" for your pseudonym. Picked designs: L-A cards, P-A preview card,
C-A one-sheet compose, H-A "From the Lobby" pinned at the top of the room.

#### A photo

One per post: `photo: { url, alt? }` on the POST, where `url` is the upload's
`publicUrl` from `POST /uploads/presigned-url` with `folder: "chat"` (JPEG, PNG
or WebP, 10 MB at most, size bound into the URL). Your own upload only — anything
else is **400**. The server reads it, strips its EXIF/GPS and every other
metadata block (`stripImageMetadata`), stores its own copy in the private bucket
under a key that names nobody (`chat/sealed/<uuid>`) and deletes the upload. The
post then carries `photo: { status, url, alt }`:

- `pending` until OpenAI's omni-moderation has looked (checked after the
  response; the sweeper retries one it could not). Only its author gets it, with
  a URL; anybody else gets `photo: null` and never the URL.
- `approved`: everybody who can read the Lobby gets a signed URL (15 minutes).
- `rejected` (a `hide` or a borderline `flag`): its author gets
  `{ status: "rejected", url: null }` ("Your photo wasn't posted."), nobody else
  anything. The post stays, text only; the object is kept 180 days as removed
  content.

Alt text is optional, 200 characters at most. A report on a post covers its
photo, and the reports queue shows it (signed); *Remove post* takes both down.

#### The host's pinned post

`GET | PUT | DELETE /api/events/:id/lobby-pin` (dashboard session), for anybody
the event's organisation lets edit it (`eventPermissions(...).canEdit`; a venue
owner who only operates the event cannot). One per event, 1–500 characters,
editable and unpinnable until the Lobby closes (then **409**). Shown on the list's
first page, the room's card and the pins as `pinned: { id, body, host,
createdAt, updatedAt }`, where `host` is the organisation's public name (or
"Organizer") — never the person who wrote it, who is recorded only in
`written_by` and the audit log (`lobby.pin.set`, `lobby.pin.edit`,
`lobby.pin.clear`, resource `event`).

#### Alerts

`GET`/`PUT /events/:eventId/board/alerts`: `{ offersMatch, replies, hostPosts }`,
all `false` until turned on, for this event only; a PUT changes the keys it
sends (an unknown key is 400). The discovery alerts are opt-in; they gate pushes,
never the bell:

| Switch | Push `type` | Sent when |
|---|---|---|
| `offersMatch` | `board_match` (push only) | an offer with a sub-kind is posted and you have a live search for what it answers (ride↔ride, spots↔buddy, ticket↔ticket); never to somebody kept apart from the offerer (a block, a closed conversation, a friendship, or otherwise) |
| `replies` | — | gates nothing since 2026-11-06; stored and returned so an installed build's PUT still works |
| `hostPosts` | `board_host_post` (push only) | the host's pinned post goes up or its words change |

The Lobby's own pushes say "Lobby" as the title and the event as the iOS
subtitle, carry no pseudonym and no words of a post, and carry `eventId` plus
`postId` (or `hostPostId`) so the tap opens the post. **An ask on your post
(`board_request`) and a yes to yours (`board_request_accepted`) are always pushed**
(owner, 2026-11-06): they are one person to another, so no per-event switch
holds them back, only the account's `matches` preference, as before the Lobby.
`board_match` keeps its throttle.

**A taken-down post is told to its author** (SV9). When a moderator removes a
post, or the automatic check takes one down, its author gets a
`board_post_removed` push ("Your Lobby post was taken down", no words of the
post), a bell row of that kind (`data: { type, eventId, postId }`), and
`board:postRemoved` `{ eventId, postId }` on their own `user:` room (see
`docs/SOCKET_EVENTS.md`). Only when that action is what took the post down: their
own withdrawal tells nobody, and a post already withdrawn that a moderator then
marks removed tells nobody either. `GET /events/:eventId/board` carries
`takenDown`: `[{ id, kind, body, createdAt, takenDownAt }]`, the caller's own
removed or hidden posts (at most 20, newest first, never anybody else's), so the
app can show the state. Additive and optional.

**Blocks apply both ways.** A post by somebody who blocked you, or whom you
blocked, is not on your Lobby; asking on one is refused exactly as asking on a
post that is gone; and an ask from somebody blocked either way is left out of
your incoming list.

**A post is checked before it is stored** (SCRUM-301). The text gets the room's
checks: the keyword filter, contact details, then OpenAI within one second. A
room message that fails is stored hidden and counted toward a mute (except a contact detail, which is hidden but not counted). The Lobby has
no moderation queue, so a failing post is refused with **422** and never stored.
Contact details say what was found (*"This looks like a phone number. Everyone in
the Lobby goes by a nickname, so contact details can’t go in it."*). Anything else reads
*"This can’t go in the Lobby."*, which tells a poster nothing about the filter.

If OpenAI doesn't answer inside the second, the post goes up, as a room message
does. Then, as in the room, it is looked at again without the time limit, and
taken down (`moderation_status = "hidden"`) if it would have been refused. A
request's `message` gets the same checks as a post and returns the same **422**.
It has no second look, because a request has nowhere to be hidden later.

**An author can withdraw their own post** with `DELETE /events/:eventId/board/:postId`.
It is soft (`deleted_at`): the post leaves every Lobby read, requests filed against
it stop counting toward their senders' caps, and `GET /board/requests` returns its
`body` as `null`.

#### Reporting, blocking and removal (SCRUM-322)

| Method | Endpoint | Who |
|--------|----------|-----|
| POST | `/events/:eventId/board/:postId/report` | Anyone who was ever this event's audience — an RSVP of any answer (one later changed to not going included) or a save — or who has an ask on the post |
| POST | `/events/:eventId/board/:postId/block` | The same |
| POST | `/board/requests/:requestId/report` | Either of the ask's two people |
| POST | `/board/requests/:requestId/block` | The same |

The Lobby never gives the client a user id, so a person is reported and blocked
**by the post or the ask they wrote**. The server resolves who and never returns
it — not in these responses, and not later in `GET /users/blocked`, which lists
an opaque ref (below). Anything the caller could not have seen, including no
such post or ask, is the same **404** body as a missing one, so the routes cannot
be used to probe ids. Your own post is **400**.

**These stay reachable when the Lobby does not.** They are safety actions, so
neither the doors nor a block closes them: somebody reading a message after the
night began, or who has just been blocked by its author, can still report it and
block back. A withdrawn or removed post can be reported too — the person most
motivated to take a post down is the one about to be reported for it.

- **Reports** take `{ reason, description? }`, with `reason` one of `harassment`,
  `hate_speech`, `inappropriate_content`, `spam` or `other` (the app's message
  reasons), and `description` up to 500 characters. They return
  `201 { reported: true }`. They land in `message_reports` (`message_type`
  `board_post` / `board_request`), so they show in the admin reports queue beside
  room messages and DMs, as "Lobby · offer", "Lobby · seeking", "Lobby · chat" or
  "Lobby ask", with how many reports name the same thing. An ask is reported
  about whichever of its two people did not file it.
- **One report per person per post or ask while it is pending.** A second tap is
  the same `201` and no new row (a partial unique). Reports are limited to 20 a
  minute and **30 a day** per person, in total across every report door (one
  `report-day` bucket, SCRUM-1050) — a queue showing a hundred of each kind,
  most severe first, is otherwise one script away from burying everybody else's.
- **The evidence is kept.** A report stores the words as they were when it was
  filed (`excerpt`), and stamps the post `moderation_status = "reported"`.
  Account erasure deletes only posts with no status, so a reported post is kept
  (and taken off the Lobby) until it is reviewed, and an ask somebody reported
  keeps its message until then. Dismissing the last pending report on a post
  clears the stamp.
- **Blocking** is exactly `POST /users/:userId/block` once the person is known:
  the same transaction and the same `{ blocked: true }`. Lobby asks between the
  two are left as they are — hidden from the blocker, not acceptable, and read by
  the asker as an ask on a withdrawn post.
- **Removal** is the queue's *Remove post* on a Lobby-post report. It marks the
  post `moderation_status = "removed"` — whether or not its author had already
  withdrawn it — and sets `deleted_at` if it was still up, which takes it off
  every Lobby read and lapses the asks filed against it. It records
  `report.remove_message` in `audit_logs` with the post's id and `removed: true`,
  or `removed: false` when the post was already removed. A post erased with its
  author's account cannot be removed (the button is not offered; the action is
  refused). Asks are not removable: an ask went to one person, like a DM, so the
  lever there is the person.

#### Asking somebody

**You cannot cold-request a person who has not posted**, and that is structural
rather than a check: a request is filed against a post, `board_requests.post_id`
is required, and the recipient is read off the post. There is no field in which
to name somebody, so there is no path that forgets the rule.

**One ask per post, ever.** A second ask on a post you have asked before is
**409** *"You have already asked — give them a moment"*, whatever became of the
first — waiting, declined, withdrawn or accepted. It used to be refused only
after a decline, with *"They have already answered this one"*, and that sentence
was the decline delivered: the only answer a re-ask can be refused after is a no.
Refusing after a decline but not after a withdrawal fails the same way one step
later, since a declined ask can be withdrawn and re-asked. So every re-ask gets
the sentence a double tap gets.

A request on a **`chat`** post is **422** — it asks nothing of anybody, so there is
nothing to ask to join.

Blocks are consulted **in both directions**, and the refusal is the same sentence
as a deleted post. Telling the asker they have been blocked tells them a fact
about somebody else's decision, which is the one thing a block should not leak.

#### Answering

`accept`, `decline` and `withdraw`. The last is the asker's alone, and
`withdrawn` is a separate status from `declined` because afterwards, which of the
two people ended it is the thing worth knowing.

**A decline is never delivered to the asker.** Nothing is pushed, and nothing the
asker reads changes. In their `GET /board/requests` a declined ask is
`status: "pending"`, `decidedAt: null`, `live` while its event and post are, and
it lapses with them like any unanswered ask; it sorts with the pending ones. It
still counts toward their five outstanding until it lapses — a decline that
freed a slot would tell somebody at the cap that one of their asks was refused.
Withdrawing a declined ask succeeds exactly as withdrawing a pending one does,
and withdrawing twice succeeds again. Only an accepted ask cannot be withdrawn,
and the asker was told about that one. A withdrawn pending ask becomes
`withdrawn`; a withdrawn **declined** ask keeps the author's `declined` and
`decided_at` — their decision is not the asker's to rewrite — and records
`asker_withdrawn_at`, so the asker sees it `withdrawn` and it frees their slot.

**A block reads as a withdrawn post.** To the asker, an ask to somebody blocked
either way — pending or declined alike — shows exactly as an ask on a post its
author took down: `post.body: null`, `live: false`, and it no longer counts
toward their five. A live ask with the post's words, beside a Lobby that no
longer lists the post, would tell them which of the two had happened.

**`GET /board/requests` pages by what still matters.** Each direction is the live
asks first (newest first), then the settled ones (accepted before withdrawn, or
answered, for the author), then the lapsed ones, up to 50. A lapsed ask stays
`pending` for ever, because nothing closes one when its night ends, so ordering
"pending first" let fifty of them push the accepted asks — the ones with a
conversation behind them — off the page.

**Accepting an offer spends a seat** (SCRUM-514). On an `offer` with a number of
seats, `spacesLeft` drops by one, in the same transaction as the claim and the
conversation: of two accepts racing for the last seat exactly one gets it, and
the other is **409** *"That offer is full"* — said to the author, and the ask
stays pending. A CHECK keeps it from going below zero. An offer that never named
its seats (`spacesLeft: null`) has none to run out of. Asking on an offer
already at `spacesLeft: 0` is the same **409** — the Lobby already shows it
full.

**Every refusal of an accept** (`PATCH /board/requests/:id` with
`action: "accept"`):

| Status | Sentence | When |
|---|---|---|
| 404 | Request not found | No such ask, or not yours to answer or withdraw |
| 403 | Only the person who was asked can answer | The asker tried to accept or decline |
| 409 | That request has already been answered | It is not pending any more (a double tap included) |
| 409 | That post was taken down | Its post was withdrawn or removed, before or during the accept |
| 409 | That event has ended | Its event is over |
| 409 | This request can no longer be accepted | A block either way, **or** a pair whose conversation was closed — one status and one sentence for both, so the answer does not say which |
| 409 | That offer is full | No seat left on the offer |

The claim, the seat and the conversation are one transaction, so any of the
last five leaves the ask pending and the seat where it was.

**A decision is still possible after the doors open**, unlike everything else on
this surface. A pending request holds a slot in the asker's outstanding cap, so
refusing to let it be answered would leave one unanswered ask on a Tuesday
costing a fifth of every future Lobby, for ever.

**Accepting opens a conversation**, pseudonymous and scoped to the event, and it
needs no exception to the co-presence rule. `mayConverse` requires having been in
the same room *and* returns true when a conversation already exists — so opening
one is enough and every later check passes on the strength of the row. The plan
anticipated a distinct conversation kind that graduates; it is not needed.

The conversation carries `origin_board_request_id`, and the reason is worth
stating. `fromMatch` used to be **inferred**: a match snapshots both pseudonyms
and a message-request conversation snapshots neither, so the presence of one told
you which. A Lobby conversation is pseudonymous too — it has to be, because a
conversation without pseudonyms shows real names — so the inference would call it
a match, and the client draws the match opener on anything it calls a match. Two
origins can be told apart by a side effect; three cannot.

#### The handle before the room exists

A pseudonym and a room membership are the same row: `chat_group_members` carries
`anonymous_name`, and socket room access is granted to any member who is not
banned. So there is no way to give somebody a handle without also giving them the
live room — which is gated on presence deliberately, because doors close on
people who did not come.

The Lobby therefore **derives** a handle from `(event_id, user_id)`: stable for
that person at that event, different at the next one, no row and no table. Before
this every Lobby post rendered as the literal string `"Attendee"` — a wall of one
name, on the surface whose whole job is letting people tell each other apart well
enough to agree to travel together.

Check-in then **prefers** that handle when it is free, so the name someone
answered in the Lobby is the name they carry into the room. Preference, not
override: uniqueness is enforced per chat group, and ~6,480 combinations means a
large room collides.

#### What the push says

`board_request` and `board_request_accepted` carry neither the pseudonym nor a
word of what was written. A Lobby request is the one message in this product sent
to somebody who has not agreed to hear from the sender at all, and all of it
renders on a lock screen other people can see. The push says that something
happened; the Lobby says what.

### Reactions

| Method | Endpoint | Behaviour |
|--------|----------|-----------|
| POST | `/chat/groups/:chatGroupId/messages/:messageId/reactions` | Toggles `{ emoji }` |

One toggling call rather than add and remove. A tap is a toggle, and splitting
it makes the client responsible for knowing which state it is in — which it gets
wrong exactly when two devices disagree, and the recovery is a duplicate-key
error or a silent no-op depending on which way it guessed.

The emoji is an allow-list of six. `message_reactions.emoji` is an unbounded
`String` keyed by `(message_id, user_id, emoji)`, so free text would be both an
unbounded write and a channel of arbitrary text under somebody's post that the
moderation pipeline never sees.

The response carries `{ emoji, count, mine }`. The socket broadcast
(`chat:reaction`) carries `{ emoji, count }` and **never who reacted** — each
client already knows its own reaction from its own request. Gated by
`mayWriteToRoom`, the same rule as the two message write paths: a reaction is
participation, so a muted member cannot post a smaller version of what they were
muted for. A refusal carries the **same sentence and `errorCode`** a message
would get (`CHAT_CLOSED` / `CHAT_LOCKED` / `USER_MUTED` / `USER_BANNED`) —
it used to say "This room is not open" with no code for every closed state,
while the post beside it said when the chat had closed (SCRUM-154).

All three return `201 { reported: true }` and are rate limited per user.

**The event route takes no check-in.** Two of the three things worth reporting
about an event — a misleading listing and a dangerous-looking organizer — are
visible from the listing itself, and the point is catching them *before*
somebody travels to a venue. Requiring attendance would restrict reporting to
people who had already taken the risk.

These are **not** moderation flags and are not returned by the admin flag API
above. A flag is the pipeline's opinion about one message; a report is a person
asking for help, and may be about a person or an event rather than a message.
They are read at `/dashboard/moderation/reports`, where an admin can dismiss,
remove the message (group rooms only — `private_messages` has no `deleted_at`),
**delist the event**, or suspend the account.

Delisting sets `visibility = unlisted`: out of the feed, out of search, out of
the city counts, with the room, the RSVPs and the check-ins untouched — so it is
reversible in a way `cancelled` is not. There is no Suspend on an event report,
because `organizer_id` records who *created* the row and for a curated event
that is the admin who curated it.

Until 0.61.0 `user_reports` and `message_reports` were written by these routes
and read by nothing at all. `event_reports` had neither a writer nor a reader
until 0.69.0 — so a person who wanted to report an unsafe venue had no path.

Nothing is returned to the reporter beyond the 201. Replying to a reporter does
not exist yet; see `docs/MODERATION_RESPONSE.md`.

---

## Other

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/categories` | List all categories |
| GET | `/amenities` | The amenity vocabulary — what an event can say it offers |
| GET | `/work-fields` | The eighteen coarse fields of work, as `{ slug, label }` |
| POST | `/checkins/inside` | Which places am I inside — see "POST /checkins/inside" under Venues |
| GET | `/checkins/active` | Get user's active check-ins. Each carries `kind` (`venue_day` is a Go Live: label it by `event.venueName`), `venueId` (the venue a Go Live is at, to extend or go again; null at an event), `expiresAt` (a Go Live's end; null at an event) and `stay`. A Go Live past its end is never listed, swept or not |
| POST | `/notifications/token` | Register push token. Optional `channelSet` (2: the build has the `matches`, `crew` and `after-the-night` channels) |
| DELETE | `/notifications/token` | Remove push token |
| GET | `/notifications` | The notifications centre, newest first |
| POST | `/notifications/read` | Mark notifications read |
| DELETE | `/notifications` | Clear the notifications centre |
| DELETE | `/account` | Delete your own account |

### Amenities

`GET /amenities` returns the seeded vocabulary; `GET /events/:id` returns what
the organizer ticked for that event. **The list endpoint does not carry them** —
the cards draw none, and `/events` is the hottest endpoint in the product.

**A vocabulary, not free text.** `events.house_rules` already exists and is a
different thing: "open bar (from 9)" typed by one organizer and "Free drinks!!"
by another are two facts nothing can group, give an icon, or translate.

**Retired, never deleted.** The foreign key from `event_amenities` is
`RESTRICT`, so an amenity that events reference cannot be removed — deleting one
would rewrite what past events said they offered. `is_active = false` withdraws
it from every picker and leaves history intact.

**Ordering is `sort_order`, not alphabetical**, or "Accessible Entrance" leads
every picker and every event card in the app.

**The organizer asserts; nothing is inherited.** The event stores its own rows
and never reads through to the venue, so a venue editing its list next month
cannot change what last month's event claimed. The venue layer that would
*pre-tick* these is deliberately not built — see `docs/AMENITIES.md`: an unowned
venue has no list to suggest from, and almost no venue is owned yet, so it would
be a permission system and a picker that did nothing.

### The notifications centre

The bell in The Pulse's top bar. `GET /notifications` returns the caller's own
rows, newest first, with the unread count alongside so the bell costs one
request rather than two.

**Cursor, not page.** The list grows at the head — rows arrive while somebody is
reading it — and offset pagination on a list like that silently repeats items,
because page 2 shifts by however many landed since page 1. Same reason chat
messages use a cursor.

**Every row is written by `sendPushNotification`, before the token lookup.** A
push fails to arrive for three reasons that have nothing to do with the
notification being real: notifications turned off in settings, no device
registered yet, and an expired token. All three return early from the sender, so
recording after that point would make this a log of successful *deliveries* —
the opposite of somewhere you look for what you **missed**. Bulk sends record
every recipient, not only the ones with a registered device.

**Bodies are stored as sent, and must stay that way.** The reveal gate already
applies to push titles (`maySeeIdentity`), so a pseudonymous match is
pseudonymous here too. This table must never be given a richer copy of the same
event — that would route around a gate it took three PRs to close.

**Messages are not in the bell.** DMs and room messages have their own inbox —
the Banter list and the Room badge count what is unread — so the feed never
returns `private_message`, `group_message` or `event_checkin`, and nothing writes
them any more. Rows written before that are hidden, and retention removes them.

#### What pushes, and when

| What happened | Who gets a push | On the phone |
|---|---|---|
| A DM | The recipient, when the conversation goes from read to unread; while it stays unread, at most once every 5 minutes, as "N new messages". Titled with the sender's name as the conversation shows it (a match's pseudonym until both swap) and the message's first 100 characters; in a conversation that began as a message request, "New message" / "Open Blend’n to read it", with no name and no words (SCRUM-1266) | One notification per conversation, replaced in place (`dm:{conversationId}`) |
| A room message | **Nobody** | — |
| A reply to your room message | Its author, if still in the room and not in a block with the sender; at most once per room every 3 minutes. `data: { type: "group_message", chatGroupId, senderId, kind }` — `kind` is the room's: `event` (a venue day's room too), `crew` (with `crewId`), `blend` (with `blendId`) or `board_post`; open the tap as that room | `room:{chatGroupId}`, replaced in place |
| A check-in | **Nobody** — the live roster carries arrivals | — |
| An event you RSVP'd to or saved changes time or place, or is cancelled | Going (`event_changed`: time, place, cancel), and maybe, waitlisted and saved (`event_update`) | `event:{eventId}`, replaced in place: only the latest state is true |
| An event you are going or maybe to starts in about an hour | Going and maybe only, not waitlisted or saved, once per event, 60–75 minutes ahead: `event_update`, "Starting in about an hour at {venue}" (no venue: "Starting in about an hour"), no `reason` | `event:{eventId}`, replaced in place |
| An event you are checked in to is cancelled (SV7) | Everyone who was checked in at that moment, once, in batches of 500: `data: { type: "event_cancelled", eventId }`, "This event has been cancelled. You are no longer checked in." Their check-in is already cancelled and their presence closed. They are not sent the going/saved line above as well, so somebody inside and going hears it once. A build that has not declared channel set 2 is sent `event_update` instead (it opens the event), push and bell row alike, as for `event_changed` | `event:{eventId}` on `events`, replaced in place; one bell row of kind `event_cancelled` |
| An organizer announcement | Everyone in the room | Stacked with its event, never replaced |
| Friend request / accepted, match, reveal, Lobby, message request | The person it is about, immediately | One each |
| A crew invite | The friend invited (`crew_invite`, `crewId`), naming nobody | One each |
| "Going together" | Every other crew member who has not muted the crew chat or blocked the planner (`crew_here`, `kind: "crew_plan"`, `crewId`, `chatGroupId`), once per crew per night; "Priya wants to go together. Open the crew to see the night." — no place | One each |
| "We're here" / "With {crew}" at the hold | Every other crew member who has not muted the crew chat or blocked the tapper (`crew_here`, `crewId`, `chatGroupId`, `occurrenceId`, `count`), once per person per night; "Priya and Arjun are in. Hold to Blend’n when you get there." — who is in by first name, never who is not, no place | One each |
| A Mix | Everyone the Mix room lets in, but the person whose like made it (`blend`, `blendId`, `chatGroupId`); no name, nothing about who liked first | One each |
| An event you checked in to ends | Everyone with a check-in row, once per event, at 10:00 on the event's clock the morning after it ends (the first 10:00 after `end_time`: a night ending at 01:00 is asked at 10:00 that day, one ending at 18:00 at 10:00 the next; only events that ended in the last 34 hours; an unknown time zone reads as UTC). `data: { type: "rating_request", eventId }` → the app opens `/rate/[eventId]`. People with a mutual like to rate (blocks excluded) get "rate the people you met"; the rest "rate the night"; somebody who already rated and has nobody to rate is skipped | `rate:{eventId}` on `events`, replaced in place |

A room you muted (`POST /chat/groups/:id/mute`) sends you neither the reply push
nor announcements.

**Quiet hours, 23:00–09:00 on the recipient's clock (SCRUM-1276).** The clock is
the event's zone when the push names an event, else the home city's, else
Asia/Kolkata. In those hours a push is **held, not dropped**: its bell row is
written as above, with `held_until` (not served) set to the next 09:00, and no push
goes out. At 09:00 (within the reminder loop's 5 minutes) a person with held rows
still unread gets **one** push, the newest of them as itself (its kind, title, body
and `data.notificationId`); somebody who read them overnight gets none. A held row
about a conversation that has since closed (an unmatch or a block) or an event that
has already started is passed over. The Lobby's opt-in alerts (`board_match`,
`board_host_post`) have no bell row, so in quiet hours they are dropped; the Lobby
shows them. **Always sent, at any hour:** a DM, a reply to your room message, a
message request and its answer, a crew's "We're here" and "Going together", a
report's outcome, a Lobby post taken down; anything about an event you are going
to or have a check-in row at; and **everything**, any kind, while you have an open
check-in anywhere, so a night out is never muted.

Every push carries an Android `channelId` the app creates — `messages`,
`rooms`, `events` or `offers` ("Offers from venues", a venue's offer only) —
so each can be silenced in system settings, and an iOS
`threadId` that stacks a conversation's or an event's notifications. Chosen by
`deliveryFor` from `data.type`, never by the caller.

`POST /notifications/read` with no `ids` marks all of the caller's. The caller's
`user_id` stays in the filter even when ids are named, so a uuid alone cannot
reach somebody else's row; already-read rows are skipped rather than re-stamped,
because `read_at` answers "when did they see this" and a bell tapped twice must
not move the answer.

### DELETE /account

**Who is deleting (SCRUM-944 (3)).** The body carries one of `password` (a password account), `googleIdToken` or
`appleIdentityToken` (an SSO account: a token issued in the last 15 minutes, linked to this account). A wrong password
is **403** `PASSWORD_INCORRECT`, counted in sign-in's own windows (they share one budget; over it, **429**
`RATE_LIMITED`), and audited; a stale, unlinked or already-used token is **403** `REAUTH_REQUIRED` (a provider token
is taken once). Apple accounts still send
`appleAuthorizationCode` beside it for the revoke. A request with **no** proof is **403** `REAUTH_REQUIRED` whatever
the app version (SCRUM-1242), audited as `account.delete_reauth_failed`, and deletes nothing.

**Anonymises rather than hard-deletes.** `organized_events`, `chat_messages` and
several other relations cascade on `User`, so removing the row would destroy
other people's event and chat history to honour one person's request. Instead
the row is kept, every field on it is scrubbed, `deletedAt` is set, and all auth
is revoked — refresh tokens, push tokens, OAuth links and dashboard sessions.
Sockets the account already had open are closed too (`io server disconnect`),
so a second phone stops receiving its rooms and DMs at once (SCRUM-449).
The account can never be signed back into.

**Body (optional):** `{ "appleAuthorizationCode": "<code>" }`. For an account
that signed in with Apple, the app sends a fresh `authorizationCode` from Sign
in with Apple; after the erasure the server exchanges it at
`appleid.apple.com/auth/token` and revokes the grant at `/auth/revoke` (App
Store 5.1.1(v)). Best effort: with no code, no key configured
(`APPLE_TEAM_ID`/`APPLE_KEY_ID`/`APPLE_PRIVATE_KEY`) or Apple failing, the
account is still deleted, a warning is logged and an `account.apple_revoke`
audit row records the outcome (`revoked`, `skipped`, `failed`). The code must
belong to the account: the `sub` of the `id_token` Apple returns is checked
against the account's linked Apple user id, and a code for a different Apple ID
revokes nothing (`skipped` / `different_apple_id`). The code, tokens and Apple
ids are never stored or logged. `GET /auth/session`'s `appleLinked` says when to
send it. A body that is not exactly this shape (not JSON,
a wrong type, an unknown key) is a 400 `VALIDATION_FAILED`, before anything is
erased: the default action here is erasure. No body, or `{}`, deletes.

That decision has a cost worth stating: **nothing is removed automatically**, so
every column added to `profiles` survives deletion until it is explicitly
scrubbed. `goals` and `looking_for` already survived a release that way.
`__tests__/account-deletion.test.ts` now reads the schema and fails when a field
is neither scrubbed nor listed as deliberately kept.

Scrubbed: name, phone, age, location, bio, occupation, education, interests,
photos, goals, looking_for, **gender, orientations, interested_in,
intent_default, reveal_by_default, work_field**, plus the structured
`user_interests` rows and every `event_match_preferences` row.

Removed from storage, after the transaction: everything the person uploaded
from the app, meaning `profile/<id>/` (photos) and `chat/<id>/` (images sent in
DMs and rooms, SCRUM-428), plus the `chat/sealed/<uuid>` copies their own messages point at
(SCRUM-448). The exception is removed content, kept 180 days
(`docs/RETENTION.md`): an image in a message that moderation hid or flagged,
that someone else deleted, or that someone else reported, where the flag or
report was not dismissed. If that set can't be read, `chat/` is left alone. A failure is logged by user and folder,
and the other folder is still erased. `events/`, `sponsored/` and `claims/` belong to an
organisation's records and stay. A public URL can keep serving from Tigris'
cache until its `max-age` runs out.

Kept: the four settings booleans (how a dead account would behave, not who the
person was), and `event_check_ins` — attendance is the organizer's history too,
and it is the co-presence that keeps a conversation open for someone who
actually met them. What they were *open to* is only theirs, and goes.

A check-in still open is checked out after the transaction, the same way the
person checking out would be (`performCheckout`). The row stays as attendance
and their presence session is closed, but they stop counting as here now in
the live headcount (SCRUM-481).

Kept for 180 days, then purged (IT Rules 2021): a copy of what they registered
with (name, email, phone, date of birth, sign-up method), written in the same
transaction before the scrub. No route returns it. Their Lobby posts that
moderation hid are kept too. See `docs/RETENTION.md`.

---

## Blendn+ (step 11)

Blendn+ is bought in the App Store or Google Play through RevenueCat — never
Razorpay, never in a web view. The app passes **our user id** to
`Purchases.logIn` at sign-in (and `logOut` at sign-out), and RevenueCat's
webhook (`POST /api/webhooks/revenuecat`, server to server, not part of this
API) is the only thing that grants it. The app saying "bought" unlocks nothing:
after a purchase or restore, poll `GET /me/plus` until `active`.

What Plus is: staying live while you're here (Go Live `stay`), your full night
history (`/me/attendance` beyond the latest 3), partner perks and crew extras
(not built yet). A Night Pass is Plus for 24 hours (a second one starts when
the first ends). Never sold: who liked you, more than the caps allow, seeing a
venue without going live, a reveal bypass, boosting.

Where: Blendn+ is gated per city. A city that is not gated is in its launch
season and every Plus feature is everyone's — "stay" simply works. The first
time a gated city's gate would stop somebody whose account was here, and out,
in the 90 days before that city flipped,
they get a 14-day trial instead (once per account); and three new people who
joined through your invite link and have each been to a different event with
others there earn a month (each friend counts once; at most 3 a year).

### GET /me/plus

```json
{ "success": true, "data": {
  "active": true,
  "gated": true,
  "product": "plus",
  "source": "apple",
  "expiresAt": "2026-11-10T09:00:00.000Z",
  "changedAt": "2026-10-27T09:00:00.000Z",
  "plan": "yearly"
} }
```

`plan` is `monthly`, `quarterly` or `yearly`: the store plan of the described
subscription (the live one, else the store purchase that ended last), from the
`product_id` of its newest RevenueCat delivery (`blendn_plus_yearly` on Apple,
`blendn_plus:yearly` on Google, docs/IAP-SETUP.md). A `PRODUCT_CHANGE` is skipped:
it names the product being left, and the new plan counts from the renewal that
bills it. Always present, and `null` when not known: a grant, a Night Pass, no
purchase, a store row with no delivery on record, or a product we do not sell.

`changedAt` is the latest `updated_at` over every `plus` and `night_pass` row the
person has, **including rows that have not started** (a Night Pass stacked on a
grant), or `null` with none. Additive: a new value means "ask again".

**`state` and `grant` are optional, and omitted when the data does not say.**
`state` is where a store subscription or Night Pass stands, read from the newest
RevenueCat delivery about that purchase and the clock: `active`; `cancelled`
(auto-renew off, access runs to `expiresAt`); `grace` (a billing issue, inside
the store's grace period); `hold` (Google's account hold: a billing issue with no
grace period, not live); `paused` (a scheduled pause: the store has paused the subscription from the next renewal, and access runs to `expiresAt` — `active` can still be `true`); `expired`; `refunded` (a store refund ended
it). It is also sent when nothing is live (`active: false`, `state: "expired"` or
`"refunded"`), for the latest store purchase. `grant` is `trial` or `referral`
when the live access is one of our free months (our `plus-trial:` and
`plus-referral:` rows); a grant has no `state`, and a store purchase has no
`grant`. Neither is guessed: a purchase with no delivery on record, a delivery
that says nothing (`TEST`, a transfer) and an account with no purchase send
neither field.

`gated` says whether Blendn+ is for sale to this person at all: gated in the
city of their latest night (where they are checked in now counts as that). When it is false
(a launch season) the app sells nothing and says Plus is free there; plans
show only after `PLUS_REQUIRED`, a `lockedCount`, or `gated: true`.
`product` is `plus` or `night_pass`; `source` is `apple`, `google` or `grant`
(the trial, a referral month). `expiresAt` is when the row that lasts longest
ends. `no-store`: never cache it; 60 a minute per person (the paywall polls every 3 s for a minute at most). It is not a gate — every Plus feature is
checked on the server.

### POST /me/plus/paywall-events

```json
{ "event": "shown", "trigger": "go_live_expiry" }
```

`event`: `shown`, `dismissed`, `purchase_started`, `purchased`, `restored`.
`trigger`: `go_live_expiry`, `second_event`, `first_match`, `recap`, `perk`,
`profile`. Measurement only (`product_events`, one row per person, day, step and
trigger). The cooldowns are the app's: at most one automatic paywall a session,
never during onboarding, check-in or chat. 400 for anything off these lists.


## Regulars, offers and the offer code (step 12)

A venue on Venue Pro can send an offer — "First drink on the house, Thu–Sun
before 10" — to its **regulars**: people who came on 3 or more nights in the
last 30, counted from the venue's claim on (a host's event there or its own
live room; staff never count; accounts under 30 days old and anyone with
"Offers from places" not on never are; it is off by default). The venue picks the words; we pick who,
and the venue never learns who. It is told how many each offer reached as a
band (5–9, 10–24, 25–49, 50+), and how many were opened and redeemed only as
totals across its offers, published once a week, each held back when it or
the rest is under 5. An audience under 5 is refused with one fixed sentence.

The push says **"You have a new offer" / "Open Blendn to see it."** — no
place, no words. Its `data` is `{ type: "venue_offer", offerId }`, on the
Android channel `offers`; the bell stores the same two lines. Open the offer
with `GET /offers/:offerId`. **The push goes only to someone who said yes to
offer notifications** (`PUT /me/offers { "pushes": true }`, SCRUM-628): an
offer is a promotion, and App Store guideline 4.5.4 allows its push only after
a yes given in the app. Without it the offer still arrives — the bell line and
`GET /offers` — with no push.

### GET /offers

```json
{ "success": true, "data": { "offers": [ {
  "id": "…", "venue": { "id": "…", "name": "Toit", "venueType": "brewery", "timezone": "Asia/Kolkata" },
  "text": "First drink on the house, Thu–Sun before 10",
  "sentAt": "2026-10-11T12:00:00.000Z", "redeemedAt": null, "endsAt": "2026-10-18T12:00:00.000Z",
  "state": "live"
} ] } }
```

Newest first, at most 50. `state`: `live` (the pass can be shown), `redeemed`,
`ended` (past its end, ended by an admin, or the venue was retired or changed
hands). Reading the list opens nothing. `venue.venueType` is the venue's type
(a `venue_type` value, as on `GET /venues/:venueId`), so the pass can draw its
tile; null when the venue has none. `venue.timezone` is the venue's IANA zone,
so the pass's day and clock ("Valid today, till 11 PM") are the venue's, never
the phone's. The same `venue` comes on `GET /offers/:offerId`.

### GET /offers/:offerId — the offer and its offer code

The first call is what the venue's "opened" counts. While `live`, `pass` is
`{ code, rotatesAt }`: six characters that change every 30 seconds. Draw the
pass live around it, ask again before `rotatesAt` while it is on screen, and
hide the code if no fresh answer has come by then. Staff type the code on the
dashboard's door screen and tap "Redeemed"; the next answer says `redeemed`.
A screenshot's code stops working within a minute, and a pass redeems once.
`used_tonight`: another of this venue's passes was redeemed tonight (one a
night). 404 for an offer you were not sent, the same as for none. `no-store`.

### POST /offers/:offerId/report

`{ "reason": "offensive" | "misleading" | "spam" | "unsafe" | "other", "description"?: "…" }`
— into the reports queue with the offer's words as they read. 404 for an offer
you were not sent; 409 `CONFLICT` while your earlier report is pending.

### GET / PUT /venues/:venueId/regular — your choices about a venue

```json
{ "known": true }
{ "offersMuted": true }
```

Answers `{ known, offersMuted, ownerName, regulars: { active, eligible } }`. `known` is "Let this venue know
I'm a regular", given to the organisation that runs it now (`ownerName`): it
sees your first name and your nights there in the last 30, and can greet you;
off, it sees nothing of you again, from the next request. A new owner sees
none of an earlier owner's yeses. `regulars.active` is whether the venue has the regulars feature on: **false for every venue** until its dashboard toggle exists, so show no regulars UI. `regulars.eligible` is whether you would count as a regular now (3+ nights here in the last 30, counted from the venue's claim): your own nights only. `offersMuted`: no offers from this venue,
kept across a change of owner. Each field must be a real boolean, at least one
per PUT; a missing one is left as it is, so "Maybe later" sends nothing. None
of these choices is written to the audit log. `known: true` — 409
`VENUE_UNCLAIMED` while nobody runs the venue on Blendn, 403 `AGE_RESTRICTED`
without an adult age on file. 404 for no such venue.

### GET / PUT /me/offers — "Offers from places" and offer notifications

`{ "enabled": false, "pushes": false, "regulars": { "active": false } }` for an account made since S-5.

- `regulars.active` (additive, 2026-10-24) — whether the regulars feature is on
  anywhere for this person. **False everywhere** until a venue or organizer can
  switch it on (the owner deferred the feature, 2026-10-17); the app shows
  "Offers from places" only when it is true. The same answer as a venue's
  `regulars.active` on `GET /venues/:venueId/regular` (`regularsActive`), and
  the gate on sending: the dashboard's `sendOffer` refuses every send while it
  is false (`reasonCode: REGULARS_INACTIVE`), so nobody gets an offer before the
  app shows them the switch to turn offers off.

- `enabled` — one switch for every venue: off, no venue's offer reaches you.
  **Off until turned on** (S-5, 2026-10-24: promotional consent is opt-in;
  `profiles.offers_from_places` defaults false). Accounts made before then
  keep the `true` they were given; changing that is a product decision.
- `pushes` — offer notifications. **Off until you say yes** (SCRUM-628), for
  every account: ask in context, the first time an offer exists for the
  person, never in onboarding. Off, offers still arrive with no push. The yes
  is stored with when it was first given (`profiles.offer_push_consent_at`; a
  second yes keeps it); a no clears it. Independent of `enabled`.

PUT changes what it is given and answers both: each must be a real boolean, at
least one per PUT (`{}` is 400), so "Not now" sends nothing.
