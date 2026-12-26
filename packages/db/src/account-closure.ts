import { decideAccountAction, effectiveAccount } from "@app/core";
import { and, asc, eq, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import {
  aiUsage,
  auditLog,
  categories,
  entries,
  entryVersions,
  exports,
  feeReapplications,
  fiscalDocuments,
  importRows,
  imports,
  inboundMessages,
  internalAlerts,
  internalAudit,
  memberships,
  membershipUnits,
  outboundMessages,
  ownerEmailChanges,
  paymentMethods,
  pendingQuestions,
  salesChannels,
  subscriptionCommands,
  subscriptionEffects,
  subscriptionEvents,
  subscriptionIntervals,
  subscriptionPackages,
  subscriptionParts,
  subscriptionPurges,
  subscriptionQuotes,
  subscriptionRouting,
  subscriptions,
  suppliers,
  supportAccessGrants,
  supportAccessViews,
  taxSettings,
  tenantLimitOverrides,
  tenants,
  units,
  users,
  whatsappOptIns,
  whatsappQueries,
  whatsappStatusEvents,
} from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import {
  AccountAccessError,
  cancellationGeneration,
  deliveriesSettled,
  lockAccount,
  readAccount,
} from "./subscription-repo";
import { uuidv7 } from "./uuid";

// Encerramento irreversível (RF37.R6, RNF03.R4, DD-55). Tudo aqui roda na conexão administrativa,
// sempre por empresa e geração: o papel `app` continua sem DELETE no histórico e sem poder marcar
// `closed`. Nenhum erro ou resultado leva nome, telefone, e-mail ou conteúdo.

type CompanyTable = PgTable & { tenantId: AnyPgColumn };

/**
 * Tabelas apagadas, dos filhos para os pais. Tabela nova com `tenant_id` entra aqui (ou em
 * `KEPT_TABLES`) e ganha o gatilho `refuse_closed_company` na migration dela; o teste de
 * classificação cobra os dois. É o ponto de registro da F11 (`report_pdfs`, `ask_history` e
 * `ask_attempts`).
 */
const ELIMINATED: readonly (readonly [string, CompanyTable])[] = [
  ["subscription_parts", subscriptionParts],
  ["subscription_packages", subscriptionPackages],
  ["subscription_effects", subscriptionEffects],
  ["subscription_events", subscriptionEvents],
  ["subscription_commands", subscriptionCommands],
  ["subscription_quotes", subscriptionQuotes],
  ["import_rows", importRows],
  ["entry_versions", entryVersions],
  ["fiscal_documents", fiscalDocuments],
  ["entries", entries],
  ["imports", imports],
  ["pending_questions", pendingQuestions],
  ["whatsapp_opt_ins", whatsappOptIns],
  ["whatsapp_queries", whatsappQueries],
  ["ai_usage", aiUsage],
  ["whatsapp_status_events", whatsappStatusEvents],
  ["outbound_messages", outboundMessages],
  ["inbound_messages", inboundMessages],
  ["exports", exports],
  ["fee_reapplications", feeReapplications],
  ["tax_settings", taxSettings],
  ["support_access_views", supportAccessViews],
  ["support_access_grants", supportAccessGrants],
  ["owner_email_changes", ownerEmailChanges],
  ["tenant_limit_overrides", tenantLimitOverrides],
  ["internal_alerts", internalAlerts],
  ["audit_log", auditLog],
  // Apagar `membership_units` grava em `subscription_routing`, que referencia vínculo e unidade.
  ["membership_units", membershipUnits],
  ["subscription_routing", subscriptionRouting],
  ["subscription_intervals", subscriptionIntervals],
  ["memberships", memberships],
  ["units", units],
  ["sales_channels", salesChannels],
  ["payment_methods", paymentMethods],
  ["suppliers", suppliers],
  ["categories", categories],
];

/**
 * O que fica. [PROVISÓRIO: fundamento e prazo da guarda de cobrança dependem de validação
 * jurídica.] Faturas ficam como estão (datas, valor, situação, plano e referência opaca), a
 * assinatura fica sem os dados do cancelamento, a trilha da equipe fica sem alvo nem metadados.
 */
const KEPT_TABLES = {
  internal_audit: "anonymize",
  subscriptions: "anonymize",
  subscription_invoices: "retain",
  subscription_purges: "retain",
} as const;

/** Destino de cada tabela com `tenant_id`. `tenants` sobrevive como lápide anonimizada. */
export const CLOSURE_TABLES: Readonly<Record<string, "eliminate" | "anonymize" | "retain">> = {
  ...KEPT_TABLES,
  ...Object.fromEntries(ELIMINATED.map(([name]) => [name, "eliminate" as const])),
};

const CLOSED_COMPANY_NAME = "Empresa encerrada";
const REMOVED_PERSON_NAME = "Pessoa removida";
/** O fechamento só espera transações curtas. Passou disso, desfaz e tenta depois. */
const LOCK_TIMEOUT = "15s";

export type SuspensionReason =
  | "inconsistent"
  | "owner_missing"
  | "notice_missing"
  | "part_missing"
  | "delivery_window"
  | "billing_unconfirmed";

export type ClosureOutcome =
  | { readonly status: "closed" }
  /** Geração revertida, substituída ou já encerrada: zero efeito. */
  | { readonly status: "stale" }
  /** Caminho normal: ainda não é hora, ou há arquivo em trânsito. */
  | {
      readonly status: "waiting";
      readonly reason: "not_due" | "delivery_window" | "operations";
    }
  /** Falta uma condição de R6: a equipe precisa saber. A reversão continua possível. */
  | { readonly status: "suspended"; readonly reason: SuspensionReason };

export interface ClosureManifest {
  readonly tenantId: string;
  readonly generation: string;
}

export interface ClosureInput extends ClosureManifest {
  readonly now: Date;
  /** `INTERNAL_STAFF_EMAILS`: a equipe nunca é anonimizada. */
  readonly staffEmails: ReadonlySet<string>;
}

/** Chave única por empresa das operações com arquivo (`createFileGate`) e do fechamento. */
const fileLockKey = (tenantId: string) => sql`hashtextextended(${`account-files:${tenantId}`}, 0)`;

/** Com RLS valendo, um DELETE apagaria zero linhas em silêncio; assim o banco recusa a consulta. */
async function requireAdministrator(tx: Transaction) {
  await tx.execute(sql`set local row_security = off`);
  await tx.execute(sql`select set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`);
}

/** Por que `deliveriesSettled` recusou. A janela que termina hoje é o caminho normal de D91. */
async function deliveryProblem(
  tx: Transaction,
  { tenantId, generation, now }: ClosureInput,
): Promise<ClosureOutcome> {
  const { rows } = await tx.execute<{ noticed: boolean; covered: boolean; today: boolean }>(sql`
    select coalesce(p.status = 'ready' and p.notified_at is not null
                    and p.delivery_until is not null, false) as noticed,
           coalesce((select bool_and(coalesce(x.expires_at >= p.delivery_until, false))
                       from subscription_parts x
                      where x.tenant_id = p.tenant_id and x.package_id = p.id), false) as covered,
           coalesce((p.delivery_until at time zone 'America/Sao_Paulo')::date
                 <= (${now.toISOString()}::timestamptz at time zone 'America/Sao_Paulo')::date,
                    false) as today
      from memberships m
      left join subscription_packages p on p.tenant_id = m.tenant_id and p.user_id = m.user_id
       and p.generation = ${generation}::uuid and p.client_request_id is null
     where m.tenant_id = ${tenantId}::uuid and m.role = 'owner' and m.status = 'active'
       and m.deactivated_at is null`);
  if (rows.length === 0) return { status: "suspended", reason: "owner_missing" };
  if (rows.some((row) => !row.noticed)) return { status: "suspended", reason: "notice_missing" };
  if (rows.some((row) => !row.covered)) return { status: "suspended", reason: "part_missing" };
  return {
    status: rows.every((row) => row.today) ? "waiting" : "suspended",
    reason: "delivery_window",
  };
}

/**
 * Nada pendente com o provedor: sem efeito ou comando em aberto (inclusive uma reversão pedida) e,
 * se a assinatura chegou a ele, com o cancelamento desta geração confirmado. O aviso de entrega não
 * é cobrança e já foi exigido por `deliveriesSettled`; o de quem deixou de ser dono fica aberto.
 */
async function billingSettled(tx: Transaction, { tenantId, generation }: ClosureManifest) {
  const {
    rows: [row],
  } = await tx.execute<{ settled: boolean }>(sql`
    select not exists (select 1 from subscription_effects e
                        where e.tenant_id = s.tenant_id and e.completed_at is null
                          and e.action <> 'delivery_notice')
       and not exists (select 1 from subscription_commands c
                        where c.tenant_id = s.tenant_id and c.status = 'pending')
       and (s.subscription_ref is null
            or exists (select 1 from subscription_commands c
                        where c.tenant_id = s.tenant_id and c.action = 'cancel'
                          and c.cancellation_id = ${generation}::uuid and c.status = 'applied'))
           as settled
      from subscriptions s where s.tenant_id = ${tenantId}::uuid`);
  return row?.settled === true;
}

/** Sem esperar: quem está com arquivo em trânsito segura a chave compartilhada. */
async function filesIdle(tx: Transaction, tenantId: string): Promise<boolean> {
  const {
    rows: [row],
  } = await tx.execute<{ idle: boolean }>(
    sql`select pg_try_advisory_xact_lock(${fileLockKey(tenantId)}) as idle`,
  );
  return row?.idle === true;
}

/**
 * Quem só existe por causa desta empresa. Lido sem o recorte de RLS e com as pessoas travadas, para
 * enxergar vínculo em outra empresa (ativo ou não) e trabalho na equipe interna.
 */
async function exclusivePeople(
  tx: Transaction,
  tenantId: string,
  staffEmails: ReadonlySet<string>,
) {
  await tx.execute(sql`
    select u.id from users u
     where u.id in (select m.user_id from memberships m where m.tenant_id = ${tenantId}::uuid)
     order by u.id for update`);
  const { rows } = await tx.execute<{ id: string }>(sql`
    select u.id from users u
     where u.id in (select m.user_id from memberships m where m.tenant_id = ${tenantId}::uuid)
       and not exists (select 1 from memberships m
                        where m.user_id = u.id and m.tenant_id <> ${tenantId}::uuid)
       and coalesce(u.email <> all(${sql.param([...staffEmails])}::text[]), true)
       and not exists (select 1 from internal_audit x where x.actor_user_id = u.id)
       and not exists (select 1 from support_access_views x where x.staff_user_id = u.id)
       and not exists (select 1 from owner_email_changes x where x.requested_by = u.id)
       and not exists (select 1 from tenant_limit_overrides x where x.updated_by = u.id)
       and not exists (select 1 from referral_codes x where x.created_by = u.id)`);
  return rows.map((row) => row.id);
}

/** Linhas que sobraram em tabela que devia estar vazia para a empresa. */
async function residue(tx: Transaction, tenantId: string): Promise<number> {
  let total = 0;
  for (const [, table] of ELIMINATED) total += await tx.$count(table, eq(table.tenantId, tenantId));
  return total;
}

/**
 * Elimina e anonimiza, com a assinatura travada pelo chamador. Devolve só contagens por categoria.
 * `tenants` e `subscriptions` mudam antes, porque os gatilhos delas gravam históricos que saem
 * depois. Nenhum gatilho é desligado.
 */
async function eraseCompany(
  tx: Transaction,
  tenantId: string,
  staffEmails: ReadonlySet<string>,
): Promise<Record<string, number>> {
  // Conflita com a FK de toda gravação da empresa: a que está em curso termina antes daqui.
  await tx.execute(sql`select 1 from tenants where id = ${tenantId}::uuid for update`);
  const people = sql`${sql.param(await exclusivePeople(tx, tenantId, staffEmails))}::uuid[]`;
  const counts: Record<string, number> = {};
  const count = (name: string, result: { rowCount: number | null }) => {
    counts[name] = (counts[name] ?? 0) + (result.rowCount ?? 0);
  };

  // Mensagem ainda sem empresa só entra pelo id de quem participa apenas desta, nunca pelo telefone.
  const received = sql`(i.tenant_id = ${tenantId}::uuid or (i.tenant_id is null
    and (i.user_id = any(${people}) or i.arrival_user_id = any(${people}))))`;
  const sent = sql`(o.tenant_id = ${tenantId}::uuid or (o.tenant_id is null
    and o.inbound_message_id in (select i.id from inbound_messages i where ${received})))`;
  count(
    "whatsapp_status_events",
    await tx.execute(sql`delete from whatsapp_status_events e where e.tenant_id is null
      and e.wa_message_id in (select o.wa_message_id from outbound_messages o where ${sent})`),
  );
  count(
    "outbound_messages",
    await tx.execute(sql`delete from outbound_messages o where o.tenant_id is null and ${sent}`),
  );
  count(
    "inbound_messages",
    await tx.execute(sql`delete from inbound_messages i where i.tenant_id is null and ${received}`),
  );

  await tx
    .update(subscriptions)
    .set({
      nextBillingOn: null,
      paymentMethodLabel: null,
      scheduledChange: null,
      restrictionReason: null,
      cancellationId: null,
      canceledAt: null,
      canceledBy: null,
      cancellationReason: null,
      cancellationText: null,
    })
    .where(eq(subscriptions.tenantId, tenantId));
  await tx
    .update(tenants)
    .set({
      name: CLOSED_COMPANY_NAME,
      status: "closed",
      legalName: null,
      cnpj: null,
      segment: null,
      revenueRange: null,
      trialStartedAt: null,
      trialEndsAt: null,
      termsAcceptedAt: null,
      termsVersion: null,
      privacyVersion: null,
      dpaVersion: null,
      termsAcceptedBy: null,
      referralCodeId: null,
    })
    .where(eq(tenants.id, tenantId));

  for (const [name, table] of ELIMINATED)
    count(name, await tx.delete(table).where(eq(table.tenantId, tenantId)));
  count(
    "internal_audit",
    await tx
      .update(internalAudit)
      .set({ target: null, metadata: {} })
      .where(eq(internalAudit.tenantId, tenantId)),
  );

  // Acesso e rastros de autenticação de quem só existia aqui; a linha de `users` fica anônima.
  const login = sql`select u.id, u.email from users u where u.id = any(${people})`;
  count("sessions", await tx.execute(sql`delete from sessions where user_id = any(${people})`));
  count("accounts", await tx.execute(sql`delete from accounts where user_id = any(${people})`));
  count(
    "two_factors",
    await tx.execute(sql`delete from two_factors where user_id = any(${people})`),
  );
  count(
    "verifications",
    // Formatos do Better Auth: o id no valor (senha, 2FA) ou `<tipo>-otp-<e-mail>` no identificador.
    await tx.execute(sql`delete from verifications v using (${login}) p
      where v.value = p.id::text
         or v.identifier in ('sign-in-otp-' || p.email, 'email-verification-otp-' || p.email,
                             'forget-password-otp-' || p.email)
         or starts_with(v.identifier, 'change-email-otp-' || p.id::text || ':')`),
  );
  count(
    "signup_verifications",
    await tx.execute(
      sql`delete from signup_verifications v using (${login}) p where v.email = p.email`,
    ),
  );
  count(
    "auth_audit",
    // `email_hash` é o SHA-256 em hexadecimal do e-mail normalizado (`hashEmail` em create-auth.ts).
    await tx.execute(sql`delete from auth_audit x using (${login}) p
      where x.user_id = p.id or x.email_hash = encode(sha256(convert_to(p.email, 'UTF8')), 'hex')`),
  );
  count(
    "users",
    await tx
      .update(users)
      .set({
        name: REMOVED_PERSON_NAME,
        email: null,
        phoneE164: null,
        emailVerified: false,
        twoFactorEnabled: false,
        image: null,
        lastLoginAt: null,
        failedPasswordAttempts: 0,
        passwordLockedUntil: null,
        accountingOffice: null,
        crc: null,
        updatedAt: sql`now()`,
      })
      .where(sql`${users.id} = any(${people})`),
  );
  if ((await residue(tx, tenantId)) > 0) throw new Error("closure_residue");
  return counts;
}

/**
 * Fecha a conta se, sob a mesma trava da reversão, a geração ainda vale e todas as condições de R6
 * estão cumpridas. Uma transação só: elimina, grava o manifesto e marca `closed`, ou nada muda.
 * Nunca espera a rede: com arquivo em trânsito devolve `operations`.
 */
export async function closeAccount(
  adminDb: Database,
  input: ClosureInput,
): Promise<ClosureOutcome> {
  const { tenantId, generation, now, staffEmails } = input;
  return adminDb.transaction(async (tx): Promise<ClosureOutcome> => {
    await requireAdministrator(tx);
    const account = effectiveAccount(await lockAccount(tx, tenantId), now);
    if (account.status !== "canceled") return { status: "stale" };
    if ((await cancellationGeneration(tx, tenantId)) !== generation) return { status: "stale" };
    if (account.cancellationDay === null) return { status: "suspended", reason: "inconsistent" };
    const permits = (deliveryVerified: boolean) =>
      decideAccountAction(account, { kind: "system", deliveryVerified }, "close").allowed;
    if (!permits(true)) return { status: "waiting", reason: "not_due" };
    if (!permits(await deliveriesSettled(tx, tenantId, generation, now)))
      return deliveryProblem(tx, input);
    if (!(await billingSettled(tx, input)))
      return { status: "suspended", reason: "billing_unconfirmed" };
    if (!(await filesIdle(tx, tenantId))) return { status: "waiting", reason: "operations" };

    const counts = await eraseCompany(tx, tenantId, staffEmails);
    await tx
      .insert(subscriptionPurges)
      .values({ id: uuidv7(), tenantId, generation, counts, createdAt: now });
    return { status: "closed" };
  });
}

/** Encerramento já efetivado: só ids e o instante. */
export interface ClosureRecord extends ClosureManifest {
  readonly closedAt: Date;
}

/** Registro das eliminações, para guardar fora da cópia de segurança do banco. */
export async function closureRecords(adminDb: Database): Promise<ClosureRecord[]> {
  const p = subscriptionPurges;
  return adminDb
    .select({ tenantId: p.tenantId, generation: p.generation, closedAt: p.createdAt })
    .from(p)
    .innerJoin(tenants, and(eq(tenants.id, p.tenantId), eq(tenants.status, "closed")))
    .orderBy(asc(p.createdAt), asc(p.id));
}

/**
 * Restauração de cópia anterior ao encerramento: refaz a eliminação ANTES de liberar o acesso. O
 * registro é a autoridade (`closed` é terminal), então prazo e entrega não são reavaliados. Falso
 * se a cópia não tem a empresa. Os arquivos voltam a ficar pendentes de limpeza.
 */
export async function reapplyClosure(
  adminDb: Database,
  { tenantId, generation, closedAt }: ClosureRecord,
  staffEmails: ReadonlySet<string>,
): Promise<boolean> {
  return adminDb.transaction(async (tx) => {
    await requireAdministrator(tx);
    const [company] = await tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(eq(tenants.id, tenantId));
    if (!company) return false;
    await lockAccount(tx, tenantId);
    if (!(await filesIdle(tx, tenantId))) throw new Error("closure_operations_in_progress");
    const counts = await eraseCompany(tx, tenantId, staffEmails);
    const p = subscriptionPurges;
    await tx
      .insert(p)
      .values({ id: uuidv7(), tenantId, generation, counts, createdAt: closedAt })
      .onConflictDoUpdate({ target: [p.tenantId, p.generation], set: { verifiedAt: null } });
    return true;
  });
}

const manifestIs = ({ tenantId, generation }: ClosureManifest) =>
  and(eq(subscriptionPurges.tenantId, tenantId), eq(subscriptionPurges.generation, generation));

/** O manifesto existe, a conta está encerrada e a limpeza dos arquivos ainda não foi comprovada. */
export async function pendingPurge(adminDb: Database, manifest: ClosureManifest): Promise<boolean> {
  const p = subscriptionPurges;
  const [row] = await adminDb
    .select({ id: p.id })
    .from(p)
    .innerJoin(tenants, and(eq(tenants.id, p.tenantId), eq(tenants.status, "closed")))
    .where(and(manifestIs(manifest), sql`${p.verifiedAt} is null`));
  return row !== undefined;
}

/**
 * Soma os arquivos removidos à prova. Com `verifiedAt`, conclui: exige a conferência SQL na mesma
 * transação, e o chamador já provou a enumeração vazia.
 */
export async function recordPurge(
  adminDb: Database,
  manifest: ClosureManifest,
  removed: Readonly<Record<string, number>>,
  verifiedAt: Date | null,
): Promise<void> {
  await adminDb.transaction(async (tx) => {
    await requireAdministrator(tx);
    const [proof] = await tx
      .select({ counts: subscriptionPurges.counts })
      .from(subscriptionPurges)
      .where(and(manifestIs(manifest), sql`${subscriptionPurges.verifiedAt} is null`))
      .for("update");
    if (!proof) return;
    if (verifiedAt !== null && (await residue(tx, manifest.tenantId)) > 0)
      throw new Error("closure_residue");
    const counts = { ...(proof.counts as Record<string, number>) };
    // Prefixo próprio: `exports` também é tabela.
    for (const [store, amount] of Object.entries(removed))
      counts[`files_${store}`] = (counts[`files_${store}`] ?? 0) + amount;
    await tx.update(subscriptionPurges).set({ counts, verifiedAt }).where(manifestIs(manifest));
  });
}

/** Uma operação com arquivo da empresa: enquanto não for solta, a conta não fecha. */
export interface FileOperation {
  /** Dispara se a conexão do registro cair: a operação deixou de estar protegida. */
  readonly signal: AbortSignal;
  /** Falso se a proteção caiu antes do fim: o fechamento pode ter passado. */
  release(): Promise<boolean>;
}

export interface FileGate {
  /** Espera no máximo um fechamento em curso. Conta encerrada lança `AccountAccessError("closed")`. */
  enter(tenantId: string): Promise<FileOperation>;
  close(): Promise<void>;
}

const RETRY_MS = 50;

/**
 * Dreno do encerramento (RF37.R6). Quem grava ou serve arquivo segura um advisory lock
 * compartilhado da empresa, fora de transação; o fechamento tenta o exclusivo sem esperar.
 *
 * O registro vale enquanto a conexão existe: processo que morre solta sozinho, sem prazo que
 * precise provar que a operação parou. Uma conexão por processo segura todos os registros (o lock
 * é contado por sessão), então download lento não esgota o pool. Exige conexão direta com o
 * Postgres: um pooler em modo de transação perderia o lock.
 */
export function createFileGate(deps: { connectionString: string; appDb: Database }): FileGate {
  type Session = {
    client: pg.Client;
    lost: AbortController;
    /** Uma consulta por vez: a conexão é dividida por todas as operações do processo. */
    ask(statement: string, tenantId: string): Promise<boolean>;
  };
  let current: Promise<Session> | null = null;

  function session(): Promise<Session> {
    if (current) return current;
    const lost = new AbortController();
    const client = new pg.Client({ connectionString: deps.connectionString, keepAlive: true });
    const drop = () => {
      if (current === opening) current = null;
      lost.abort();
    };
    client.on("error", drop);
    client.on("end", drop);
    let turn: Promise<unknown> = Promise.resolve();
    const ask = (statement: string, tenantId: string) => {
      const answer = turn.then(async () => {
        const { rows } = await client.query<{ held: boolean }>(statement, [
          `account-files:${tenantId}`,
        ]);
        return rows[0]?.held === true;
      });
      turn = answer.catch(() => undefined);
      return answer;
    };
    const opening: Promise<Session> = client.connect().then(
      () => ({ client, lost, ask }),
      (error: unknown) => {
        drop();
        throw error;
      },
    );
    current = opening;
    return opening;
  }

  const LOCK = "select pg_try_advisory_lock_shared(hashtextextended($1, 0)) as held";
  const UNLOCK = "select pg_advisory_unlock_shared(hashtextextended($1, 0)) as held";

  return {
    async enter(tenantId) {
      const { lost, ask } = await session();
      while (!(await ask(LOCK, tenantId)))
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      let released: Promise<boolean> | undefined;
      const release = () => {
        released ??= lost.signal.aborted
          ? Promise.resolve(false)
          : ask(UNLOCK, tenantId).catch(() => false);
        return released;
      };
      try {
        // Lido depois do lock: um fechamento que passou antes já aparece aqui.
        const { status } = await withTenant(deps.appDb, tenantId, (tx) =>
          readAccount(tx, tenantId),
        );
        if (status === "closed") throw new AccountAccessError("closed");
      } catch (error) {
        await release();
        throw error;
      }
      return { signal: lost.signal, release };
    },
    async close() {
      const open = await current?.catch(() => null);
      await open?.client.end();
    },
  };
}

/** Grava um arquivo sob o registro. Se a proteção caiu no meio, desfaz e falha. */
export async function storeInGate<T>(
  gate: Pick<FileGate, "enter">,
  tenantId: string,
  store: () => Promise<T>,
  undo: (stored: T) => Promise<void>,
): Promise<T> {
  const operation = await gate.enter(tenantId);
  let stored: T;
  try {
    stored = await store();
  } catch (error) {
    await operation.release();
    throw error;
  }
  if (await operation.release()) return stored;
  await undo(stored);
  throw new Error("file_gate_lost");
}
