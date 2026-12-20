import { readFileSync } from "fs"
import { join } from "path"

/**
 * `seed:qa` exits when it has finished (SCRUM-1587). It reaches lib/db's pool through
 * lib/occurrences and others; closing only its own client left that pool open, and the
 * process idled for the pool's 5-minute idle timeout on every CI run and local seed.
 */
it("seed:qa ends lib/db's pool as well as its own client", () => {
  const src = readFileSync(join(__dirname, "..", "scripts", "seed-qa.ts"), "utf8")
  const last = src.slice(src.lastIndexOf(".finally("))
  expect(src).toMatch(/^import \{ closeDb \} from "\.\.\/lib\/db"$/m)
  expect(last).toMatch(/^\s*\.finally\(.*closeDb\(\).*\)\s*$/m)
  expect(last).toContain("db.$disconnect()")
})
