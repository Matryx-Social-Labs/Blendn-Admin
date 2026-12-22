import { laggedDb } from "./integration/lagged-db"
import { chainOf, levelsOf, longestChain } from "./integration/sql-count"

// The wave budgets in the integration suites read chainOf. The third row is the case that motivated it
// (SCRUM-1588): C waited on the quick A, and started before A's slow sibling B ended.
describe("chainOf: the longest chain of operations, each starting after the one before it ended", () => {
  it.each([
    ["nothing", [], 0, 0],
    ["two siblings", [{ start: 0, end: 40 }, { start: 0, end: 40 }], 1, 1],
    ["a read that waited on a quick sibling of a slow one", [{ start: 0, end: 10 }, { start: 0, end: 50 }, { start: 20, end: 60 }], 2, 1],
    ["one after another, touching", [{ start: 0, end: 10 }, { start: 10, end: 20 }, { start: 20, end: 30 }], 3, 3],
    ["one still running", [{ start: 0, end: Infinity }, { start: 20, end: 60 }], 1, 1],
  ])("%s: chain %i, levels %i", (_, spans, chain, levels) => {
    expect(chainOf(spans)).toBe(chain)
    expect(levelsOf(spans)).toBe(levels)
  })

  it("names the chain's operations in order", () => {
    const [a, b, c] = [{ start: 0, end: 10, op: "A" }, { start: 0, end: 50, op: "B" }, { start: 20, end: 60, op: "C" }]
    expect(longestChain([c, b, a]).map((x) => x.op)).toEqual(["A", "C"])
  })

  it("is what laggedDb calls its waves", () => {
    const lag = laggedDb(60)
    lag.spans.push({ op: "A", start: 0, end: 10 }, { op: "B", start: 0, end: 50 }, { op: "C", start: 20, end: 60 })
    expect(lag.waves()).toBe(2)
  })
})
