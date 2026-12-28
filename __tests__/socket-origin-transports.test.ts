// The third entry of the server's allow-list. Set before the import that reads it, so no host below is on the list by accident.
process.env.NEXTAUTH_URL = "https://dashboard.example.test"

import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer } from "http"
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

/** SCRUM-1837. The same-host rule also compares the scheme, which Railway's edge names in `x-forwarded-proto`. */
const OWN_HOST_SCHEMES: Array<[page: string, forwardedProto: string | undefined, allowed: boolean]> = [
  ["https", "https", true],
  ["http", "https", false],
  ["http", undefined, true],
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

let httpServer: HttpServer
let io: Server

async function start() {
  httpServer = createServer()
  io = initSocketServer(httpServer)
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
}
function stop() {
  httpServer.closeAllConnections() // a request that got no answer fails its own test, and does not hold up the close
  return io.close()
}
beforeAll(start)
afterAll(stop)

interface Ask {
  origin?: string
  host?: string
  forwardedProto?: string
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

function ask(query: string, { origin, host = HOST, forwardedProto, method = "GET", headers, body }: Ask) {
  return new Promise<Answer>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: (httpServer.address() as AddressInfo).port,
      path: `/socket.io/?EIO=4&${query}`,
      method,
      agent: false,
      headers: { host, ...(origin && { origin }), ...(forwardedProto && { "x-forwarded-proto": forwardedProto }), ...headers },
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

const UPGRADE = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==" }
const upgrade = (from: Ask) => ask("transport=websocket", { ...from, headers: UPGRADE })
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
  it.each(OWN_HOST_SCHEMES)("from its own host's %s page, x-forwarded-proto %s", async (page, forwardedProto, allowed) => {
    const origin = `${page}://${HOST}`
    expect(await send({ origin, forwardedProto })).toEqual(allowed ? { ...open, allowOrigin: origin } : refused)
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

/*
 * SCRUM-1751. A refused connection leaves one line in the server's log, an accepted one none. A new server for each
 * test, because each kind of refusal writes at most once a minute (`socket-refusals.test.ts` moves that clock).
 */
describe("the server log", () => {
  const LINE = "[WARN] Socket connection refused "
  const ELSEWHERE = "https://evil.test"
  let output: string[]
  /** Every line written since the server started: a refusal as its fields, any other as it is. */
  const lines = () => output.map((line) => (line.startsWith(LINE) ? JSON.parse(line.slice(LINE.length)) : line))

  beforeEach(async () => {
    await stop()
    await start()
    output = []
    for (const level of ["log", "warn", "error"] as const) {
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => void output.push(String(args[0])))
    }
  })
  afterEach(() => jest.restoreAllMocks())

  it.each<[name: string, query: string, from: Ask, body: string, line: object]>([
    ["an upgrade from another site", "transport=websocket", { origin: ELSEWHERE, headers: UPGRADE }, "Bad request", { code: 3, reason: "MIDDLEWARE_FAILURE", transport: "websocket", origin: true }],
    ["a poll from another site", "transport=polling", { origin: ELSEWHERE }, REFUSED.body, { code: 3, reason: "MIDDLEWARE_FAILURE", transport: "polling", origin: true }],
    ["an upgrade of a session nobody has", "transport=websocket&sid=nobody", { headers: UPGRADE }, "Session ID unknown", { code: 1, reason: "Session ID unknown", transport: "websocket", origin: false }],
    ["a poll of a session nobody has", "transport=polling&sid=nobody", {}, '{"code":1,"message":"Session ID unknown"}', { code: 1, reason: "Session ID unknown", transport: "polling", origin: false }],
    ["a transport nobody serves", "transport=pigeon", {}, '{"code":0,"message":"Transport unknown"}', { code: 0, reason: "Transport unknown", transport: "other", origin: false }],
    ["a handshake by POST", "transport=polling", { method: "POST" }, '{"code":2,"message":"Bad handshake method"}', { code: 2, reason: "Bad handshake method", transport: "polling", origin: false }],
    ["a WebSocket without an upgrade", "transport=websocket", {}, REFUSED.body, { code: 3, reason: "TRANSPORT_HANDSHAKE_ERROR", transport: "websocket", origin: false }],
    ["an old protocol version", "transport=polling&EIO=3", {}, '{"code":5,"message":"Unsupported protocol version"}', { code: 5, reason: "Unsupported protocol version", transport: "polling", origin: false }],
  ])("has one line for %s, which still gets its 400", async (_name, query, from, body, line) => {
    expect(await ask(query, from)).toMatchObject({ status: 400, body })
    expect(lines()).toEqual([{ ...line, count: 1 }])
  })

  it.each(KINDS)("has no line for %s that is let in", async (_kind, send, open) => {
    expect(await send({ origin: `https://${HOST}` })).toMatchObject(open)
    expect(lines()).toEqual([])
  })

  it("repeats nothing the caller wrote", async () => {
    const mark = "caller-wrote-this"
    const from = { host: `${mark}.test`, headers: { cookie: mark, authorization: `Bearer ${mark}`, "user-agent": mark, "x-forwarded-for": mark } }
    await ask(`transport=polling&token=${mark}`, { ...from, origin: `https://${mark}.evil.test` })
    await ask(`transport=${mark}`, from)
    await ask(`transport=polling&sid=${mark}`, from)
    expect(lines()).toHaveLength(3)
    expect(output.join()).not.toContain(mark)
  })

  it("has one line for fifty refusals of one kind", async () => {
    for (let i = 0; i < 50; i++) await poll({ origin: ELSEWHERE })
    expect(lines()).toHaveLength(1)
  })

  it("does not hide one kind of refusal behind a burst of another", async () => {
    for (let i = 0; i < 5; i++) await ask("transport=websocket", {})
    await upgrade({ origin: ELSEWHERE }) // the same code and transport, another reason
    await poll({ origin: ELSEWHERE }) // the same code and reason, another transport
    expect(lines()).toMatchObject([
      { reason: "TRANSPORT_HANDSHAKE_ERROR", transport: "websocket" },
      { reason: "MIDDLEWARE_FAILURE", transport: "websocket" },
      { reason: "MIDDLEWARE_FAILURE", transport: "polling" },
    ])
  })
})
