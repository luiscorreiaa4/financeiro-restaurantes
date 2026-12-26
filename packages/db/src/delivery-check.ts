import {
  type AdditionalPermission,
  type CatalogStatus,
  canUseChannel,
  type DeliveryRequest,
  type DeliveryState,
  decideAccountAction,
  effectiveAccount,
  type MembershipStatus,
  type Role,
  type SenderMembership,
  sameReadScope,
  senderToActor,
} from "@app/core";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { memberships, tenants, users } from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { CORRECTION_DELIVERY } from "./correction-delivery";
import { canReadBatch, readBatch } from "./inbound-batch";
import { decodeAccount, type SnapshotRow } from "./subscription-repo";

interface UnitFact {
  id: string;
  name: string;
  aliases: string[];
  status: CatalogStatus;
  linked: boolean;
}
interface QuestionFact {
  open: boolean;
  expiresAt: string;
  sent: boolean;
  needsWrite: boolean;
  applied: boolean;
}

/** Lote ou vínculo que muda durante a conferência é relido; se não para de mudar, o job repete. */
const MAX_BATCH_READS = 3;

/**
 * Ver `TenantConversationRepo.confirmDelivery`. Em READ COMMITTED cada comando tem o próprio
 * retrato: por isso acesso, conta, pergunta e lote terminam num SELECT só. Quem pode ver o lote é
 * decidido antes dele, com o vínculo de então; a decisão só vale se o SELECT final trouxer o mesmo
 * lote e o mesmo vínculo. O relógio é lido depois de tudo, já fora da transação, e nada aqui espera
 * trava de linha.
 *
 * As outras empresas não cabem no SELECT final: a RLS mostra uma empresa por contexto. São lidas
 * imediatamente antes dele, em toda volta. Resta o intervalo entre a leitura de cada uma e a final
 * (as empresas seguintes e a troca de contexto): o que mudar nela aí dentro não é visto.
 */
export async function confirmDelivery(
  db: Database,
  request: DeliveryRequest,
): Promise<DeliveryState | null> {
  const { sender, messageId, phoneCandidates, clock, sourceId = null } = request;
  const { tenantId, userId } = sender;
  const read = await withTenant(db, tenantId, async (tx) => {
    const enter = (id: string) => tx.execute(sql`select set_config('app.tenant_id', ${id}, true)`);
    const otherIds = [...new Set(request.companyIds)].filter((id) => id !== tenantId);
    const readOthers = async () => {
      const others: Link[] = [];
      for (const id of otherIds) {
        await enter(id);
        const link = await readLink(tx, id, userId);
        if (link) others.push(link);
      }
      if (otherIds.length > 0) await enter(tenantId);
      return others;
    };

    const sources = sourceId === null ? [messageId] : [messageId, sourceId];
    for (let attempt = 0; attempt < MAX_BATCH_READS; attempt++) {
      const before = await readLink(tx, tenantId, userId, {
        question: sql`null`,
        stamp: batchStamp(tenantId, sources),
      });
      if (!before) return null;
      const unbatched = sourceId === null && before.stamp === EMPTY_STAMP;
      const batchReadable =
        unbatched || (await batchesReadable(tx, before.membership, messageId, sourceId));
      const others = await readOthers();
      const own = await readLink(tx, tenantId, userId, {
        question: request.question ? questionFact(request) : sql`null`,
        stamp: batchStamp(tenantId, sources),
      });
      if (!own) return null;
      const settled =
        own.stamp === before.stamp &&
        (unbatched || sameReadScope(before.membership, own.membership));
      if (settled) return { own, others, batchReadable };
    }
    throw new DeliveryUnsettledError();
  });
  if (!read) return null;

  const now = clock.now();
  const { own, others, batchReadable } = read;
  const account = effectiveAccount(own.account, now);
  const active =
    readable(own, now) &&
    canUseChannel(own.membership) &&
    own.membership.membershipId === sender.membershipId &&
    own.phone !== null &&
    phoneCandidates.includes(own.phone);
  const canRead = active && batchReadable && sameReadScope(sender, own.membership);
  const { question } = own;
  return {
    sender: own.membership,
    active,
    canRead,
    canWrite:
      canRead &&
      decideAccountAction(account, senderToActor(own.membership), "business_write").allowed,
    ...(request.question
      ? {
          question: {
            open: !!question?.open && new Date(question.expiresAt) > now,
            sent: !!question?.sent,
            needsWrite: !!question?.needsWrite,
            applied: !!question?.applied,
          },
        }
      : {}),
    companies: [own, ...others]
      .filter((link) => canUseChannel(link.membership))
      .map((link) => ({ membership: link.membership, readable: readable(link, now) })),
  };
}

/** O lote citado não parou de mudar: nada saiu, e o job deve repetir. */
export class DeliveryUnsettledError extends Error {
  constructor() {
    super("o lote mudou durante a conferência do envio");
    this.name = "DeliveryUnsettledError";
  }
}

type Link = NonNullable<Awaited<ReturnType<typeof readLink>>>;

function readable(link: Link, now: Date): boolean {
  const { status } = effectiveAccount(link.account, now);
  return status === "active" || status === "read_only";
}

/** Vínculo, pessoa, unidades e conta da empresa do contexto atual, num comando só. */
async function readLink(
  tx: Transaction,
  tenantId: string,
  userId: string,
  extra: { question: SQL; stamp: SQL } = { question: sql`null`, stamp: sql`null` },
) {
  const [row] = await tx
    .select({
      membershipId: memberships.id,
      tenantName: tenants.name,
      userName: users.name,
      phone: users.phoneE164,
      role: memberships.role,
      status: memberships.status,
      allUnits: memberships.allUnits,
      defaultUnitId: memberships.defaultUnitId,
      permissions: memberships.permissions,
      panelAccess: memberships.panelAccess,
      preferredAt: memberships.preferredAt,
      createdAt: memberships.createdAt,
      deactivatedAt: memberships.deactivatedAt,
      account: sql<SnapshotRow>`subscription_snapshot(${tenantId}::uuid)`,
      units: sql<UnitFact[]>`(
        select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name,
          'aliases', u.aliases, 'status', u.status, 'linked', exists (
            select 1 from membership_units l
            where l.tenant_id = u.tenant_id and l.unit_id = u.id
              and l.membership_id = memberships.id)) order by u.id), '[]'::jsonb)
        from units u where u.tenant_id = ${tenantId}::uuid)`,
      question: sql<QuestionFact | null>`${extra.question}`,
      stamp: sql<string | null>`${extra.stamp}`,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId)));
  if (!row) return null;
  const { phone, account, units, question, stamp, ...link } = row;
  const membership: SenderMembership = {
    ...link,
    tenantId,
    userId,
    role: link.role as Role,
    status: link.status as MembershipStatus,
    permissions: link.permissions as AdditionalPermission[],
    unitIds: units.filter((unit) => unit.linked).map((unit) => unit.id),
    tenantUnitIds: units.map((unit) => unit.id),
    tenantUnits: units.map(({ linked: _linked, ...unit }) => unit),
  };
  return { membership, phone, account: decodeAccount(account), question, stamp };
}

/** A pergunta aberta (ou, na falta dela, qualquer outra) que o envio leva. */
function questionFact({ question, sender, messageId }: DeliveryRequest): SQL {
  const target =
    question === "own" || !question
      ? sql`q.inbound_message_id = ${messageId}::uuid`
      : sql`q.id = ${question.id}::uuid`;
  return sql`(
    select jsonb_build_object('open', q.status = 'open', 'expiresAt', q.expires_at,
      'needsWrite', q.kind = 'clarify' and q.draft->>'kind' is distinct from 'query',
      'sent', exists (select 1 from outbound_messages o
        where o.tenant_id = q.tenant_id and o.inbound_message_id = q.inbound_message_id
          and o.purpose = 'question'),
      'applied', exists (select 1 from pending_questions r
        where r.tenant_id = q.tenant_id and r.draft->>'kind' = ${CORRECTION_DELIVERY}
          and r.draft->'choice'->>'questionId' = q.id::text))
    from pending_questions q
    where q.tenant_id = ${sender.tenantId}::uuid and q.user_id = ${sender.userId}::uuid
      and ${target}
    order by q.status = 'open' desc limit 1)`;
}

const EMPTY_STAMP = "[]";
/**
 * Carimbo dos lotes: quem pode vê-los depende da unidade, da categoria e do histórico, e toda
 * alteração cria versão. Igual antes e na leitura final, a conferência do lote ainda vale.
 */
const batchStamp = (tenantId: string, messageIds: readonly string[]): SQL<string> => sql`(
  select coalesce(jsonb_agg(jsonb_build_array(e.id, e.unit_id, e.category_id, c.is_sensitive,
    (select count(*) from entry_versions v
      where v.tenant_id = e.tenant_id and v.entry_id = e.id)) order by e.id), '[]'::jsonb)::text
  from entries e left join categories c on c.id = e.category_id
  where e.tenant_id = ${tenantId}::uuid and e.inbound_message_id in (${sql.join(
    messageIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}))`;

/** As mesmas regras da decisão da conta: o lote citado vale até com a unidade já inativa. */
async function batchesReadable(
  tx: Transaction,
  sender: SenderMembership,
  messageId: string,
  sourceId: string | null,
) {
  const own = await readBatch(tx, messageId);
  if (own.length > 0 && !(await canReadBatch(tx, sender, own))) return false;
  if (sourceId === null) return true;
  const source = await readBatch(tx, sourceId);
  return source.length > 0 && (await canReadBatch(tx, sender, source, { includeInactive: true }));
}
