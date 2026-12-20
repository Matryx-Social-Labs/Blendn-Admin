import type { Frame, Page, Request } from "@playwright/test"

const QUIET_MS = 150
const POLL_MS = 25
const SETTLE_TIMEOUT_MS = 15_000

/**
 * `page.goto` that returns once the page has loaded and no request has been open for 150 ms
 * (SCRUM-1594). It replaces `waitUntil: "networkidle"`, which waits a fixed 500 ms of quiet:
 * measured on 185 page loads in CI, both saw the same page every time (sideways overflow, element
 * count and text under main) and this one about 62 s sooner (run 50657873182). Plain `load` is not
 * enough: 36 of those pages were still filling in after it.
 *
 * Requests are counted by Playwright's own networkidle rules: favicon and eventsource excluded,
 * and a frame's requests forgotten when it starts a new document or detaches. `timeout` bounds the
 * load (unset: the config's navigation timeout) and, separately, the quiet after it (unset: 15 s).
 */
export async function gotoSettled(page: Page, path: string, { timeout }: { timeout?: number } = {}): Promise<void> {
  const settleWithin = timeout ?? SETTLE_TIMEOUT_MS
  const open = new Set<Request>()
  let last = Date.now()
  const forget = (frame: Frame) => {
    for (const r of open) if (r.frame() === frame) open.delete(r)
  }
  const started = (r: Request) => {
    if (r.resourceType() === "eventsource" || /\/favicon\.ico(\?|$)/.test(r.url())) return
    if (r.isNavigationRequest()) forget(r.frame())
    const from = r.redirectedFrom()
    if (from) open.delete(from)
    open.add(r)
    last = Date.now()
  }
  const ended = (r: Request) => {
    if (open.delete(r)) last = Date.now()
  }
  page.on("request", started)
  page.on("requestfinished", ended)
  page.on("requestfailed", ended)
  page.on("framedetached", forget)
  try {
    await page.goto(path, { waitUntil: "load", timeout })
    const loaded = Date.now()
    while (open.size > 0 || Date.now() - last < QUIET_MS) {
      if (Date.now() - loaded > settleWithin) {
        const still = [...open].map((r) => `${r.resourceType()} ${r.url()}`).join(", ")
        throw new Error(`gotoSettled(${path}): ${open.size} request(s) still open ${settleWithin} ms after load: ${still}`)
      }
      await page.waitForTimeout(POLL_MS)
    }
  } finally {
    page.off("request", started)
    page.off("requestfinished", ended)
    page.off("requestfailed", ended)
    page.off("framedetached", forget)
  }
}
