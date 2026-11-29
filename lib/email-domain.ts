/**
 * Email and domain helpers with no Node import, so a client page can use them.
 *
 * Moved verbatim from lib/org-invites.ts (SCRUM-1534): that module imports
 * `crypto` for invite tokens, and app/apply importing it shipped Next's Node
 * polyfills to the browser, whose eval probe the enforced CSP reports. Server
 * code may keep importing these from lib/org-invites, which re-exports them;
 * client code imports them from here (__tests__/client-no-node-crypto.test.ts).
 */

export function emailDomain(email: string): string | null {
  const parts = email.trim().toLowerCase().split("@")
  if (parts.length !== 2) return null
  const [local, domain] = parts
  if (!local || !domain) return null
  return normaliseDomain(domain)
}

const DOMAIN_SHAPE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/

/**
 * Reduce anything a user might paste to a bare apex domain.
 *
 * People type `https://www.acme.com/about` into a field labelled "domain", and
 * a claim on that string would never match the DNS lookup.
 */
export function normaliseDomain(raw: string): string | null {
  let d = raw.trim().toLowerCase()
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, "") // protocol
  d = d.split("/")[0].split("?")[0] // path, query
  d = d.split("@").pop() ?? d // pasted an address
  d = d.split(":")[0] // port
  d = d.replace(/^www\./, "").replace(/\.$/, "")
  return DOMAIN_SHAPE.test(d) ? d : null
}

/**
 * Free-provider addresses, matched as whole domains.
 *
 * A substring match would class `gmail-marketing.com` as free and reject a real
 * company. The list is deliberately short: it exists to decide whether an
 * applicant must supply extra proof, not to be exhaustive — anything missing
 * simply gets the easier path, and a human still reviews it.
 */
const FREE_PROVIDERS = new Set([
  "gmail.com", "googlemail.com",
  "yahoo.com", "yahoo.in", "yahoo.co.in", "ymail.com",
  "outlook.com", "hotmail.com", "live.com", "msn.com",
  "rediffmail.com", "rediff.com",
  "proton.me", "protonmail.com",
  "icloud.com", "me.com",
  "aol.com", "zoho.com", "mail.com", "gmx.com", "yandex.com",
])

export function isFreeProvider(domain: string): boolean {
  return FREE_PROVIDERS.has(domain.trim().toLowerCase())
}

export type OnboardingTier = "domain" | "needs_proof"

/**
 * Which tier an application starts in.
 *
 * The tier decides what must be *supplied*, never whether a human looks — a
 * human always looks. An unparseable address falls to `needs_proof` rather
 * than failing open.
 */
export function onboardingTier(contactEmail: string): OnboardingTier {
  const domain = emailDomain(contactEmail)
  if (!domain) return "needs_proof"
  return isFreeProvider(domain) ? "needs_proof" : "domain"
}
