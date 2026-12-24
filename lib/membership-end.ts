import type { org_role, Prisma, user_role } from "@prisma/client"

import { auditInTx } from "@/lib/audit-log"

/**
 * The one way a membership is deleted (SCRUM-1576, `membership-end-boundary.test.ts`). With the person's last one, a
 * suspended organisation's counted, the role it gave ends too: the app admits attendees only (`accountBlockReason`). An
 * `app_admin` has the role from the platform and keeps it.
 *
 * Their row is locked `FOR UPDATE` first: inserting a membership takes a key share on it (the foreign key), and no weaker
 * lock conflicts with that. So one being made now is committed and counted below, or waits and finds the role written
 * here; and two removals of one person queue, so the second sees that it was the last.
 */
export async function endMembership(
  tx: Prisma.TransactionClient,
  member: { id: string; org_id: string; user_id: string; role: org_role },
  removedBy: string
): Promise<void> {
  const [person] = await tx.$queryRaw<{ role: user_role }[]>`SELECT role::text AS role FROM "User" WHERE id = ${member.user_id} FOR UPDATE`

  // Before the delete: a person who removes themselves is still a member here, so their organisation reads the row (`actsFor`).
  await auditInTx(tx, {
    userId: removedBy,
    action: "org.member.removed",
    resource: "organisation",
    resourceId: member.org_id,
    details: { userId: member.user_id, role: member.role },
  })
  await tx.organisation_members.delete({ where: { id: member.id } })

  if (person.role === "app_admin" || person.role === "attendee") return
  if ((await tx.organisation_members.count({ where: { user_id: member.user_id } })) > 0) return

  await tx.user.update({ where: { id: member.user_id }, data: { role: "attendee" }, select: { id: true } })
  // The platform's row, in no organisation's log: whether somebody belongs to another organisation is not this one's to read.
  await auditInTx(tx, {
    userId: removedBy,
    action: "user.role_changed",
    resource: "user",
    resourceId: member.user_id,
    details: { from: person.role, to: "attendee", orgId: member.org_id },
  })
}
