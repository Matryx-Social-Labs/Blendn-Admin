import { execFileSync } from "child_process"
import { readFileSync } from "fs"
import { join } from "path"

/**
 * `E2E_SKIP_NEXT_TYPECHECK` turns off `next build`'s type check (next.config.ts). Only the CI e2e
 * job may set it (SCRUM-1594): that check repeats lint-and-types', and the build job's `next build`
 * must keep it, since it is the one that sees Next's generated route types. Set anywhere else (a
 * Railway variable, a script, the build job), a type error would build and ship.
 */
const ROOT = join(__dirname, "..")
const VAR = "E2E_SKIP_NEXT_TYPECHECK"

/** The text of one top-level job in ci.yml, from its header to the next job's. */
function job(yml: string, name: string): string {
  const start = yml.indexOf(`\n  ${name}:\n`)
  if (start === -1) throw new Error(`no ${name} job in ci.yml`)
  const next = yml.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/)
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next)
}

describe(VAR, () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")

  it("is named only by next.config.ts, ci.yml, this test and its negative control", () => {
    const files = execFileSync("git", ["grep", "-l", VAR], { cwd: ROOT, encoding: "utf8" }).trim().split("\n").sort()
    expect(files).toEqual([
      ".github/workflows/ci.yml",
      "__tests__/e2e-typecheck-env.test.ts",
      "__tests__/negative-controls.json",
      "next.config.ts",
    ])
  })

  it("is set once in ci.yml, on the e2e job's Build step, and the build job type-checks", () => {
    expect(yml.split(VAR).length - 1).toBe(1)
    const e2e = job(yml, "e2e")
    const build = e2e.slice(e2e.indexOf("- name: Build\n"))
    expect(build.slice(0, build.indexOf("\n      - "))).toMatch(new RegExp(`env:\\n\\s+${VAR}: "1"`))
    expect(job(yml, "build")).not.toContain(VAR)
  })

  it("is read only as an exact \"1\", so anything else keeps the check", () => {
    const config = readFileSync(join(ROOT, "next.config.ts"), "utf8")
    expect(config).toMatch(new RegExp(`ignoreBuildErrors: process\\.env\\.${VAR} === "1"`))
  })

  it("refuses to build on Railway with it set", () => {
    const config = readFileSync(join(ROOT, "next.config.ts"), "utf8")
    expect(config).toMatch(new RegExp(`if \\(process\\.env\\.${VAR} && process\\.env\\.RAILWAY_ENVIRONMENT\\) \\{\\n\\s+throw new Error`))
  })
})
