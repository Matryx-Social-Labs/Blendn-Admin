import { existsSync, readFileSync, readdirSync, statSync } from "fs"
import { join } from "path"

/**
 * No client file imports a lib module that imports Node's `crypto` (SCRUM-1534).
 *
 * A browser bundle that reaches `crypto` gets Next's Node polyfills
 * (crypto-browserify, buffer, stream, util, vm-browserify): 452 KB on /apply, and
 * util's is-generator-function probes `Function("return function*() {}")`,
 * which the enforced CSP reports. /login prefetches /apply, so every sign-in page
 * filed it into Sentry BLENDN-ADMIN-R. Pure helpers a client page needs live in
 * a module without `crypto` (lib/email-domain.ts).
 *
 * ponytail: one level (client file -> @/lib module). A deeper chain is caught by
 * e2e/csp-no-eval.spec.ts on the pages it opens, not here.
 */
const ROOT = join(__dirname, "..")
const DIRS = ["app", "components", "hooks", "lib"]
const NODE_CRYPTO = /(?:from\s+|require\()\s*["'](?:node:)?crypto["']/
// One import clause: `x`, `{ a, b }`, `x, { a }` or `* as x`. The repo has no
// semicolons, so a `[^;]*` clause would run on into the next import statement.
const LIB_IMPORT = /\bimport\s+(type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*\s+as\s+[\w$]+)?\s*from\s+["']@\/(lib\/[^"']+)["']/g

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

function resolveLib(spec: string): string | null {
  const base = join(ROOT, spec)
  return [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(existsSync) ?? null
}

const isClient = (src: string) => /^\s*["']use client["']/.test(src)
const isServerActions = (src: string) => /^\s*["']use server["']/.test(src)

function violations(): string[] {
  return DIRS.flatMap((d) => sourceFiles(join(ROOT, d))).flatMap((file) => {
    const src = readFileSync(file, "utf8")
    if (!isClient(src)) return []
    return [...src.matchAll(LIB_IMPORT)].flatMap(([, typeOnly, spec]) => {
      if (typeOnly) return []
      const target = resolveLib(spec)
      if (!target) return []
      const lib = readFileSync(target, "utf8")
      return !isServerActions(lib) && NODE_CRYPTO.test(lib) ? [`${file.slice(ROOT.length + 1)} -> ${spec}`] : []
    })
  })
}

describe("client bundles never reach Node's crypto", () => {
  it("no 'use client' file value-imports a lib module that imports crypto", () => {
    expect(violations()).toEqual([])
  })

  it("the scan sees what it guards (lib/org-invites imports crypto)", () => {
    expect(NODE_CRYPTO.test(readFileSync(join(ROOT, "lib/org-invites.ts"), "utf8"))).toBe(true)
  })
})
