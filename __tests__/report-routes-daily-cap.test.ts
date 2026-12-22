import { readdirSync, readFileSync, statSync } from "fs"
import { join } from "path"

/*
 * API M8 (security audit): the per-minute `safety` limit stops a burst, not a
 * patient script filing ~28k reports a day into a queue that shows the oldest
 * hundred. Every route that files a report carries the `reportDay` allowance,
 * so a new one cannot ship without it. One scope, `report-day`, for every door: the
 * cap is 30 a day in total, not 30 per kind of report (SCRUM-1050).
 */
const MOBILE = join(__dirname, "..", "app", "api", "mobile")

function reportRoutes(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return reportRoutes(path)
    return name === "route.ts" && dir.endsWith("report") ? [path] : []
  })
}

describe("report routes", () => {
  const routes = reportRoutes(MOBILE)

  it("finds the report routes (the guard is not vacuous)", () => {
    expect(routes.length).toBeGreaterThanOrEqual(9)
  })

  it.each(routes.map((r) => [r.slice(MOBILE.length)]))("%s applies the daily report cap", (route) => {
    expect(readFileSync(join(MOBILE, route), "utf8")).toContain('userLimit("reportDay", "report-day"')
  })
})

/*
 * SCRUM-1636: a report about a person is written under the pair's lock. `fileUserReport` takes it; leaving a
 * conversation holds it already. The pattern crosses lines, as one writer does.
 */
it("a report about a person has one writer, besides leaving a conversation", () => {
  const root = join(__dirname, "..")
  const writers = ["app", "lib"]
    .flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map((f) => join(dir, f)))
    .filter((f) => /\.tsx?$/.test(f) && /user_reports\s*\.\s*(create|upsert)/.test(readFileSync(join(root, f), "utf8")))
  expect(writers.sort()).toEqual(["app/api/mobile/conversations/[conversationId]/leave/route.ts", "lib/user-report.ts"])
})
