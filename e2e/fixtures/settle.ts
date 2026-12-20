import type { Frame, Page, Request } from "@playwright/test"

const QUIET_MS = 150
const POLL_MS = 25
// Under the 45 s test timeout, so a page that never goes quiet fails here, saying what is still open.
const SETTLE_TIMEOUT_MS = 30_000

/**
 * `page.goto` that returns once the page has loaded and no request has been open for 150 ms
 * (SCRUM-1594). It replaces `waitUntil: "networkidle"`, which waits a fixed 500 ms of quiet:
 * measured on 178 page loads in CI, both saw the same page every time (sideways overflow, element
 * count and text under main) and this one 73 s sooner in all (run 50664163906). Plain `load` is not
 * enough: 31 of those pages were still filling in after it.
 *
 * Requests are counted by Playwright's own networkidle rules: favicon and eventsource excluded,
 * and a frame's requests forgotten when it starts a new document or detaches. Next's link
 * prefetches are excluded too. `timeout` bounds the
 * load and the quiet together, as it bounded `goto` with networkidle (unset: 30 s).
 */
export async function gotoSettled(page: Page, path: string, { timeout }: { timeout?: number } = {}): Promise<void> {
  const deadline = Date.now() + (timeout ?? SETTLE_TIMEOUT_MS)
  const open = new Set<Request>()
  let last = Date.now()
  const forget = (frame: Frame) => {
    for (const r of open) if (r.frame() === frame) open.delete(r)
  }
  const started = (r: Request) => {
    if (r.resourceType() === "eventsource" || /\/favicon\.ico(\?|$)/.test(r.url())) return
    // A Next link prefetch loads another route, not this page. Some stay open past 15 s (run 50661465037);
    // networkidle never waited for them either: it had fired before they began.
    if ("next-router-prefetch" in r.headers()) return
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
    await page.goto(path, { waitUntil: "load", timeout: deadline - Date.now() })
    while (open.size > 0 || Date.now() - last < QUIET_MS) {
      if (Date.now() > deadline) {
        const still = [...open].map((r) => `${r.resourceType()} ${r.url()}`).join(", ") || "none, but one began or ended under 150 ms ago"
        throw new Error(`gotoSettled(${path}) on ${page.url()}: never quiet for ${QUIET_MS} ms; still open: ${still}`)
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
