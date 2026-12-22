import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { chromium, type FullConfig } from "@playwright/test"
import { encode } from "next-auth/jwt"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { PERSONA_ACCOUNTS, ROLE_ACCOUNTS, type PersonaKey, type RoleKey } from "./fixtures/auth"

/**
 * Establish one session per role, for the whole run.
 *
 * ## Why this mints the cookie instead of posting to the sign-in endpoint
 *
 * `middleware.ts` rate-limits `POST /api/auth/callback/credentials` to **5 per
 * IP per 15 minutes** (`DASHBOARD_SIGNIN`). The suite covers **six** roles, so
 * a harness that signs in — even once per role, even once per run — cannot
 * pass. The sixth attempt returns 429, and because a rejected credential and a
 * throttled request both leave the session empty, it presents as "wrong
 * password". That cost an hour of checking bcrypt hashes that were correct.
 *
 * Raising the limit for tests was the wrong fix: it exists because NextAuth has
 * no built-in throttling and this is a credential endpoint. The suite should
 * fit the product.
 *
 * So the session is minted with `next-auth/jwt`'s own `encode`, using the
 * application's `NEXTAUTH_SECRET` — the same function, the same secret, the
 * same cookie NextAuth would have set. Nothing about the session is faked; only
 * the *typing of a password* is skipped.
 *
 * **Sign-in itself is still covered**, by `sign-in.spec.ts`, which drives the
 * real form once (wrong password, an attendee, a right password, and the sixth
 * attempt the limit refuses). One spec proves the door works while the other
 * specs do not each queue up at it.
 */
export const AUTH_DIR = join(__dirname, ".auth")

export function statePathFor(role: RoleKey | PersonaKey) {
  return join(AUTH_DIR, `${role}.json`)
}

/** Where global setup leaves the sweeper probe's message id for e2e/zz-sentiment-sweeper.spec.ts. */
export const SWEEPER_PROBE_PATH = join(AUTH_DIR, "sweeper-probe.json")

/**
 * One unlabelled line, written before any spec runs, for the server's own sentiment sweeper to label while the suite
 * runs (SCRUM-1589): e2e/zz-sentiment-sweeper.spec.ts sorts last and only reads that a row came. Its own room, on its
 * own deleted draft, so no spec that counts events, rooms, messages or feedback sees it; the sweeper reads open event
 * rooms and never the event.
 */
async function writeSweeperProbe(db: PrismaClient, organizerId: string) {
  const start = new Date()
  const probe = await db.chat_messages.create({
    data: {
      content: "anyone here yet?",
      type: "text",
      user: { connect: { id: organizerId } },
      chat_group: {
        create: {
          name: "e2e sweeper probe",
          event: {
            create: {
              slug: `e2e-sweeper-probe-${start.getTime()}`,
              title: "e2e sweeper probe",
              description: "e2e fixture",
              start_time: start,
              end_time: new Date(start.getTime() + 60 * 60 * 1000),
              timezone: "UTC",
              organizer_id: organizerId,
              deleted_at: start,
            },
          },
        },
      },
    },
    select: { id: true, chat_group: { select: { event_id: true } } },
  })
  writeFileSync(SWEEPER_PROBE_PATH, JSON.stringify({ messageId: probe.id, eventId: probe.chat_group.event_id }))
}

export default async function globalSetup(config: FullConfig) {
  // Workers inherit this environment: e2e/fixtures/db.ts writes the file, e2e/global-teardown.ts reads it.
  process.env.E2E_POOL_TIMEOUT_FILE = join(config.projects[0].outputDir, "pool-timeout.txt")
  rmSync(process.env.E2E_POOL_TIMEOUT_FILE, { force: true })

  const baseURL =
    config.projects[0]?.use?.baseURL ?? process.env.E2E_BASE_URL ?? "http://localhost:3000"

  const secret = process.env.NEXTAUTH_SECRET
  if (!secret) {
    throw new Error("NEXTAUTH_SECRET is required — it is what signs the session cookie.")
  }
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required — the seeded users are looked up by email.")
  }

  mkdirSync(AUTH_DIR, { recursive: true })

  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      /*
       * One connection, because a spec file queries sequentially.
       *
       * Tidiness, not a fix, and the distinction is worth keeping. I capped these
       * believing five spec pools of ten, plus the server's twenty, were exhausting
       * Postgres' hundred and hanging CI. Measured: peak connections were **21 with
       * the caps and 21 without** — node-postgres pools lazily and these specs never
       * open more than one. The hypothesis was arithmetic, not evidence.
       *
       * The real cause was the organisation being over its Actions minutes; `e2e` is
       * the longest job and so the only one reclaimed. The cap stays because ten
       * connections for a sequential file is still wrong, not because it changed
       * anything.
       */
      max: 1,
    }),
  })
  const { hostname, protocol } = new URL(baseURL)
  // NextAuth prefixes the cookie with `__Secure-` over https, and the name has
  // to match or the server never sees the session.
  const cookieName =
    protocol === "https:" ? "__Secure-next-auth.session-token" : "next-auth.session-token"

  const browser = await chromium.launch()
  try {
    const accounts = { ...ROLE_ACCOUNTS, ...PERSONA_ACCOUNTS }
    let adminId = ""
    for (const role of Object.keys(accounts) as (RoleKey | PersonaKey)[]) {
      const { email, role: expected } = accounts[role]
      const user = await db.user.findUnique({
        where: { email },
        select: { id: true, role: true },
      })

      if (!user) {
        throw new Error(
          `No seeded user for ${role} (${email}). Run: SEED_PASSWORD=... npm run seed:qa -- --apply`
        )
      }
      if (user.role !== expected) {
        throw new Error(`${email} has role ${user.role}, expected ${expected}.`)
      }
      if (role === "admin") adminId = user.id

      /*
       * `sub` is the whole payload that matters. `lib/auth.ts`'s jwt callback
       * re-reads the role from the database on every request precisely so a
       * stale claim cannot outlive a demotion — so seeding a role here would be
       * ignored, which is the correct behaviour and worth knowing.
       */
      const token = await encode({
        // `role` is in the JWT type, so it has to be present; the value is
        // irrelevant because the jwt callback overwrites it from the database
        // on the very next request. Seeding the real one keeps the cookie
        // honest rather than merely type-correct.
        token: { sub: user.id, role: user.role },
        secret,
        maxAge: 30 * 24 * 60 * 60,
      })

      const context = await browser.newContext({ baseURL })
      await context.addCookies([
        {
          name: cookieName,
          value: token,
          domain: hostname,
          path: "/",
          httpOnly: true,
          secure: protocol === "https:",
          sameSite: "Lax",
          expires: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
        },
      ])

      // Prove the server accepts it, here, once — rather than discovering a
      // malformed cookie as thirty confusing redirects later.
      const page = await context.newPage()
      // A relative fetch needs a same-origin document; `about:blank` has none.
      await page.goto("/login")
      const session = await page.evaluate(
        async () => (await (await fetch("/api/auth/session")).json()) as { user?: { role?: string } }
      )
      // An attendee's cookie is no session at all unless an invite is waiting for them (SCRUM-984): the
      // dashboard ends it on read. The access matrix still drives it, to prove it opens nothing. Nor is the cookie
      // of somebody whose only organisation is suspended: the dashboard is a live membership (SCRUM-1247).
      const noDashboard = expected === "attendee" || role === "onlySuspended"
      const accepted = noDashboard ? session.user === undefined : session.user?.role === expected
      if (!accepted) {
        throw new Error(
          `Minted session for ${role} was not accepted. Expected role ${expected}, got ` +
            `${JSON.stringify(session)}. Does NEXTAUTH_SECRET match the running server's?`
        )
      }

      await context.storageState({ path: statePathFor(role) })
      await context.close()
    }
    if (!adminId) throw new Error("No admin account among ROLE_ACCOUNTS: the sweeper probe needs its author.")
    await writeSweeperProbe(db, adminId)
  } finally {
    await browser.close()
    await db.$disconnect()
  }
}
