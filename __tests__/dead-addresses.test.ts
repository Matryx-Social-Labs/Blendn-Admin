import { existsSync, readFileSync } from "fs"

import { DEAD_ADDRESSES } from "@/e2e/fixtures/dead-addresses"

/*
 * The addresses nobody called stay deleted (SCRUM-663): no route file, or a
 * file without the method. What the running server answers at each is
 * `e2e/dead-addresses.spec.ts`; the `/api/mobile/v1` prefix is
 * `mobile-gate.test.ts`.
 */
it.each(DEAD_ADDRESSES)("%s %s is not served", (method, path, status) => {
  const file = `app${path}/route.ts`
  expect(existsSync(file)).toBe(status === 405)
  if (status === 405) expect(new RegExp(`export (async function|const) ${method}\\b`).test(readFileSync(file, "utf8"))).toBe(false)
})
