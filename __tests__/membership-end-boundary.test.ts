import { readFileSync, readdirSync, statSync } from "fs"
import { join, relative } from "path"

import { stripComments } from "./support/strip-comments"

/**
 * A membership is deleted by `endMembership` and by nothing else (SCRUM-1576).
 *
 * The delete is one line, and what goes with it is not: the role a membership
 * gave ends with the person's last one, under a lock, with its records, in the
 * same transaction. A second writer that deletes the row alone leaves the
 * account with a role that no membership explains.
 *
 * An organisation's delete counts too: its memberships go by cascade, where
 * nothing of ours runs. No product code deletes one today. So does a delete
 * nested in an update of the organisation or the person; a crew's and a room's
 * `members` have the same name, so one of theirs would need its file named below.
 */
const ROOT = join(__dirname, "..")
const WRITER = "lib/membership-end.ts"
const ENDS =
  /\b(organisation_members|organisations)\s*\.\s*delete(Many)?\s*\(|\b(members|org_memberships)\s*:\s*\{[\s\S]{0,400}?\bdelete(Many)?\s*:|\bDELETE\s+FROM\s+(ONLY\s+)?("?public"?\.)?"?(organisation_members|organisations)\b/i

const ALLOWED = new Set([
  WRITER,
  // `--clean` takes away the one organisation earlier runs of this seed made, after its only member's account.
  "scripts/seed-room.ts",
])

function files(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files(full, acc)
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs|sql)$/.test(entry)) acc.push(full)
  }
  return acc
}

describe("a membership ends in lib/membership-end.ts", () => {
  const all = [...["app", "lib", "scripts", "services", "prisma"].flatMap((d) => files(join(ROOT, d))), join(ROOT, "server.ts")].map((f) =>
    relative(ROOT, f)
  )
  const ending = all.filter((f) => ENDS.test(stripComments(readFileSync(join(ROOT, f), "utf8"))))

  it("walked the tree, and sees the delete where it is", () => {
    expect(all.length).toBeGreaterThan(300)
    expect(ending).toContain(WRITER)
  })

  it("nothing else deletes one", () => {
    expect(ending.filter((f) => !ALLOWED.has(f))).toEqual([])
  })

  it.each([
    "await db.organisation_members.delete({ where: { id } })",
    "await tx.organisation_members\n      .deleteMany({ where: { user_id } })",
    "await db.organisations.delete({ where: { id } })",
    'await tx.$executeRaw`DELETE FROM "organisation_members" WHERE id = ${id}::uuid`',
    'await tx.$executeRaw`DELETE FROM "public"."organisation_members" WHERE id = ${id}::uuid`',
    "delete from organisations where id = '1'",
    "await db.organisations.update({ where: { id }, data: { members: { deleteMany: { user_id } } } })",
    "await db.user.update({ where: { id }, data: { org_memberships: { delete: { id: memberId } } } })",
    "await db.organisations.update({ where: { id }, data: { members: { create: { user: { connect: { id: userId } } }, deleteMany: {} } } })",
  ])("would see %j", (line) => {
    expect(ENDS.test(line)).toBe(true)
  })
})
