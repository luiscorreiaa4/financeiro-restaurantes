import {
  type AdditionalPermission,
  type CatalogStatus,
  type CitedReference,
  type ClaimedInboundMessage,
  changesCitedEntries,
  type MembershipStatus,
  normalizeBrazilianPhone,
  type Role,
  type SenderDirectory,
  type SenderMembership,
} from "@app/core";
import { eq, inArray, sql } from "drizzle-orm";
import { memberships, membershipUnits, tenants, units, users } from "../schema";
import type { Database } from "./client";

/**
 * A mensagem citada, com a autoria e a finalidade provadas (RF17.R1); sem linha, recusa.
 * Só pergunta própria e confirmação decidem a empresa, e a confirmação feita a outra pessoa só
 * quando a mensagem corrige ou desfaz (o fluxo confere a permissão, RF17/RF18). O acesso à
 * empresa da referência é conferido por quem resolve o remetente.
 */
async function citedByAuthor(db: Database, message: ClaimedInboundMessage, person: string) {
  const cited = message.replyToWaMessageId;
  const phone = message.waId === null ? null : normalizeBrazilianPhone(message.waId);
  const numbers = phone?.ok ? phone.value.lookupCandidates.map((n) => n.replace(/^\+/, "")) : [];
  const mine = numbers.length
    ? sql.join(
        numbers.map((n) => sql`${n}`),
        sql`, `,
      )
    : sql`null`;
  const {
    rows: [row],
  } = await db.execute<{
    tenant_id: string | null;
    chooses: boolean;
    proactive_id: string | null;
  }>(sql`
    with incoming as (select received_at from inbound_messages where id=${message.id})
    select coalesce(o.tenant_id,origin.tenant_id) as tenant_id,
      coalesce(o.purpose='question' or (o.purpose='confirmation'
        and (${changesCitedEntries(message)}::boolean
          or coalesce(origin.arrival_user_id,origin.user_id)=${person}::uuid)), false) as chooses,
      case when o.inbound_message_id is null and o.purpose not in ('confirmation','question')
        then o.id end as proactive_id
    from outbound_messages o
    cross join incoming
    left join inbound_messages origin on origin.id=o.inbound_message_id
    where o.wa_message_id=${cited} and o.created_at<=incoming.received_at
      and case
        when o.purpose='confirmation'
          then origin.tenant_id=o.tenant_id and origin.user_id is not null
        when o.purpose='question'
          then origin.tenant_id=o.tenant_id
            and coalesce(origin.arrival_user_id,origin.user_id)=${person}::uuid
        when o.inbound_message_id is not null
          then coalesce(origin.arrival_user_id,origin.user_id)=${person}::uuid
        -- Proativa: só com prova de que este número era da pessoa quando ela saiu. Titular
        -- desconhecido, empate com outro titular ou sem mensagem anterior não prova nada.
        else o.to_wa_id in (${mine})
          and coalesce((select bool_and(coalesce(
              coalesce(h.arrival_user_id,h.user_id)=${person}::uuid, false))
            from inbound_messages h
            where h.wa_id in (${mine}) and h.id<>${message.id} and h.received_at<=o.created_at
            group by h.received_at order by h.received_at desc limit 1), false)
      end
    union all
    select own.tenant_id, false, null from inbound_messages own
    cross join incoming
    where own.wa_message_id=${cited} and own.id<>${message.id}
      and own.received_at<=incoming.received_at
      and coalesce(own.arrival_user_id,own.user_id)=${person}::uuid
    limit 1`);
  return row;
}

/**
 * Adaptador de `SenderDirectory`. Roda com o papel `app_ingest`, o único que enxerga
 * `users`, `memberships`, `tenants` e `units` de todos os restaurantes (a mensagem ainda não
 * tem tenant). Devolve também os vínculos desativados; quem decide é o `resolveSender`.
 */
export function createSenderDirectory(db: Database): SenderDirectory {
  return {
    async atArrival(message) {
      const person = message.arrivalUserId;
      const unknown = { memberships: [], reference: null };
      if (!person) return unknown;
      let reference: CitedReference | null = null;
      if (message.replyToWaMessageId) {
        const reply = await citedByAuthor(db, message, person);
        if (!reply && !message.routedMembershipId) return unknown;
        if (reply)
          reference = {
            tenantId: reply.tenant_id,
            choosesCompany: reply.chooses,
            proactiveMessageId: reply.proactive_id,
          };
      }
      type Fact = Pick<
        SenderMembership,
        "tenantName" | "status" | "role" | "defaultUnitId" | "allUnits" | "tenantUnits" | "unitIds"
      > & { createdAt: string; preferredAt: string | null; deactivatedAt: string | null };
      const { rows } = await db.execute<{
        tenant_id: string;
        membership_id: string;
        snapshot: Fact;
      }>(sql`
        select * from subscription_routes_at(${person}::uuid,${message.id}::uuid)`);
      return {
        reference,
        memberships: rows.map(({ tenant_id, membership_id, snapshot: s }) => ({
          ...s,
          tenantId: tenant_id,
          membershipId: membership_id,
          userId: person,
          // Só os fatos de roteamento existem na chegada. A autorização vem do vínculo atual.
          userName: "",
          permissions: [],
          panelAccess: false,
          tenantUnitIds: s.unitIds,
          createdAt: new Date(s.createdAt),
          preferredAt: s.preferredAt ? new Date(s.preferredAt) : null,
          deactivatedAt: s.deactivatedAt ? new Date(s.deactivatedAt) : null,
        })),
      };
    },
    async findMemberships(phoneCandidates): Promise<readonly SenderMembership[]> {
      if (phoneCandidates.length === 0) return [];
      const rows = await db
        .select({
          membershipId: memberships.id,
          tenantId: memberships.tenantId,
          tenantName: tenants.name,
          userId: memberships.userId,
          userName: users.name,
          role: memberships.role,
          status: memberships.status,
          allUnits: memberships.allUnits,
          defaultUnitId: memberships.defaultUnitId,
          preferredAt: memberships.preferredAt,
          permissions: memberships.permissions,
          panelAccess: memberships.panelAccess,
          createdAt: memberships.createdAt,
          deactivatedAt: memberships.deactivatedAt,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
        .where(inArray(users.phoneE164, [...phoneCandidates]));
      if (rows.length === 0) return [];

      const tenantIds = [...new Set(rows.map((row) => row.tenantId))];
      const unitRows = await db
        .select({
          tenantId: units.tenantId,
          id: units.id,
          name: units.name,
          aliases: units.aliases,
          status: units.status,
        })
        .from(units)
        .where(inArray(units.tenantId, tenantIds));

      const accessRows = await db
        .select({ membershipId: membershipUnits.membershipId, unitId: membershipUnits.unitId })
        .from(membershipUnits)
        .where(
          inArray(
            membershipUnits.membershipId,
            rows.map((row) => row.membershipId),
          ),
        );

      return rows.map((row) => ({
        ...row,
        role: row.role as Role,
        // A data de desativação também vale: o vínculo desativado nunca conta como ativo.
        status: (row.deactivatedAt === null ? row.status : "deactivated") as MembershipStatus,
        permissions: row.permissions as AdditionalPermission[],
        unitIds: accessRows.filter((a) => a.membershipId === row.membershipId).map((a) => a.unitId),
        tenantUnitIds: unitRows.filter((unit) => unit.tenantId === row.tenantId).map((u) => u.id),
        tenantUnits: unitRows
          .filter((unit) => unit.tenantId === row.tenantId)
          .map((u) => ({
            id: u.id,
            name: u.name,
            aliases: u.aliases,
            status: u.status as CatalogStatus,
          })),
      }));
    },
  };
}
