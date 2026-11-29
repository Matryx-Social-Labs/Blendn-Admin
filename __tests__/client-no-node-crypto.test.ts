import { existsSync, readFileSync, readdirSync, statSync } from "fs"
import { dirname, join, relative } from "path"

/**
 * No client bundle reaches Node's `crypto` through lib (SCRUM-1534).
 *
 * A browser bundle that reaches `crypto` gets Next's Node polyfills
 * (crypto-browserify, buffer, stream, util, vm-browserify), and util's
 * is-generator-function probes `Function("return function*() {}")`, which the
 * enforced CSP reports. /login prefetches /apply, so every sign-in page filed it
 * into Sentry BLENDN-ADMIN-R while app/apply imported lib/org-invites (which
 * imports `crypto` for invite tokens). Pure helpers a client needs live in a
 * module without it (lib/email-domain.ts).
 *
 * The walk follows value imports (`@/lib/…` and relative) from every
 * "use client" file through lib, transitively: lib/claim-flags reached
 * org-invites one level down. It stops at a "use server" module, which a client
 * receives as references only. Type-only imports are erased and skipped.
 */
const ROOT = join(__dirname, "..")
const NODE_CRYPTO = /(?:from\s+|require\()\s*["'](?:node:)?crypto["']/
// One clause per match: `x`, `{ a, b }`, `x, { a }` or `* as x`, after `import`
// or `export`. The repo has no semicolons, so a `[^;]*` clause would run on into
// the next statement.
const VALUE_IMPORT =
  /\b(?:import|export)\s+(type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)?\s*from\s+["']((?:@\/|\.{1,2}\/)[^"']+)["']/g

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

function resolve(fromFile: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? join(ROOT, spec.slice(2)) : join(dirname(fromFile), spec)
  const found = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(existsSync)
  return found && relative(ROOT, found).startsWith("lib/") ? found : null
}

const isClient = (src: string) => /^\s*["']use client["']/.test(src)
const isServerActions = (src: string) => /^\s*["']use server["']/.test(src)

/** Every lib module a file reaches by value, with the chain that reached it. */
function reach(file: string, chain: string[] = [], seen = new Set<string>()): Array<{ file: string; chain: string[] }> {
  return [...readFileSync(file, "utf8").matchAll(VALUE_IMPORT)].flatMap(([, typeOnly, spec]) => {
    const target = typeOnly ? null : resolve(file, spec)
    if (!target || seen.has(target)) return []
    seen.add(target)
    const path = [...chain, relative(ROOT, target)]
    if (isServerActions(readFileSync(target, "utf8"))) return []
    return [{ file: target, chain: path }, ...reach(target, path, seen)]
  })
}

const clientFiles = () =>
  ["app", "components", "hooks", "lib"]
    .flatMap((d) => sourceFiles(join(ROOT, d)))
    .filter((f) => isClient(readFileSync(f, "utf8")))

describe("client bundles never reach Node's crypto", () => {
  it("no 'use client' file reaches a lib module that imports crypto", () => {
    const hits = clientFiles().flatMap((client) =>
      reach(client)
        .filter(({ file }) => NODE_CRYPTO.test(readFileSync(file, "utf8")))
        .map(({ chain }) => [relative(ROOT, client), ...chain].join(" -> "))
    )
    expect(hits).toEqual([])
  })

  it("the walk sees what it guards (the scan is not empty)", () => {
    const apply = join(ROOT, "app/apply/page.tsx")
    expect(clientFiles()).toContain(apply)
    expect(reach(apply).map(({ chain }) => chain.at(-1))).toContain("lib/email-domain.ts")
    expect(NODE_CRYPTO.test(readFileSync(join(ROOT, "lib/org-invites.ts"), "utf8"))).toBe(true)
  })
})
