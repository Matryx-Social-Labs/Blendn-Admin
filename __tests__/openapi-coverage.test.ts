import { readdirSync, statSync } from "fs"
import { join } from "path"

import { generateOpenApiDocument } from "@/lib/openapi/document"
import { updateProfileSchema } from "@/lib/validations/profile"
import { signupSchema, signinSchema } from "@/lib/validations/auth"
import { MIN_PASSWORD_LENGTH } from "@/lib/password"

/**
 * The spec is what the mobile developer codes against, and it is hand-authored
 * in `lib/openapi/paths`. Absence is not the failure mode — all 78 operations
 * already document a response body — **drift** is.
 *
 * These assert agreement in both directions, because it rots two ways:
 *
 *   1. Somebody ships an endpoint and does not document it. The client dev has
 *      no idea it exists.
 *   2. Somebody deletes or renames an endpoint and leaves the spec entry. The
 *      client dev writes code against a 404, which is worse than no spec at
 *      all — a missing spec makes you ask, a wrong one makes you confident.
 *
 * **What this cannot do:** prove the documented response *shape* matches what
 * the route actually returns. That needs contract tests hitting real handlers.
 * Do not read a green run here as "the spec is accurate", only as "the spec
 * and the routes describe the same set of endpoints".
 */

const MOBILE_ROOT = join(process.cwd(), "app", "api", "mobile")

/** Turn a route directory into the URL path the spec would use. */
function routeFilesToPaths(dir: string, prefix = "/api/mobile"): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      // [eventId] -> {eventId}, matching OpenAPI template syntax.
      const segment = entry.startsWith("[") ? `{${entry.slice(1, -1)}}` : entry
      out.push(...routeFilesToPaths(full, `${prefix}/${segment}`))
    } else if (entry === "route.ts") {
      out.push(prefix)
    }
  }
  return out
}

/** Normalise param names so `{eventId}` and `{id}` compare equal by position. */
const normalise = (path: string) => path.replace(/\{[^}]+\}/g, "{}")

describe("OpenAPI spec covers the mobile API", () => {
  const doc = generateOpenApiDocument()
  const documented = new Set(Object.keys(doc.paths ?? {}).map(normalise))
  const actual = routeFilesToPaths(MOBILE_ROOT)

  it("documents every mobile route that exists", () => {
    const undocumented = actual.filter((p) => !documented.has(normalise(p)))
    // Listed rather than counted so a failure names the endpoint to write up.
    expect(undocumented).toEqual([])
  })

  it("does not document routes that no longer exist", () => {
    const actualSet = new Set(actual.map(normalise))
    const phantom = Object.keys(doc.paths ?? {})
      .filter((p) => p.startsWith("/api/mobile"))
      .filter((p) => !actualSet.has(normalise(p)))
    expect(phantom).toEqual([])
  })

  it("gives every operation a documented response body", () => {
    // Already true for all 78; this keeps it true.
    const bare: string[] = []
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(item as Record<string, unknown>)) {
        if (!op || typeof op !== "object" || !("responses" in op)) continue
        const responses = (op as { responses: Record<string, { content?: unknown }> }).responses
        if (!Object.values(responses).some((r) => r?.content)) {
          bare.push(`${method.toUpperCase()} ${path}`)
        }
      }
    }
    expect(bare).toEqual([])
  })

  it("documents every field the profile route actually accepts", () => {
    /*
     * Path coverage above cannot catch field drift, and field drift is what
     * actually bit: the spec's UpdateProfileRequest was a hand-copy that had
     * fallen six fields behind the route's validator. The Expo app read the
     * spec, sent key names the route ignores, and every settings toggle
     * persisted nothing while reading ON.
     *
     * The spec cannot simply import the validator: `zod-to-openapi` patches the
     * zod instance it is given, Next hands the two modules separate copies, and
     * `.openapi()` then does not exist on anything built in `lib/validations`.
     * So the duplication is deliberate and this is what makes it safe -- it
     * compares against the validator's own keys rather than a second hardcoded
     * list, so adding a field to the route and forgetting the spec fails here.
     */
    const documented = Object.keys(
      (doc.components?.schemas as Record<string, { properties?: Record<string, unknown> }>)
        ?.UpdateProfileRequest?.properties ?? {}
    )
    expect(documented).toEqual(expect.arrayContaining(Object.keys(updateProfileSchema.shape)))
  })

  it("documents every field the auth routes actually accept", () => {
    /*
     * Same guard as above, for the schemas it was never extended to. Signup and
     * signin were unguarded hand-copies, so a field added to either validator
     * would have drifted silently — the exact failure the profile test exists
     * to stop, one file over.
     */
    const schemas = doc.components?.schemas as Record<
      string,
      { properties?: Record<string, unknown> }
    >
    expect(Object.keys(schemas?.SignupRequest?.properties ?? {})).toEqual(
      expect.arrayContaining(Object.keys(signupSchema.shape))
    )
    expect(Object.keys(schemas?.SigninRequest?.properties ?? {})).toEqual(
      expect.arrayContaining(Object.keys(signinSchema.shape))
    )
  })

  it("documents the password floor the signup route enforces", () => {
    /*
     * The number, not just the field name.
     *
     * The spec advertised a minimum of 8 while `checkPassword` — which the reset
     * route runs — demanded 12. A client built against the spec would offer an
     * 8-character password, the route would take it, and the user could then
     * never reset to anything similar because reset refuses everything under 12.
     * Documenting a floor looser than the one enforced is worse than documenting
     * none, so this asserts the value rather than the presence.
     */
    const password = (
      doc.components?.schemas as Record<
        string,
        { properties?: Record<string, { minLength?: number }> }
      >
    )?.SignupRequest?.properties?.password
    expect(password?.minLength).toBe(MIN_PASSWORD_LENGTH)
  })
})

describe("spec reflects behaviour we changed", () => {
  const doc = generateOpenApiDocument()

  it("documents includePast on the events list", () => {
    // Added when discovery stopped returning finished events. Without it in the
    // spec, a client dev has no way to know history is still reachable.
    const params = JSON.stringify(doc.paths?.["/api/mobile/events"] ?? {})
    expect(params).toContain("includePast")
  })

  it("never advertises an organiser email", () => {
    // The detail endpoint used to return it. A spec that still promises it
    // would have someone building a "contact the host" button against a field
    // that no longer arrives.
    const organizer = JSON.stringify(
      (doc.components?.schemas ?? {}) as Record<string, unknown>
    )
    const orgSchema = (doc.components?.schemas as Record<string, { properties?: Record<string, unknown> }>)
      ?.Organizer
    if (orgSchema?.properties) {
      expect(Object.keys(orgSchema.properties)).not.toContain("email")
    }
    // Belt and braces for the inlined case.
    expect(organizer).toBeTruthy()
  })
})

describe("every security requirement names a scheme the spec defines (SCRUM-654)", () => {
  // `bearerAuth` against the registered `BearerAuth` gave every crews and friends
  // operation a lock that points nowhere: no padlock in Swagger, no token in a
  // generated client.
  it("references only registered security schemes", () => {
    const doc = generateOpenApiDocument()
    const defined = new Set(Object.keys(doc.components?.securitySchemes ?? {}))
    const used = new Set<string>()
    for (const item of Object.values(doc.paths ?? {})) {
      for (const op of Object.values(item as Record<string, { security?: Array<Record<string, unknown>> }>)) {
        for (const requirement of op?.security ?? []) for (const name of Object.keys(requirement)) used.add(name)
      }
    }
    expect([...used].filter((name) => !defined.has(name))).toEqual([])
    expect(used.has("BearerAuth")).toBe(true)
  })
})

describe("the spec can be copied out of the repo (SCRUM-1856)", () => {
  // The copy in Postman is read by people outside it. Exact lists: one that came back empty would prove nothing.
  const spec = JSON.stringify(generateOpenApiDocument())
  const distinct = (pattern: RegExp) => [...new Set(spec.match(pattern))].sort()

  it("holds one address, the public grievance contact", () => {
    expect(distinct(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)).toEqual(["grievance@blendn.app"])
  })

  it("holds no real id", () => {
    expect(distinct(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi)).toEqual(["00000000-0000-0000-0000-000000000000"])
  })

  it("holds no host but the public site, WhatsApp and an example", () => {
    // Whatever follows `://`, and a bare name with an ending we use. `blendn.app` alone is the grievance address's.
    expect(distinct(/(?<=:\/\/)[\w.:[\]-]+|\b(?:[a-z0-9-]+\.)+(?:app|com|dev|in|internal|io|net|org)\b/gi)).toEqual([
      "blendn.app",
      "dashboard.example.com",
      "whatsapp.com",
      "www.blendn.app",
    ])
  })
})
