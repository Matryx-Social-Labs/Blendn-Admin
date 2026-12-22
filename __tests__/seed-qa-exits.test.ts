import { readFileSync } from "fs"
import { join } from "path"

/**
 * The seeds exit when they have finished (SCRUM-1587, SCRUM-1598). Each reaches lib/db's pool
 * through lib/occurrences and others; closing only its own client left that pool open, and the
 * process idled for the pool's 5-minute idle timeout (seed:qa on every CI run; the scenario
 * seed's --refresh-times, which syncs occurrences, on every refresh).
 */
it.each(["seed-qa.ts", "seed-blr-scenarios.ts"])("%s ends lib/db's pool as well as its own client", (script) => {
  const src = readFileSync(join(__dirname, "..", "scripts", script), "utf8")
  const last = src.slice(src.lastIndexOf(".finally("))
  expect(src).toMatch(/^import \{ closeDb \} from "\.\.\/lib\/db"$/m)
  // Both are called, not merely named: `db.$disconnect() || closeDb()` would name it and never run it.
  expect(last).toMatch(/^\s*\.finally\(\(\) => Promise\.all\(\[db\.\$disconnect\(\), closeDb\(\)\]\)\)\s*$/m)
})
