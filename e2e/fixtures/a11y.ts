import type { Page } from "@playwright/test"
import { lap } from "./timing"

/** axe on the page's `<main>`: each serious or critical violation, with the nodes it hit. */
export async function axeMain(page: Page): Promise<string[]> {
  const tInject = Date.now()
  await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") })
  lap("axe-inject", tInject)
  const tRun = Date.now()
  const out = await page.evaluate(async () => {
    type Axe = { run: (...a: unknown[]) => Promise<{ violations: { id: string; impact: string; nodes: { target: string[] }[] }[] }> }
    const res = await (window as unknown as { axe: Axe }).axe.run({ include: [["main"]] }, { resultTypes: ["violations"] })
    return res.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)
  })
  lap("axe-run", tRun)
  return out
}
