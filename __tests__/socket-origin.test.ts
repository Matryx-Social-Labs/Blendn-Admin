import { socketOriginAllowed } from "@/lib/socket-origin"

/*
 * SCRUM-946. The dashboard socket authenticates with the session cookie, and a
 * browser does not hold a WebSocket to CORS: without this rule any page in a
 * sibling same-site origin could open it as the signed-in user. What the server
 * answers with it, on both transports: socket-origin-transports.test.ts.
 */
const allowed = ["https://api.blendn.app", "https://blendn.app"]

describe("socketOriginAllowed", () => {
  it("lets a client with no Origin through (the native app's plain requests)", () => {
    expect(socketOriginAllowed(undefined, "api.blendn.app", allowed)).toBe(true)
  })
  it("lets the allow-list through", () => {
    expect(socketOriginAllowed("https://blendn.app", "api.blendn.app", allowed)).toBe(true)
  })
  it("lets the page the socket is served from through, whatever the allow-list says", () => {
    expect(socketOriginAllowed("https://staging-dashboard.blendn.app", "staging-dashboard.blendn.app", allowed)).toBe(true)
  })
  it("refuses a sibling origin", () => {
    expect(socketOriginAllowed("https://evil.blendn.app", "staging-dashboard.blendn.app", allowed)).toBe(false)
    expect(socketOriginAllowed("https://staging-dashboard.blendn.app.evil.test", "staging-dashboard.blendn.app", allowed)).toBe(false)
  })
  it("refuses an Origin that is not a URL, and any Origin when the host is unknown", () => {
    expect(socketOriginAllowed("null", "x.test", allowed)).toBe(false)
    expect(socketOriginAllowed("https://x.test", undefined, allowed)).toBe(false)
  })

  // SCRUM-1837. The same-host rule also compares the scheme.
  it.each<[page: string, forwardedProto: string | undefined, passes: boolean]>([
    ["https", "https", true],
    ["http", "https", false],
    ["http", "HTTPS", false],
    ["http", "https,http", false],
    ["http", "https , http", false],
    ["http", "http,https", true],
    ["http", "http", true],
    ["https", "http", true],
    ["http", undefined, true],
  ])("own host, %s page, x-forwarded-proto %s: %s", (page, forwardedProto, passes) => {
    expect(socketOriginAllowed(`${page}://x.test`, "x.test", allowed, forwardedProto)).toBe(passes)
  })
  it("asks the allow-list first, whatever the scheme", () => {
    expect(socketOriginAllowed("http://localhost:3000", "localhost:3000", ["http://localhost:3000"], "https")).toBe(true)
  })
})
