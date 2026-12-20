// EXPERIMENT ONLY (ci/03, DO NOT MERGE): where the long specs' time goes, and what each process holds.
import type { Page } from "@playwright/test"

let n = 0
const QUIET_MS = 150
export async function gotoTimed(page: Page, path: string, label: string): Promise<void> {
  // Playwright's own rule for networkidle (coreBundle _inflightRequestStarted, _onClearLifecycle): favicon and
  // eventsource excluded, and a frame's requests forgotten when it starts a new document or detaches.
  const open = new Set<import("@playwright/test").Request>()
  let last = Date.now()
  const excluded = (r: import("@playwright/test").Request) => r.resourceType() === "eventsource" || /\/favicon\.ico(\?|$)/.test(r.url())
  const add = (r: import("@playwright/test").Request) => {
    if (excluded(r) || "next-router-prefetch" in r.headers()) return
    if (r.isNavigationRequest()) for (const o of open) if (o.frame() === r.frame()) open.delete(o)
    const from = r.redirectedFrom()
    if (from) open.delete(from)
    open.add(r)
    last = Date.now()
  }
  const done = (r: import("@playwright/test").Request) => {
    if (open.delete(r)) last = Date.now()
  }
  const gone = (f: import("@playwright/test").Frame) => {
    for (const o of open) if (o.frame() === f) open.delete(o)
  }
  page.on("request", add)
  page.on("requestfinished", done)
  page.on("requestfailed", done)
  page.on("framedetached", gone)
  const t0 = Date.now()
  try {
    await page.goto(path, { waitUntil: "load" })
    const t1 = Date.now()
    const a = await shape(page, true)
    while (!(open.size === 0 && Date.now() - last >= QUIET_MS)) {
      if (Date.now() - t1 > 15_000) {
        console.log(`[quiet] never quiet on ${path}: ${[...open].map((r) => `${r.resourceType()} ${r.isNavigationRequest() ? "nav " : ""}${r.frame() === page.mainFrame() ? "main" : "child"} ${r.url().slice(0, 90)}`).join(" | ")}`)
        break
      }
      await page.waitForTimeout(25)
    }
    const t2 = Date.now()
    const b = await shape(page, true)
    await page.waitForLoadState("networkidle")
    const t3 = Date.now()
    const c = await shape(page, false)
    console.log(`[t] ${label} goto ${path.slice(0, 48)} load=${t1 - t0} quiet+=${t2 - t1} idle+=${t3 - t2}`)
    console.log(`[cmp] settle:${a === c ? "same" : "DIFF"} quiet:${b === c ? "same" : "DIFF"} ${label} ${page.viewportSize()?.width} ${path.slice(0, 60)} settled=${a} quiet=${b} idle=${c}`)
  } finally {
    page.off("request", add)
    page.off("requestfinished", done)
    page.off("requestfailed", done)
    page.off("framedetached", gone)
  }
  if (++n % 20 === 0) memLine("w-mem")
}

export function memLine(tag: string): void {
  const m = process.memoryUsage()
  const mb = (x: number) => Math.round(x / 1048576)
  const cache = typeof require !== "undefined" ? Object.keys(require.cache) : []
  const pkgs = new Map<string, number>()
  for (const k of cache) {
    const p = k.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1] ?? (k.includes("node_modules") ? "?" : "repo")
    pkgs.set(p, (pkgs.get(p) ?? 0) + 1)
  }
  const top = [...pkgs].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([p, c]) => `${p}:${c}`).join(" ")
  console.log(`[${tag}] pid=${process.pid} rss=${mb(m.rss)} heapUsed=${mb(m.heapUsed)} heapTotal=${mb(m.heapTotal)} external=${mb(m.external)} arrayBuffers=${mb(m.arrayBuffers)} modules=${cache.length} | ${top}`)
}

export function lap(label: string, since: number): void {
  console.log(`[t] ${label} ${Date.now() - since}`)
}

/** What overflow and axe would see: sideways overflow, element count and text length under main (or body). */
async function shape(page: Page, settle: boolean): Promise<string> {
  try {
    return await page.evaluate(async (settle) => {
      if (settle) {
        await document.fonts.ready
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      }
      const root = document.querySelector("main") ?? document.body
      const over = document.documentElement.scrollWidth - document.documentElement.clientWidth
      return `over=${over} nodes=${root.querySelectorAll("*").length} text=${(root.textContent ?? "").length}`
    }, settle)
  } catch {
    return "navigated"
  }
}
