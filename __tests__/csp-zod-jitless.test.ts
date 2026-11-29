/**
 * The dashboard's CSP forbids eval, and zod v4 probes for it with `new
 * Function("")` the first time an object schema is built. The probe's throw is
 * caught, but the browser still files a violation report for it (SCRUM-1534,
 * Sentry BLENDN-ADMIN-R). `instrumentation-client.ts` runs before any page code
 * in every client bundle, so it is where zod is told not to probe.
 *
 * Behavioural: `Function` is watched while a schema is built and parsed, so a
 * config that stopped reaching zod fails here, not only in a browser.
 * `e2e/csp-no-eval.spec.ts` is the same claim against the enforced header.
 */
jest.mock("@sentry/nextjs", () => ({ init: jest.fn(), captureRouterTransitionStart: jest.fn() }))

type ZodModule = typeof import("zod")

function buildAndParse(z: ZodModule) {
  const schema = z.object({ email: z.string(), remember: z.boolean() })
  return schema.parse({ email: "a@b.c", remember: true })
}

describe("zod in the browser bundle never probes eval", () => {
  let functionCtor: jest.SpyInstance

  beforeEach(() => {
    jest.resetModules()
    // zod keeps its config on globalThis, so each test starts with none.
    delete (globalThis as { __zod_globalConfig?: unknown }).__zod_globalConfig
    functionCtor = jest.spyOn(globalThis, "Function")
  })

  afterEach(() => functionCtor.mockRestore())

  it("probes Function when nothing configures it (the watch works)", async () => {
    const z: ZodModule = await import("zod")

    expect(buildAndParse(z)).toEqual({ email: "a@b.c", remember: true })
    expect(functionCtor).toHaveBeenCalled()
  })

  it("does not probe once instrumentation-client has loaded", async () => {
    await import("@/instrumentation-client")
    const z: ZodModule = await import("zod")

    expect(z.config().jitless).toBe(true)
    expect(buildAndParse(z)).toEqual({ email: "a@b.c", remember: true })
    expect(functionCtor).not.toHaveBeenCalled()
  })
})
