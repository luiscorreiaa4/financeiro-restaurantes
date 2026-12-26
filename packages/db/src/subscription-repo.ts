import type {
  AccountDecision,
  AccountSnapshot,
  AccountStatus,
  BillingCycle,
  PaidPlan,
  RestrictionReason,
} from "@app/core";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  memberships,
  subscriptionCommands,
  subscriptionEffects,
  subscriptionIntervals,
  subscriptionInvoices,
  subscriptionPackages,
  subscriptionParts,
  subscriptionQuotes,
  subscriptions,
  tenants,
  users,
} from "../schema";
import type { Transaction } from "./client";
import { uuidv7 } from "./uuid";

export class AccountAccessError extends Error {
  constructor(
    readonly reason: Extract<AccountDecision, { allowed: false }>["reason"] | "inconsistent",
  ) {
    super(reason);
    this.name = "AccountAccessError";
  }
}

/** Formato de subscription_snapshot, construído no banco exclusivamente com colunas tipadas. */
export interface SnapshotRow {
  status: AccountStatus;
  restrictionReason: RestrictionReason | null;
  canceledAt: string | null;
  billing:
    | { kind: "trial" | "pending"; trialStartedAt: string | null; trialEndsAt: string | null }
    | {
        kind: "contract";
        plan: PaidPlan;
        billingCycle: BillingCycle;
        contractedUnits: number;
        oldestOpenDueOn: string | null;
      }
    | { kind: "unresolved" };
}

const dateOrNull = (value: string | null) => (value === null ? null : new Date(value));

export function decodeAccount(row: SnapshotRow): AccountSnapshot {
  const { billing } = row;
  return {
    status: row.status,
    restrictionReason: row.restrictionReason,
    canceledAt: dateOrNull(row.canceledAt),
    billing:
      "trialStartedAt" in billing
        ? {
            kind: billing.kind,
            trialStartedAt: dateOrNull(billing.trialStartedAt),
            trialEndsAt: dateOrNull(billing.trialEndsAt),
          }
        : billing,
  };
}

export async function readAccount(tx: Transaction, tenantId: string): Promise<AccountSnapshot> {
  const {
    rows: [row],
  } = await tx.execute<{ snapshot: SnapshotRow | null }>(
    sql`select subscription_snapshot(${tenantId}::uuid) as snapshot`,
  );
  if (!row?.snapshot) throw new AccountAccessError("inconsistent");
  return decodeAccount(row.snapshot);
}

/** Primeira trava do escritor. Em READ COMMITTED a consulta seguinte já vê faturas e tenant do vencedor. */
export async function lockAccount(tx: Transaction, tenantId: string): Promise<AccountSnapshot> {
  const [row] = await tx
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenantId))
    .for("update");
  if (!row) throw new AccountAccessError("inconsistent");
  return readAccount(tx, tenantId);
}

/** Ausência de histórico na chegada é incerteza, jamais autorização pelo estado atual. */
export async function readAccountAt(
  tx: Transaction,
  tenantId: string,
  at: Date,
): Promise<AccountSnapshot | null> {
  const h = subscriptionIntervals;
  const [row] = await tx
    .select({ snapshot: h.snapshot })
    .from(h)
    .where(and(eq(h.tenantId, tenantId), lte(h.validFrom, at)))
    .orderBy(desc(h.validFrom), desc(h.ordinal))
    .limit(1);
  return row ? decodeAccount(row.snapshot as SnapshotRow) : null;
}

/**
 * B4: só após atribuição ao tenant. A data não basta se a transação que alterou a
 * assinatura estava em aberto na chegada. O histórico anterior à F9 não é inferido.
 */
export async function readAccountForInbound(
  tx: Transaction,
  tenantId: string,
  messageId: string,
): Promise<AccountSnapshot | null> {
  const {
    rows: [row],
  } = await tx.execute<{ snapshot: SnapshotRow }>(sql`
   select h.snapshot from inbound_messages i join subscription_intervals h on h.tenant_id=i.tenant_id
   where i.tenant_id=${tenantId} and i.id=${messageId} and i.arrival_snapshot is not null
   and i.user_id=i.arrival_user_id
   and h.valid_from<=i.received_at and pg_visible_in_snapshot(h.recorded_xid::xid8,i.arrival_snapshot::pg_snapshot)
   order by h.valid_from desc,h.ordinal desc limit 1`);
  return row ? decodeAccount(row.snapshot) : null;
}

// Leituras e escritas da rota do dono (C2). O chamador já autorizou na mesma transação, com o
// tenant do contexto; a RLS e o filtro explícito repetem o recorte.

/** A assinatura com o plano e o prazo do teste, que moram em `tenants`. */
export async function readSubscriptionRecord(tx: Transaction, tenantId: string) {
  const [row] = await tx
    .select({
      subscription: subscriptions,
      plan: tenants.plan,
      trialEndsAt: tenants.trialEndsAt,
    })
    .from(subscriptions)
    .innerJoin(tenants, eq(tenants.id, subscriptions.tenantId))
    .where(eq(subscriptions.tenantId, tenantId));
  if (!row) throw new AccountAccessError("inconsistent");
  return row;
}

export async function findSubscriptionCommand(
  tx: Transaction,
  tenantId: string,
  userId: string,
  clientRequestId: string,
) {
  const c = subscriptionCommands;
  const [row] = await tx
    .select()
    .from(c)
    .where(
      and(eq(c.tenantId, tenantId), eq(c.userId, userId), eq(c.clientRequestId, clientRequestId)),
    );
  return row ?? null;
}

export async function insertSubscriptionCommand(
  tx: Transaction,
  values: typeof subscriptionCommands.$inferInsert,
) {
  await tx.insert(subscriptionCommands).values(values);
}

export async function pendingSubscriptionActions(tx: Transaction, tenantId: string) {
  const c = subscriptionCommands;
  const rows = await tx
    .selectDistinct({ action: c.action })
    .from(c)
    .where(and(eq(c.tenantId, tenantId), eq(c.status, "pending")));
  return new Set(rows.map((r) => r.action));
}

export async function insertSubscriptionQuote(
  tx: Transaction,
  values: typeof subscriptionQuotes.$inferInsert,
) {
  await tx.insert(subscriptionQuotes).values(values);
}

/** Só a cotação do próprio dono nesta empresa. */
export async function findSubscriptionQuote(
  tx: Transaction,
  tenantId: string,
  userId: string,
  quoteId: string,
) {
  const q = subscriptionQuotes;
  const [row] = await tx
    .select()
    .from(q)
    .where(and(eq(q.tenantId, tenantId), eq(q.userId, userId), eq(q.id, quoteId)));
  return row ?? null;
}

/** A seleção da troca confirmada que ainda aguarda a virada. */
export async function findCommandSelection(tx: Transaction, tenantId: string, commandId: string) {
  const c = subscriptionCommands;
  const q = subscriptionQuotes;
  const [row] = await tx
    .select({
      plan: q.plan,
      billingCycle: q.billingCycle,
      contractedUnits: q.contractedUnits,
    })
    .from(c)
    .innerJoin(q, and(eq(q.tenantId, c.tenantId), eq(q.id, c.quoteId)))
    .where(and(eq(c.tenantId, tenantId), eq(c.id, commandId)));
  return row ?? null;
}

export async function readSubscriptionMemberName(
  tx: Transaction,
  tenantId: string,
  userId: string,
) {
  const [row] = await tx
    .select({
      name: sql<
        string | null
      >`coalesce(nullif(btrim(${memberships.displayName}), ''), nullif(btrim(${users.name}), ''))`,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId)));
  return row?.name ?? null;
}

/** O pacote mais recente deste destinatário na geração de cancelamento vigente. */
export async function findDeliveryPackage(
  tx: Transaction,
  tenantId: string,
  userId: string,
  generation: string,
) {
  const p = subscriptionPackages;
  const [row] = await tx
    .select({ id: p.id, status: p.status, deliveryUntil: p.deliveryUntil })
    .from(p)
    .where(and(eq(p.tenantId, tenantId), eq(p.userId, userId), eq(p.generation, generation)))
    .orderBy(desc(p.createdAt), desc(p.id))
    .limit(1);
  return row ?? null;
}

export async function findSubscriptionInvoice(
  tx: Transaction,
  tenantId: string,
  invoiceId: string,
) {
  const i = subscriptionInvoices;
  const [row] = await tx
    .select({ id: i.id, status: i.status })
    .from(i)
    .where(and(eq(i.tenantId, tenantId), eq(i.id, invoiceId)));
  return row ?? null;
}

export async function hasOpenInvoice(tx: Transaction, tenantId: string) {
  const i = subscriptionInvoices;
  const [row] = await tx
    .select({ id: i.id })
    .from(i)
    .where(and(eq(i.tenantId, tenantId), eq(i.status, "open")))
    .limit(1);
  return row !== undefined;
}

/** Ordem decrescente de emissão e ID; anuladas não são cobrança do cliente. */
export async function listSubscriptionInvoices(
  tx: Transaction,
  tenantId: string,
  page: { after: { issuedOn: string; id: string } | null; limit: number },
) {
  const i = subscriptionInvoices;
  const { after } = page;
  return tx
    .select({
      id: i.id,
      issuedOn: i.issuedOn,
      dueOn: i.dueOn,
      amountCents: i.amountCents,
      status: i.status,
      plan: i.plan,
      billingCycle: i.billingCycle,
    })
    .from(i)
    .where(
      and(
        eq(i.tenantId, tenantId),
        ne(i.status, "void"),
        after
          ? or(
              lt(i.issuedOn, after.issuedOn),
              and(eq(i.issuedOn, after.issuedOn), lt(i.id, after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(i.issuedOn), desc(i.id))
    .limit(page.limit);
}

// Pacote integral e entrega (RF37.R6). O chamador já tem a trava da conta na mesma transação.

/** Alcance de uma parte, em meses civis a partir do lançamento mais antigo. */
const PART_MONTHS = 24;

/** Donos ativos: os titulares da entrega. */
export async function activeOwners(tx: Transaction, tenantId: string): Promise<string[]> {
  const m = memberships;
  const rows = await tx
    .select({ userId: m.userId })
    .from(m)
    .where(
      and(
        eq(m.tenantId, tenantId),
        eq(m.role, "owner"),
        eq(m.status, "active"),
        isNull(m.deactivatedAt),
      ),
    )
    .orderBy(m.userId);
  return rows.map((row) => row.userId);
}

/** Geração vigente do cancelamento; nula com a conta não cancelada. */
export async function cancellationGeneration(tx: Transaction, tenantId: string) {
  const [row] = await tx
    .select({ id: subscriptions.cancellationId })
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenantId));
  return row?.id ?? null;
}

/**
 * Cria o pacote com a seleção congelada: todos os lançamentos da empresa, com a versão de cada
 * um, por competência, criação e id. Um só comando lê e grava, então o retrato é consistente.
 * Cada parte cobre até 24 meses civis e `maxRows` lançamentos; conta vazia ganha uma parte vazia.
 * Nulo se já existe pacote para a mesma chave (pedido ou geração).
 */
export async function freezePackage(
  tx: Transaction,
  input: {
    id: string;
    tenantId: string;
    userId: string;
    clientRequestId: string | null;
    generation: string | null;
    createdAt: Date;
    maxRows: number;
  },
): Promise<string | null> {
  const { id, tenantId } = input;
  const { rows } = await tx.execute<{ sizes: number[] }>(sql`
    with dated as (
      select e.id, e.version, e.occurred_on, e.created_at,
             (extract(year from e.occurred_on) * 12 + extract(month from e.occurred_on))::int as month
        from entries e where e.tenant_id = ${tenantId}::uuid
    ), windowed as (
      select *, (month - min(month) over ()) / ${PART_MONTHS}::int as span from dated
    ), numbered as (
      select *, (row_number() over (
                  partition by span order by occurred_on, created_at, id) - 1) / ${input.maxRows}::int as slice
        from windowed
    ), parts as (
      select span, slice, count(*)::int as size,
             jsonb_build_object(
               'from', min(occurred_on), 'to', max(occurred_on),
               'entries', jsonb_agg(id || ':' || version order by occurred_on, created_at, id)) as part
        from numbered group by span, slice
    ), selection as (
      select coalesce(jsonb_agg(part order by span, slice),
                      '[{"from":null,"to":null,"entries":[]}]') as parts,
             coalesce(jsonb_agg(size order by span, slice), '[0]') as sizes
        from parts
    ), created as (
      insert into subscription_packages
        (id, tenant_id, user_id, client_request_id, generation, created_at, selection)
      select ${id}::uuid, ${tenantId}::uuid, ${input.userId}::uuid, ${input.clientRequestId}::uuid,
             ${input.generation}::uuid, ${input.createdAt.toISOString()}::timestamptz,
             jsonb_build_object('cutAt', ${input.createdAt.toISOString()}::text, 'parts', parts)
        from selection
      on conflict do nothing returning id
    )
    select selection.sizes from selection, created`);
  const [row] = rows;
  if (!row) return null;
  await tx.insert(subscriptionParts).values(
    row.sizes.map((rowCount, position) => ({
      id: uuidv7(),
      tenantId,
      packageId: id,
      position,
      rowCount,
    })),
  );
  return id;
}

const packageColumns = {
  id: subscriptionPackages.id,
  userId: subscriptionPackages.userId,
  clientRequestId: subscriptionPackages.clientRequestId,
  generation: subscriptionPackages.generation,
  status: subscriptionPackages.status,
  errorCode: subscriptionPackages.errorCode,
  notifiedAt: subscriptionPackages.notifiedAt,
  deliveryUntil: subscriptionPackages.deliveryUntil,
};
const partColumns = {
  id: subscriptionParts.id,
  packageId: subscriptionParts.packageId,
  position: subscriptionParts.position,
  rowCount: subscriptionParts.rowCount,
  fileKey: subscriptionParts.fileKey,
  expiresAt: subscriptionParts.expiresAt,
  linkHash: subscriptionParts.linkHash,
  linkExpiresAt: subscriptionParts.linkExpiresAt,
};

/** O pacote sem a seleção, que pode ter milhões de caracteres. */
export async function findPackage(tx: Transaction, tenantId: string, packageId: string) {
  const p = subscriptionPackages;
  const [row] = await tx
    .select(packageColumns)
    .from(p)
    .where(and(eq(p.tenantId, tenantId), eq(p.id, packageId)));
  return row ?? null;
}
export type PackageRow = NonNullable<Awaited<ReturnType<typeof findPackage>>>;

export async function findPackageByRequest(
  tx: Transaction,
  tenantId: string,
  userId: string,
  clientRequestId: string,
) {
  const p = subscriptionPackages;
  const [row] = await tx
    .select(packageColumns)
    .from(p)
    .where(
      and(eq(p.tenantId, tenantId), eq(p.userId, userId), eq(p.clientRequestId, clientRequestId)),
    );
  return row ?? null;
}

/** Pedidos do próprio dono ainda sem desfecho. A entrega automática não conta. */
export async function countPendingPackages(tx: Transaction, tenantId: string, userId: string) {
  const p = subscriptionPackages;
  const [row] = await tx
    .select({ pending: count() })
    .from(p)
    .where(
      and(
        eq(p.tenantId, tenantId),
        eq(p.userId, userId),
        isNotNull(p.clientRequestId),
        inArray(p.status, ["queued", "generating"]),
      ),
    );
  return row?.pending ?? 0;
}

/** Trabalho a retomar: pedidos sem fim e as entregas automáticas da geração vigente. */
export async function resumablePackages(
  tx: Transaction,
  tenantId: string,
  generation: string | null,
) {
  const p = subscriptionPackages;
  const rows = await tx
    .select({ id: p.id })
    .from(p)
    .where(
      and(
        eq(p.tenantId, tenantId),
        or(
          and(isNotNull(p.clientRequestId), inArray(p.status, ["queued", "generating"])),
          generation === null
            ? undefined
            : and(isNull(p.clientRequestId), eq(p.generation, generation)),
        ),
      ),
    )
    .orderBy(p.createdAt, p.id);
  return rows.map((row) => row.id);
}

export async function listPackageParts(tx: Transaction, tenantId: string, packageId: string) {
  const t = subscriptionParts;
  return tx
    .select(partColumns)
    .from(t)
    .where(and(eq(t.tenantId, tenantId), eq(t.packageId, packageId)))
    .orderBy(t.position);
}
export type PartRow = Awaited<ReturnType<typeof listPackageParts>>[number];

export async function updatePackage(
  tx: Transaction,
  tenantId: string,
  packageId: string,
  values: Partial<
    Pick<
      typeof subscriptionPackages.$inferInsert,
      "status" | "errorCode" | "notifiedAt" | "deliveryUntil"
    >
  >,
) {
  const p = subscriptionPackages;
  await tx
    .update(p)
    .set(values)
    .where(and(eq(p.tenantId, tenantId), eq(p.id, packageId)));
}

/** Troca a cópia da parte só se ela ainda for a que o gerador leu. O link era da cópia anterior. */
export async function replacePartFile(
  tx: Transaction,
  tenantId: string,
  part: PartRow,
  next: { fileKey: string; expiresAt: Date },
): Promise<boolean> {
  const t = subscriptionParts;
  const rows = await tx
    .update(t)
    .set({ ...next, linkHash: null, linkExpiresAt: null })
    .where(
      and(
        eq(t.tenantId, tenantId),
        eq(t.id, part.id),
        part.fileKey === null ? isNull(t.fileKey) : eq(t.fileKey, part.fileKey),
      ),
    )
    .returning({ id: t.id });
  return rows.length === 1;
}

/** Grava o link da cópia atual, no lugar do anterior. Falso se a cópia já é outra. */
export async function savePartLink(
  tx: Transaction,
  tenantId: string,
  part: PartRow,
  link: { linkHash: string; linkExpiresAt: Date },
): Promise<boolean> {
  if (part.fileKey === null) return false;
  const t = subscriptionParts;
  const rows = await tx
    .update(t)
    .set(link)
    .where(and(eq(t.tenantId, tenantId), eq(t.id, part.id), eq(t.fileKey, part.fileKey)))
    .returning({ id: t.id });
  return rows.length === 1;
}

/** Trava a parte que usa este arquivo, para a remoção não cruzar com uma troca. */
export async function lockPartByFile(tx: Transaction, tenantId: string, fileKey: string) {
  const t = subscriptionParts;
  const [row] = await tx
    .select(partColumns)
    .from(t)
    .where(and(eq(t.tenantId, tenantId), eq(t.fileKey, fileKey)))
    .for("update");
  return row ?? null;
}

/** O vencimento fica: ele prova até quando a cópia esteve disponível. */
export async function clearPartFile(tx: Transaction, tenantId: string, partId: string) {
  const t = subscriptionParts;
  await tx
    .update(t)
    .set({ fileKey: null, linkHash: null, linkExpiresAt: null })
    .where(and(eq(t.tenantId, tenantId), eq(t.id, partId)));
}

export async function expiredPartFiles(tx: Transaction, tenantId: string, now: Date) {
  const t = subscriptionParts;
  return tx
    .select({ packageId: t.packageId, fileKey: sql<string>`${t.fileKey}` })
    .from(t)
    .where(and(eq(t.tenantId, tenantId), isNotNull(t.fileKey), lte(t.expiresAt, now)))
    .orderBy(t.packageId, t.position);
}

const DELIVERY_NOTICE = "delivery_notice";

/**
 * O aviso em aberto desta entrega, ou um novo. Repetir reaproveita a linha: o adaptador recebe a
 * mesma identidade e não duplica. Cada nova entrega da mesma geração tem o próprio marco.
 */
export async function reserveDeliveryNotice(
  tx: Transaction,
  target: { tenantId: string; generation: string; recipientId: string },
  now: Date,
) {
  const e = subscriptionEffects;
  const previous = await tx
    .select({ id: e.id, milestone: e.milestone, completedAt: e.completedAt })
    .from(e)
    .where(
      and(
        eq(e.tenantId, target.tenantId),
        eq(e.generation, target.generation),
        eq(e.recipientId, target.recipientId),
        eq(e.action, DELIVERY_NOTICE),
      ),
    );
  const open = previous.find((row) => row.completedAt === null);
  if (open) {
    await tx
      .update(e)
      .set({ attempts: sql`${e.attempts} + 1`, dueAt: now })
      .where(eq(e.id, open.id));
    return { id: open.id, milestone: open.milestone };
  }
  const notice = { id: uuidv7(), milestone: `export_ready_${previous.length + 1}` };
  await tx
    .insert(e)
    .values({ ...target, ...notice, action: DELIVERY_NOTICE, dueAt: now, attempts: 1 });
  return notice;
}

export async function completeDeliveryNotice(
  tx: Transaction,
  tenantId: string,
  noticeId: string,
  now: Date,
) {
  const e = subscriptionEffects;
  await tx
    .update(e)
    .set({ completedAt: now })
    .where(and(eq(e.tenantId, tenantId), eq(e.id, noticeId)));
}

/**
 * RF37.R6, para o fechamento (B6b): todos os donos ativos desta geração têm entrega comprovada e
 * janela encerrada? Exige a geração vigente, ao menos um dono ativo e, para cada um, aviso aceito,
 * sete dias corridos e cópias que cobriram a janela inteira. O chamador tem a trava da conta.
 */
export async function deliveriesSettled(
  tx: Transaction,
  tenantId: string,
  generation: string,
  now: Date,
): Promise<boolean> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const {
    rows: [row],
  } = await tx.execute<{ settled: boolean }>(sql`
    select coalesce(bool_and(exists (
             select 1 from subscription_packages p
              where p.tenant_id = m.tenant_id and p.user_id = m.user_id
                and p.generation = s.cancellation_id and p.client_request_id is null
                and p.status = 'ready' and p.notified_at is not null
                and p.delivery_until <= ${at}
                and p.delivery_until >= p.notified_at + interval '168 hours'
                and exists (select 1 from subscription_parts x
                             where x.tenant_id = p.tenant_id and x.package_id = p.id)
                and not exists (select 1 from subscription_parts x
                                 where x.tenant_id = p.tenant_id and x.package_id = p.id
                                   and (x.expires_at >= p.delivery_until) is not true)
           )), false) as settled
      from subscriptions s
      join tenants t on t.id = s.tenant_id and t.status = 'canceled'
      join memberships m on m.tenant_id = s.tenant_id and m.role = 'owner'
       and m.status = 'active' and m.deactivated_at is null
     where s.tenant_id = ${tenantId}::uuid and s.cancellation_id = ${generation}::uuid`);
  return row?.settled === true;
}
