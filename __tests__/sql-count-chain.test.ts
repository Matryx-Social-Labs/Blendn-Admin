import { chainOf } from "./integration/sql-count"

// The wave budgets in the integration suites read this; levels merged C into B's wave below (SCRUM-1588).
describe("chainOf: the longest chain of operations, each starting after the one before it ended", () => {
  it.each([
    ["nothing", [], 0],
    ["two siblings", [{ start: 0, end: 40 }, { start: 0, end: 40 }], 1],
    ["a read that waited on a quick sibling of a slow one", [{ start: 0, end: 10 }, { start: 0, end: 50 }, { start: 20, end: 60 }], 2],
    ["one after another, touching", [{ start: 0, end: 10 }, { start: 10, end: 20 }, { start: 20, end: 30 }], 3],
    ["one still running", [{ start: 0, end: Infinity }, { start: 20, end: 60 }], 1],
  ])("%s", (_, spans, chain) => {
    expect(chainOf(spans)).toBe(chain)
  })
})
