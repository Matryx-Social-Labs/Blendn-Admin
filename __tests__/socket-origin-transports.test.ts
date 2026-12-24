// The third entry of the server's allow-list. Set before the import that reads it, so no host below is on the list by accident.
process.env.NEXTAUTH_URL = "https://dashboard.example.test"

import { createServer, request as httpRequest, type IncomingMessage } from "http"
import type { AddressInfo } from "net"
import type { Server } from "socket.io"

jest.mock("@/lib/sponsored-scheduler", () => ({ startSponsoredScheduler: jest.fn() }))
// `jose` is ESM-only and this runtime cannot require() it. Nobody signs in here: the origin is judged before that.
jest.mock("@/lib/mobile-auth", () => ({ verifyAccessToken: jest.fn(), accountBlockReason: jest.fn() }))

import { initSocketServer } from "@/lib/socket-server"

/*
 * SCRUM-1748. The socket server applies one origin rule to both transports: a
 * listed origin, the request's own host, or no Origin at all. The real server
 * and the real library over real connections, because what went wrong was which
 * of the library's gates answers an upgrade. Requests are raw, so the test sets
 * Host and Origin as a phone, a browser and Railway's edge do.
 */
const HOST = "staging-api.blendn.app"

const ORIGINS: Array<[name: string, origin: string | undefined, allowed: boolean]> = [
  ["its own host", `https://${HOST}`, true],
  ["a listed origin", "https://blendn.app", true],
  ["the listed API, from another host", "https://api.blendn.app", true],
  ["the dashboard NEXTAUTH_URL names", "https://dashboard.example.test", true],
  ["no origin", undefined, true],
  ["a sibling origin", "https://staging-dashboard.blendn.app", false],
  ["another site", "https://evil.test", false],
  ["a site that starts with its host", `https://${HOST}.evil.test`, false],
  ["its host on another port", `https://${HOST}:8443`, false],
  ["an opaque origin", "null", false],
]

/*
 * Every host an app build calls (the app repo at aa151415: docs/RELEASING.md,
 * android-leg.yml, .env.example). React Native 0.86.3 sends that host as the
 * Origin of a WebSocket, on both platforms, and no Origin on a plain request.
 */
const APP_HOSTS = [
  "https://staging-api.blendn.app", // `staging` profile and the Android runner: by the own-host rule
  "https://api.blendn.app", // `production` profile: on the list, and by the own-host rule
  "http://localhost:3000", // a local build: by the own-host rule (on the list too where NEXTAUTH_URL is this)
]

const httpServer = createServer()
let io: Server

beforeAll(async () => {
  io = initSocketServer(httpServer)
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
})
afterAll(() => io.close())

interface Ask {
  origin?: string
  host?: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

const answer = (res: IncomingMessage, body: string) => ({
  status: res.statusCode,
  body,
  allowOrigin: res.headers["access-control-allow-origin"],
  allowMethods: res.headers["access-control-allow-methods"],
  // Never sent, for any origin: a page elsewhere cannot read a poll made with the visitor's cookies.
  allowCredentials: res.headers["access-control-allow-credentials"],
  vary: res.headers.vary,
})
type Answer = ReturnType<typeof answer>

function ask(query: string, { origin, host = HOST, method = "GET", headers, body }: Ask) {
  return new Promise<Answer>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: (httpServer.address() as AddressInfo).port,
      path: `/socket.io/?EIO=4&${query}`,
      method,
      agent: false,
      headers: { host, ...(origin && { origin }), ...headers },
    })
    req.on("upgrade", (res, socket, head) => {
      // Open is the server's first packet, not the 101 alone.
      let text = head.toString()
      const done = () => {
        if (!text.includes('"sid"')) return
        socket.destroy()
        resolve(answer(res, text))
      }
      socket.on("data", (chunk) => {
        text += chunk
        done()
      })
      done()
    })
    req.on("response", (res) => {
      let text = ""
      res.on("data", (chunk) => (text += chunk))
      res.on("end", () => resolve(answer(res, text)))
    })
    req.on("error", reject)
    req.end(body)
  })
}

const upgrade = (from: Ask) =>
  ask("transport=websocket", {
    ...from,
    headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==" },
  })
const poll = (from: Ask) => ask("transport=polling", from)
/** The other half of polling: a POST on a session that is already open, which only the first gate sees. */
const pollSend = async (from: Ask) => {
  const sid = /"sid":"([^"]+)"/.exec((await poll({})).body)?.[1]
  return ask(`transport=polling&sid=${sid}`, { ...from, method: "POST", headers: { "content-type": "text/plain;charset=UTF-8" }, body: "6" })
}
const preflight = (from: Ask) =>
  ask("transport=polling", { ...from, method: "OPTIONS", headers: { "access-control-request-method": "POST", "access-control-request-headers": "content-type" } })

const SESSION = expect.stringContaining('"sid"')
const REFUSED = { status: 400, body: '{"code":3,"message":"Bad request"}' }

const KINDS: Array<[kind: string, send: (from: Ask) => Promise<Answer>, open: Partial<Answer>, refused: Partial<Answer>]> = [
  ["a WebSocket upgrade", upgrade, { status: 101, body: SESSION, vary: "Origin" }, { status: 400, body: "Bad request" }],
  ["a poll", poll, { status: 200, body: SESSION, vary: "Origin" }, REFUSED],
  ["a poll that sends", pollSend, { status: 200, body: "ok", vary: "Origin" }, REFUSED],
  ["a preflight", preflight, { status: 204, body: "", allowMethods: "GET,POST", vary: "Origin, Access-Control-Request-Headers" }, REFUSED],
]

describe.each(KINDS)("%s", (_kind, send, open, refused) => {
  it.each(ORIGINS)("from %s", async (_name, origin, allowed) => {
    expect(await send({ origin })).toEqual(allowed ? { ...open, allowOrigin: origin } : refused)
  })
})

it.each(ORIGINS.filter(([, , allowed]) => !allowed))("gives %s no session on either transport", async (_name, origin) => {
  expect((await upgrade({ origin })).body).not.toContain("sid")
  expect((await poll({ origin })).body).not.toContain("sid")
})

it.each(APP_HOSTS)("opens the WebSocket of an app build that calls %s", async (url) => {
  expect(await upgrade({ host: new URL(url).host, origin: url })).toMatchObject({ status: 101, body: SESSION })
})

it("keeps the rule at the handshake if the library stops running cors on an upgrade", async () => {
  const engine = io.engine as unknown as { middlewares: unknown[] }
  const { middlewares } = engine
  expect(middlewares).toHaveLength(1)
  engine.middlewares = []
  try {
    expect((await upgrade({ origin: "https://evil.test" })).body).toBe("Forbidden")
    expect((await upgrade({ origin: `https://${HOST}` })).status).toBe(101)
  } finally {
    engine.middlewares = middlewares
  }
})
