import { readFileSync } from "fs"
import { join } from "path"

/**
 * The blocked-accounts set is re-read on a timer in the server process
 * (`startBlocklistRefresh`, lib/account-blocklist.ts), so a socket left open by
 * an account blocked elsewhere is closed within one period. A loop nothing
 * starts passes every behavioural test, so this reads the source: server.ts
 * starts it once, after Socket.io, and the shutdown handler stops it.
 *
 * Reads source, so it is registered in negative-controls.json.
 */
const code = (rel: string) =>
  readFileSync(join(__dirname, "..", rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")

const server = code("server.ts")
const shutdown = server.slice(server.indexOf("const shutdown = () =>"))

describe("the timed blocklist refresh", () => {
  it("is started once by server.ts, after the socket server exists", () => {
    const starts = [...server.matchAll(/\bstartBlocklistRefresh\(\)/g)]
    expect(starts).toHaveLength(1)
    expect(server.indexOf("initSocketServer(httpServer)")).toBeGreaterThan(-1)
    expect(starts[0].index).toBeGreaterThan(server.indexOf("initSocketServer(httpServer)"))
  })

  it("is stopped by the shutdown handler", () => {
    expect(shutdown).toMatch(/\bstopBlocklistRefresh\(\)/)
  })

  it("is not started by a module at load, so a test or a script that imports it starts nothing", () => {
    for (const rel of ["lib/account-blocklist.ts", "lib/socket-server.ts", "lib/background.ts", "lib/mobile-auth.ts"]) {
      expect(code(rel)).not.toMatch(/^\s*startBlocklistRefresh\(/m)
    }
  })
})
