# Organisations, onboarding, and access

How a host gets onto Blend'n, proves it is who it says, and lets colleagues in.

## The model

A host is a **company, not a login**. Before v0.18.0 `events.organizer_id` and
`venues.owner_id` pointed at a `User`, which meant Byg Brewski *was* one
person's account: their colleagues could not help, and if that person left the
venue was orphaned.

Everything is now an `organisations` row, including a sole trader — `kind`
distinguishes them, so an individual organizer exists with one member and no
GSTIN while a venue owner must be a company. A uniform shape beats a
user-or-org union at every call site.

```
organisations
├── organisation_members          who may act for it (owner / admin / staff)
├── organisation_domains          domains it has proved it controls
├── organisation_invites          outstanding invitations
└── organisation_join_requests    people asking to be let in
```

`events.organizer_id` is still written. It answers "who created this", which is
a different question from "who is accountable", and stays useful for audit and
for a member's own event list.

## Two permission resolvers, deliberately apart

| Resolver | File | Question |
|---|---|---|
| `eventPermissions(actor, event)` | `lib/rbac.ts` | May this person operate this event? |
| `orgPermissions(role)` | `lib/org-permissions.ts` | May this person change who is in this company? |

They were merged once, and the result was `canManageEvent` and
`canModerateChat` contradicting each other with a venue owner locked out of
every chatroom. Keep them apart.

**Event access** resolves on organisation membership:

| actor | condition | edit | operate |
|---|---|---|---|
| `app_admin` | always | ✅ | ✅ |
| host | member of the organising org | ✅ | ✅ |
| venue owner | member of the venue's owning org | ✗ | ✅ |

**Org management** resolves on the member's `org_role`:

| | manage members | edit org | verify domain | delete org |
|---|---|---|---|---|
| owner | ✅ | ✅ | ✅ | ✅ |
| admin | ✅ | ✅ | ✗ | ✗ |
| staff | ✗ | ✗ | ✗ | ✗ |

Running events is deliberately absent from the second table: *every* member can
operate events, which is what "staff run events" means.

`canVerifyDomain` is owner-only because verifying a domain is what unlocks
restricting invites to it — whoever controls the domain controls who can be
invited without an override.

## Onboarding

```
/apply  →  confirm email  →  admin review  →  approved
```

Submitting creates **no account**. It creates an
`organiser_onboarding_requests` row; approval is what creates the organisation,
the `User`, and the membership joining them, in one transaction. A user with no
org is locked out of every screen, and an org with no members is unreachable,
so it is all three or none.

### The anti-spam gate

Three things guard the public form, in increasing order of how much they help:

1. **IP rate limit** — 3/hour. Stops the trivial script.
2. **Tier gate** — a company-domain email advances as-is; a free-provider
   address (gmail, yahoo, outlook, rediffmail, proton…) must also carry a
   GSTIN **or** a website before it can be submitted.
3. **A human reads every one.**

(3) is the real defence. (1) and (2) exist so a human is not reading four
thousand rows.

The tier decides what must be *supplied*, never whether a human looks.

### GSTIN

Validated by **checksum only** — 15 characters, state code + PAN + entity + `Z`
+ check digit (`lib/gstin.ts`). There is no free official verification API; the
GST portal requires GSP accreditation, and confirming a GSTIN belongs to a
named business means a paid provider.

The review queue shows the checksum result and says *"Not verified as
registered."* Provider lookup is a seam, not a dependency.

### Approving

Creates the org (status `verified`), the user, and an `owner` membership. The
new user gets a random password nobody is told; the approval email carries a
**single-use set-password link** (24 h, the forgot-password token) and never a
password — an email is forwarded, quoted and indexed (SCRUM-134). If the
applicant already has an *attendee* account, it is promoted rather than
duplicated — their **password is not reset** and no link is issued, since
overwriting it would lock them out of the mobile app mid-session.

A verified company-domain email is pre-claimed as an
`organisation_domains` row, so nobody proves the same thing twice — unless
another org already holds that domain, in which case it is skipped.

## Domain verification

DNS TXT on the apex:

```
Type   TXT
Host   @
Value  blendn-verify=<token>
```

The email fallback exists for venues who cannot edit their own DNS: a token
sent to `admin@` / `postmaster@` / `webmaster@` / `hostmaster@` at that domain,
at most 5 a day per domain and 20 a day per organisation.
Weaker, but those addresses are not self-serve either. It will **only** ever
target a role address — sending to an address the claimant types in would
verify nothing at all.

`@@unique([domain])` on `organisation_domains` is load-bearing. Without it two
organisations could each verify `bygbrewski.com`, and each would then
auto-accept the other's staff.

Verification unlocks *restricting* invites. An org without a verified domain
can still invite; it just cannot restrict.

## Invites

**You cannot stop an org admin inviting whoever they like.** That is their
company's call, exactly as it is in Slack or Notion, and a design that pretends
otherwise is theatre. What is actually enforced:

- invites **restricted to the verified domain by default**
- an out-of-domain invite requires a typed reason, which lands in `audit_logs`
- an invited person joins at **the invited role**, never higher
- an owner invite can only be sent by an owner
- every invite, acceptance and role change is attributable

The token is the sensitive surface — it grants access to a company's dashboard:

| Property | Why |
|---|---|
| stored as SHA-256 | a database dump yields hashes, not usable invitations |
| bound to the invited address | a forwarded link is not a way in |
| single-use | claimed with `updateMany … accepted_at: null`, so two concurrent clicks make one membership |
| 7-day expiry | a link living forever in an inbox is a way in for whoever inherits it |

Accepting requires being **signed in**. An invite is permission to join a
company, not a way to mint a login.

## Request to join

Someone with an address on a verified domain can ask for access. **The org's
own admin approves**, not the platform, and always at `staff`. The address has to
be confirmed (`User.emailVerified`), both to ask and to be approved; anyone else
comes in by an emailed invite.

Auto-join was rejected: a verified domain proves the company owns the domain,
not that every address on it should reach the dashboard. Granting more than
`staff` from a request would make domain verification an escalation path.

## Guard rails worth knowing

- The **last owner** cannot be demoted or removed. Losing them leaves an org
  nobody can administer, including the person who did it.
- An **admin cannot promote to owner** or change an owner's role — otherwise
  the admin tier is the owner tier with an extra click.
- `app_admin` is **not** silently granted org management. Platform admins use
  `/dashboard/organisations`; an admin acting on the host screen would be
  recorded as though the org's own owner did it.
- Suspending an org is reversible and **does not delete**. Deleting a host
  would take every event, check-in and message belonging to the attendees who
  went.

## Suspension means something

For a year it changed a badge (SCRUM-8). Now `setOrganisationStatus(id,
"suspended", reason)` does two things in one transaction:

- **the org's published events flip to `draft`**, remembered in
  `events.pre_suspension_status`. Every attendee surface already hides a draft
  — the feed, the SQL search, `GET /events/:id` (404), RSVP, the door, reminder
  pushes — so nothing is re-derived per surface. The room closes too: a draft
  has no joinable chat, counter or roster (`lib/socket-auth.ts`,
  `chatWindowState` → `hidden`, the REST roster → 404). RSVPs and check-ins
  are left in place.
- **the membership stops loading.** `activeMembership` in
  `lib/org-membership.ts` is spread into every read of a person's memberships
  (`__tests__/membership-reads-are-scoped.test.ts` fails the build on one that
  is not), so `actorFor` returns no org, `eventPermissions` denies, the events
  list is empty (there is no creator arm to bring their own rows back,
  SCRUM-1250), exports, ⌘K, venue management, claim filing and event
  creation all close. `getMyOrgs` is the documented exception: it lists the
  suspended org so the org page — and the banner on every dashboard page — can
  say why, in the admin's own words (`organisations.suspension_reason`).

People who had RSVP'd to a hidden event not yet over are told once, after the
commit, through `notifyEventUpdate` ("This event is no longer available").

**Reinstating** (`"verified"`) flips back only rows still `draft` with the
memory set — an admin who cancelled one of them meanwhile wins — and clears the
reason. Nobody is told twice.

Personal suspension (`User.suspended_at`) is the separate thing it always
was; a suspended host can still sign in and reset a password.

## Screens

| Route | Who | What |
|---|---|---|
| `/apply` | public | the application form |
| `/apply/verify` | applicant | confirms the email token |
| `/invite` | invitee | accepts an invitation |
| `/verify-domain` | whoever reads the role mailbox, no sign-in | confirms the domain token (`POST /api/org/domains/verify`) |
| `/dashboard/onboarding` | platform admin | the review queue |
| `/dashboard/organisations` | platform admin | every org, suspend/reinstate |
| `/dashboard/organisation` | host | members, invites, domains, join requests |

## Email

`lib/email.ts` — Resend's REST API over `fetch`, no SDK.

```
RESEND_API_KEY=re_...
EMAIL_FROM="Blend'n" <hello@blendn.app>
```

Send from **`blendn.app`**, not the parent company domain: the recipient applied
to Blend'n, and a mail from a domain they have never heard of — asking them to
click a link to set a password — reads as phishing.

**Not a no-reply address.** The decline template ends *"reply to this email with
more detail about your organisation"*, and someone declined at onboarding is
exactly the host worth hearing back from.

Resend only *sends*. Verifying the domain via DNS does not create a mailbox, so
`hello@blendn.app` will send perfectly well while every reply hard-bounces —
mail hosting on the domain is a separate thing to set up.

If marketing email is ever added, put it on its own subdomain. Spam complaints
there would otherwise poison the sending reputation of the domain carrying
password and invite mail.

**Unconfigured is a first-class state.** Without `RESEND_API_KEY` and
`EMAIL_FROM` every flow still completes; the caller gets
`{ sent: false, reason: "not_configured" }` and the dashboard shows the invite or
set-password link to pass on by hand. What must never happen is a silent
swallow — an invite reporting success while nothing was sent leaves someone
waiting for a mail that is not coming.

**Staging only mails the allowlist.** Outside Railway's `production` environment, `sendEmail` delivers only to `blendn.app`, `matrixsociallabs.com`, `resend.dev` and exact addresses in `EMAIL_ALLOWLIST`; anything else returns `not_configured` (SCRUM-452).

## Tests

| File | Covers |
|---|---|
| `__tests__/org-permissions.test.ts` | the org-role matrix |
| `__tests__/event-permissions.test.ts` | the event matrix, every row |
| `__tests__/org-invites.test.ts` | token single-use, recipient binding, domain policy, tier gate |
| `__tests__/domain-verify.test.ts` | TXT matching, chunked records, role addresses |
| `__tests__/gstin.test.ts` | checksum |
| `__tests__/integration/event-permissions.itest.ts` | the real query shape against real rows |

The invite rules are asserted before they are written, because the two worst
failures here — a token that still works after use, and a token that works for
whoever holds it — both look like success in manual testing.
