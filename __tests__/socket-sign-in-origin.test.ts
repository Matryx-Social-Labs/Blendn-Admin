process.env.NEXTAUTH_SECRET = "test-secret-at-least-32-characters-long"

import { createServer, type Server as HttpServer } from "http"
import type { AddressInfo } from "net"
import type { Server } from "socket.io"
import { io as connect } from "socket.io-client"

jest.mock("@/lib/sponsored-scheduler", () => ({ startSponsoredScheduler: jest.fn() }))
// A token and a cookie are taken at their word here: whether one is good is other suites' work.
jest.mock("@/lib/mobile-auth", () => ({ verifyAccessToken: (token: string) => (token === "refused" ? null : { userId: "guest", email: "guest@x.test", iat: 0 }), accountBlockReason: () => null }))
jest.mock("next-auth/jwt", () => ({ decode: async ({ token }: { token: string }) => ({ sub: token, signedInAt: Date.now() }) }))
jest.mock("@/lib/db", () => ({ db: { user: { findUnique: async () => ({}) }, $queryRaw: () => mockSessionRows({ id: "host", role: "organizer" }) } }))

import { mockSessionRows } from "./support/session-account"

/*
 * SCRUM-1750. The dashboard signs its socket in with the session cookie, and from its own origin: the host it is served
 * by, or NEXTAUTH_URL. A phone signs in with a token, from any origin the server lets in. The real server and client.
 */
const DASHBOARD_URL = "https://dashboard.example.test" // never the test server's own host

let httpServer: HttpServer
let io: Server
let allowed: string[]

/** A server started with this NEXTAUTH_URL, which the module reads once, as it loads. */
async function start(nextauthUrl?: string) {
  if (nextauthUrl) process.env.NEXTAUTH_URL = nextauthUrl
  else delete process.env.NEXTAUTH_URL
  jest.resetModules()
  const { ALLOWED_ORIGINS, initSocketServer } = await import("@/lib/socket-server")
  allowed = ALLOWED_ORIGINS
  httpServer = createServer()
  io = initSocketServer(httpServer)
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
}
function stop() {
  httpServer.closeAllConnections()
  return io.close()
}
const LOADS_IN = 60_000 // the module and all it imports, compiled on a first run

const ownHost = () => `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`

type Page = [name: string, origin: () => string | undefined]
const OWN_HOST: Page = ["its own host", ownHost]
const DASHBOARD: Page[] = [
  OWN_HOST,
  ["the address NEXTAUTH_URL names, another host", () => DASHBOARD_URL],
  // As a browser sends a poll to the host its page came from.
  ["no origin", () => undefined],
]
const LISTED: Page[] = [
  ["the listed site", () => "https://blendn.app"],
  ["the listed API, another host", () => "https://api.blendn.app"],
]
const UNREADABLE: Page[] = [
  ["an opaque origin", () => "null"],
  ["an origin that does not parse", () => "not an origin"],
]

const COOKIE = { cookie: "next-auth.session-token=host" }
const TOKEN = { token: "phone" }

/** Who the server says has signed in, or what the client is told when nobody has. */
function signIn(transport: string, origin: string | undefined, { cookie, token, headers }: { cookie?: string; token?: string; headers?: Record<string, string> }): Promise<string> {
  const client = connect(ownHost(), {
    auth: { token },
    transports: [transport],
    reconnection: false,
    forceNew: true,
    extraHeaders: { ...(cookie && { cookie }), ...(origin && { origin }), ...headers },
  })
  return new Promise<string>((resolve) => {
    client.on("connected", ({ userId }: { userId: string }) => resolve(userId))
    client.on("connect_error", (error) => resolve(error.message))
  }).finally(() => client.disconnect())
}

/** A sign-in the server answers with no, and the client's words for a connection it never got. */
const NOT_SIGNED_IN = "Authentication required"
const TRANSPORTS = [
  ["websocket", "websocket error"],
  ["polling", "xhr poll error"],
]

describe("with NEXTAUTH_URL set", () => {
  beforeAll(() => start(DASHBOARD_URL), LOADS_IN)
  afterAll(stop)

  describe.each(TRANSPORTS)("over %s", (transport, notConnected) => {
    it.each(DASHBOARD)("the cookie signs in from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), COOKIE)).toBe("host")
    })
    it.each(LISTED)("the cookie does not sign in from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), COOKIE)).toBe(NOT_SIGNED_IN)
    })
    it.each(UNREADABLE)("the cookie gets no connection from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), COOKIE)).toBe(notConnected)
    })
    it.each([...DASHBOARD, ...LISTED])("a token signs in from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), TOKEN)).toBe("guest")
    })
    it.each(LISTED)("a token beside a cookie signs in as the token's person from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), { ...COOKIE, ...TOKEN })).toBe("guest")
    })
    it("a refused token is not replaced by the cookie beside it", async () => {
      expect(await signIn(transport, ownHost(), { ...COOKIE, token: "refused" })).toBe("Invalid or expired token")
    })
  })

  it("lists exactly these origins: another one is a decision", () => {
    expect(allowed).toStrictEqual(["https://api.blendn.app", "https://blendn.app", DASHBOARD_URL])
  })
})

describe("with no NEXTAUTH_URL", () => {
  beforeAll(() => start(), LOADS_IN)
  afterAll(stop)

  describe.each(TRANSPORTS)("over %s", (transport) => {
    it.each([OWN_HOST])("the cookie signs in from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), COOKIE)).toBe("host")
    })
    it.each(LISTED)("the cookie does not sign in from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), COOKIE)).toBe(NOT_SIGNED_IN)
    })
  })

  it("lists the two fixed origins and nothing in its place", () => {
    expect(allowed).toStrictEqual(["https://api.blendn.app", "https://blendn.app"])
  })
})

// SCRUM-1837. The connection asks the same rule before the sign-in does, so the sign-in's own answer is read with that question off.
describe("with every connection let in, over https", () => {
  beforeAll(async () => {
    await start()
    const engine = io.engine as unknown as { middlewares: unknown[]; opts: { allowRequest?: unknown } }
    engine.middlewares = []
    engine.opts.allowRequest = undefined
  }, LOADS_IN)
  afterAll(stop)

  describe.each(TRANSPORTS)("over %s", (transport) => {
    it.each([
      ["https", "host"],
      ["http", NOT_SIGNED_IN],
    ])("the cookie from its own host's %s page: %s", async (page, said) => {
      const origin = ownHost().replace("http", page)
      expect(await signIn(transport, origin, { ...COOKIE, headers: { "x-forwarded-proto": "https" } })).toBe(said)
    })
    // The connection refuses this origin wherever its question is on: that it is off here is what the rows above rest on.
    it.each([UNREADABLE[0]])("a token signs in even from %s", async (_name, origin) => {
      expect(await signIn(transport, origin(), TOKEN)).toBe("guest")
    })
  })
})
