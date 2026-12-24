import { readFileSync } from "fs"
import { join } from "path"

/** Lowered when a leftover is deleted, never raised. */
const MOST_LEFTOVERS = 71

type Ledger = { suppressions: Record<string, Record<string, Record<string, { reason?: string }>>> }

const ledger: Ledger = JSON.parse(readFileSync(join(__dirname, "..", ".knip-suppressions.production.json"), "utf8"))
const leftovers = Object.entries(ledger.suppressions).flatMap(([file, kinds]) =>
  Object.values(kinds).flatMap((names) =>
    Object.entries(names).map(([name, { reason }]) => ({ leftover: `${file} ${name}`, reason }))
  )
)

// knip fails on a new finding and on a stale entry, but `--suppress-all` adds any entry, and knip never asks for a reason.
describe("the ledger of allowed leftovers", () => {
  it("says why for every entry", () => {
    expect(leftovers.filter(({ reason }) => !reason?.trim()).map(({ leftover }) => leftover)).toEqual([])
  })

  it("only shrinks", () => {
    expect(leftovers.length).toBeLessThanOrEqual(MOST_LEFTOVERS)
  })
})
