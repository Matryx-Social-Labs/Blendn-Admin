import { renderToStaticMarkup } from "react-dom/server"

import { OccupancyHero, type HeldBackOccupancy } from "@/components/dashboard/occupancy-hero"

/*
 * The Live tab's hero said "1 guests" and "fill 1% — 1 guests of capacity 150"
 * with one person checked in (SCRUM-1539): a host's first guest of the night is
 * exactly when they look. Every count the hero prints with a noun agrees with
 * it, and the screen reader's labels say the same words as the screen.
 */

type Exact = Parameters<typeof OccupancyHero>[0]["occupancy"]

const exact = (guests: number, staff: number, capacity: number | null = 150): Exact => ({
  inside: guests + staff,
  guestsInside: guests,
  staffInside: staff,
  unconfirmed: 0,
  capacity,
  fillPct: capacity === null ? null : Math.round((guests / capacity) * 100),
  overCapacity: capacity !== null && guests > capacity,
})

const render = (occupancy: Exact) => renderToStaticMarkup(<OccupancyHero occupancy={occupancy} time="22:41" />)
// What a sighted host reads: tags dropped, whitespace collapsed.
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")

// With staff too, so a noun keyed on everyone inside rather than the guests fails.
describe.each([
  [0, 0, "0 guests"],
  [1, 0, "1 guest"],
  [2, 0, "2 guests"],
  [1, 3, "1 guest"],
  [0, 1, "0 guests"],
])("the hero with %i guest(s) and %i staff inside", (n, staff, phrase) => {
  const html = render(exact(n, staff))

  it(`reads "${phrase}" in the split, the fill line and both a11y labels`, () => {
    expect(text(html)).toContain(` ${phrase} `)
    expect(text(html)).toContain(`${phrase} of capacity 150; staff count toward the room`)
    expect(html).toContain(`aria-label="Fill: ${phrase} of capacity 150"`)
    expect(html).toContain(`aria-valuetext="${Math.round((n / 150) * 100)}%: ${phrase}, up to`)
  })

  it('never reads "1 guests"', () => {
    expect(text(html)).not.toMatch(/\b1 guests\b/)
    expect(html).not.toMatch(/\b1 guests\b/)
  })
})

describe.each([
  [0, null],
  [1, "1 staff"],
  [2, "2 staff"],
])("the hero at %i staff", (n, phrase) => {
  const out = text(render(exact(5, n)))

  it(phrase ? `reads "${phrase}"` : "shows no staff count", () => {
    if (phrase) expect(out).toContain(` ${phrase} `)
    else expect(out).not.toMatch(/\d staff\b/)
  })
})

it('over capacity, the line reads "N guests against capacity" (over needs capacity ≥ 1, lib/occupancy.ts, so at least 2 guests)', () => {
  const out = text(render(exact(2, 0, 1)))
  expect(out).toContain("2 guests against capacity 1")
})

it("a venue's held-back count keeps its plural: a range is never one", () => {
  const held: HeldBackOccupancy = { inside: "quiet", guestsInside: "quiet", staffInside: "quiet", capacity: 150, overCapacity: false }
  expect(text(renderToStaticMarkup(<OccupancyHero occupancy={held} time="22:41" />))).toContain(" Under 5 guests ")
})
