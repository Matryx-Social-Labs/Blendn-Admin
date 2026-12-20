// EXPERIMENT ONLY (ci/03, DO NOT MERGE): where the long specs' time goes, and what each process holds.
import type { Page } from "@playwright/test"

let n = 0
export async function gotoTimed(page: Page, path: string, label: string): Promise<void> {
  const t0 = Date.now()
  await page.goto(path, { waitUntil: "load" })
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  const t1 = Date.now()
  const a = await shape(page)
  await page.waitForLoadState("networkidle")
  const t2 = Date.now()
  const b = await shape(page)
  console.log(`[t] ${label} goto ${path.slice(0, 48)} load=${t1 - t0} idle+=${t2 - t1}`)
  console.log(`[cmp] ${a === b ? "same" : "DIFF"} ${label} ${page.viewportSize()?.width} ${path.slice(0, 60)} settled=${a} idle=${b}`)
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
function shape(page: Page): Promise<string> {
  return page.evaluate(() => {
    const root = document.querySelector("main") ?? document.body
    const over = document.documentElement.scrollWidth - document.documentElement.clientWidth
    return `over=${over} nodes=${root.querySelectorAll("*").length} text=${(root.textContent ?? "").length}`
  })
}
