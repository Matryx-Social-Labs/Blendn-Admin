import { test, expect, type Page } from "@playwright/test"

/**
 * The enforced CSP files no report on the pages that build zod schemas
 * (SCRUM-1534, Sentry BLENDN-ADMIN-R).
 *
 * The policy on /login and /dashboard forbids eval (next.config.ts; this lane
 * runs the production server, so it is the real header). zod v4 probes
 * `new Function("")` the first time an object schema is built; the throw is
 * caught and the form works, but the browser still reports the violation, once
 * per page load and on every sign-in. `instrumentation-client.ts` turns the
 * probe off. This spec listens for `securitypolicyviolation` from before any
 * page script runs, so it fails on any blocked eval, from zod or anything else.
 *
 * No form is submitted: the sign-in budget belongs to sign-in.spec.ts.
 */
type Violation = { directive: string; blockedURI: string; sourceFile: string }

async function watchViolations(page: Page) {
  await page.addInitScript(() => {
    const seen: Violation[] = []
    ;(window as unknown as { __cspViolations: Violation[] }).__cspViolations = seen
    document.addEventListener("securitypolicyviolation", (e) =>
      seen.push({ directive: e.effectiveDirective, blockedURI: e.blockedURI, sourceFile: e.sourceFile })
    )
  })
}

async function violationsAfterLoad(page: Page) {
  await page.waitForLoadState("networkidle")
  return page.evaluate(() => (window as unknown as { __cspViolations: Violation[] }).__cspViolations)
}

test("/login files no CSP violation", async ({ page }) => {
  await watchViolations(page)
  const response = await page.goto("/login")

  // The enforcing header, or this spec proves nothing.
  expect(response?.headers()["content-security-policy"]).toMatch(/script-src [^;]*'self'/)
  expect(response?.headers()["content-security-policy"]).not.toContain("'unsafe-eval'")
  await expect(page.locator("#email")).toBeVisible()
  await page.locator("#email").fill("someone@example.com")

  expect(await violationsAfterLoad(page)).toEqual([])
})

test.describe("signed in", () => {
  test.use({ storageState: "e2e/.auth/organizer.json" })

  test("the new-event form files no CSP violation", async ({ page }) => {
    await watchViolations(page)
    const response = await page.goto("/dashboard/events/new")

    expect(response?.headers()["content-security-policy"]).not.toContain("'unsafe-eval'")
    await page.locator(`input[name="title"]:visible`).fill("e2e csp check (never saved)")

    expect(await violationsAfterLoad(page)).toEqual([])
  })
})
