import {
  averageCostPerMessage,
  businessMonthRange,
  currentBusinessMonth,
  effectiveLimits,
  NO_OVERRIDES,
  normalizeCnpj,
  ratioPermille,
} from "@app/core";
import {
  ENTRY_CURSOR_MAX,
  type InternalAccountDetail,
  type InternalAccountItem,
  type InternalAccountList,
  type InternalAlertList,
  type InternalHealth,
  type InternalUsage,
  internalHealthFailureSchema,
  SEND_ERROR_TITLE_MAX,
} from "@app/core/contracts";
import { type SQL, sql } from "drizzle-orm";
import type { Database } from "./client";
import { InvalidCursorError, isCreatedAtText, toCents as toSafeInt } from "./entry-reader";
import { quotaPlan } from "./tenant-limits-store";
import { isUuid } from "./uuid";

// Leituras do painel interno (RF38) com o papel `app_internal`, que enxerga todas as empresas.
// Só há GRANT em colunas de metadado: toda consulta nomeia as colunas e nenhuma lê `entries`
// (o último lançamento vem de `internal_last_entry_at()`).

/** Máximo de falhas de processamento e de envio na resposta de saúde. */
export const INTERNAL_HEALTH_FAILURES_MAX = 100;

/** Provedor que só transcreve; o custo dos demais é de LLM. */
const TRANSCRIPTION_PROVIDER = "openai";
/** Meta: status de mensagem enviada que não foi entregue. */
const SEND_FAILED = "failed";
/** O que se digita num celular; texto com letra é busca por nome. */
const PHONE_TEXT = /^[\d\s()+.-]+$/;
const PHONE_SUFFIX_MIN = 4;
const CNPJ_LENGTH = 14;

/** Instante como texto ISO em UTC, com os microssegundos que o cursor precisa. */
const utcText = (column: string): SQL =>
  sql.raw(`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

interface Cursor {
  readonly v: string;
  readonly id: string;
}

const encodeCursor = ({ v, id }: Cursor): string =>
  Buffer.from(JSON.stringify({ s: "accounts", v, id }), "utf8").toString("base64url");

/** Confere tudo antes de chegar ao SQL: valor malformado derrubaria a consulta. */
function decodeCursor(text: string): Cursor {
  if (text.length > ENTRY_CURSOR_MAX) throw new InvalidCursorError();
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof payload !== "object" || payload === null) throw new InvalidCursorError();
  const { s, v, id } = payload as Record<string, unknown>;
  if (s !== "accounts" || typeof v !== "string" || typeof id !== "string") {
    throw new InvalidCursorError();
  }
  if (!isUuid(id) || !isCreatedAtText(v)) throw new InvalidCursorError();
  return { v, id };
}

/** Nome, CNPJ inteiro ou final do celular do dono. */
function searchCondition(q: string): SQL {
  // `%`, `_` e `\` do usuário são texto, não coringa.
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const options = [sql`t.name ilike ${pattern} escape '\\'`];
  const cnpj = normalizeCnpj(q);
  if (cnpj.length === CNPJ_LENGTH) options.push(sql`t.cnpj = ${cnpj}`);
  const digits = q.replace(/\D/g, "");
  if (PHONE_TEXT.test(q) && digits.length >= PHONE_SUFFIX_MIN) {
    options.push(sql`exists (
      select 1 from memberships m join users u on u.id = m.user_id
      where m.tenant_id = t.id and m.role = 'owner' and u.phone_e164 like ${`%${digits}`}
    )`);
  }
  return sql`(${sql.join(options, sql` or `)})`;
}

interface RawAccount extends Record<string, unknown> {
  id: string;
  name: string;
  plan: string;
  status: InternalAccountItem["status"];
  cnpj: string | null;
  created_at: string;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  unit_count: number;
  active_user_count: number;
  last_entry_at: string | null;
  has_alert: boolean;
}

/** Colunas da conta; `month` é o mês do marcador de alerta. */
const accountsQuery = (month: string, where: SQL, tail: SQL): SQL => sql`
  select t.id, t.name, t.plan, t.status, t.cnpj,
    ${utcText("t.created_at")} as created_at,
    ${utcText("t.trial_started_at")} as trial_started_at,
    ${utcText("t.trial_ends_at")} as trial_ends_at,
    (select count(*) from units u where u.tenant_id = t.id)::int as unit_count,
    (select count(*) from memberships m
      where m.tenant_id = t.id and m.status = 'active')::int as active_user_count,
    ${utcText("le.last_entry_at")} as last_entry_at,
    exists (select 1 from internal_alerts a
      where a.tenant_id = t.id and a.month = ${`${month}-01`}::date) as has_alert
  from tenants t
  left join internal_last_entry_at() le on le.tenant_id = t.id
  where ${where}
  ${tail}
`;

const toAccountItem = (row: RawAccount): InternalAccountItem => ({
  id: row.id,
  name: row.name,
  plan: row.plan,
  status: row.status,
  createdAt: row.created_at,
  unitCount: row.unit_count,
  activeUserCount: row.active_user_count,
  lastEntryAt: row.last_entry_at,
  hasAlert: row.has_alert,
});

interface RawUsage extends Record<string, unknown> {
  plan: string;
  id: string;
  name: string;
  total: string;
  transcription: string;
  processed: number;
  queries: number;
  /** Cota própria de consultas; nulo usa a padrão (C11). */
  queries_quota: number | null;
}

type UsageSums = InternalUsage["totals"];

function usageSums(total: number, transcription: number, processed: number): UsageSums {
  return {
    llmCostUsdMicros: total - transcription,
    transcriptionCostUsdMicros: transcription,
    totalCostUsdMicros: total,
    processedMessages: processed,
    averageCostPerMessageUsdMicros: averageCostPerMessage(total, processed),
  };
}

export function createInternalReader(db: Database, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());

  return {
    /** Da conta mais nova para a mais antiga. */
    async listAccounts(p: {
      q?: string | undefined;
      /** Só as contas que vieram por este código de indicação (F10c). */
      referralCodeId?: string | undefined;
      cursor?: string | undefined;
      limit: number;
    }): Promise<InternalAccountList> {
      const conditions = [sql`true`];
      if (p.q !== undefined) conditions.push(searchCondition(p.q));
      if (p.referralCodeId !== undefined) {
        conditions.push(sql`t.referral_code_id = ${p.referralCodeId}::uuid`);
      }
      if (p.cursor !== undefined) {
        const { v, id } = decodeCursor(p.cursor);
        conditions.push(sql`(t.created_at, t.id) < (${v}::timestamptz, ${id}::uuid)`);
      }
      const { rows } = await db.execute<RawAccount>(
        accountsQuery(
          currentBusinessMonth(now()),
          sql.join(conditions, sql` and `),
          sql`order by t.created_at desc, t.id desc limit ${p.limit + 1}`,
        ),
      );
      const page = rows.slice(0, p.limit);
      const last = page.at(-1);
      return {
        items: page.map(toAccountItem),
        nextCursor:
          rows.length > p.limit && last ? encodeCursor({ v: last.created_at, id: last.id }) : null,
      };
    },

    async getAccount(tenantId: string): Promise<InternalAccountDetail | null> {
      if (!isUuid(tenantId)) return null;
      const { rows } = await db.execute<RawAccount>(
        accountsQuery(currentBusinessMonth(now()), sql`t.id = ${tenantId}::uuid`, sql``),
      );
      const account = rows[0];
      if (!account) return null;
      const units = await db.execute<InternalAccountDetail["units"][number]>(sql`
        select id, name, status from units where tenant_id = ${tenantId}::uuid order by name, id
      `);
      const members = await db.execute<InternalAccountDetail["members"][number]>(sql`
        select m.user_id as "userId", u.name, u.email, m.role, m.status
        from memberships m join users u on u.id = m.user_id
        where m.tenant_id = ${tenantId}::uuid
        order by (m.role = 'owner') desc, u.name, m.user_id
      `);
      const overrides = await db.execute<{
        monthly_limit: string | null;
        per_message_ref: string | null;
        queries: number | null;
      }>(sql`
        select ai_cost_limit_usd_micros::text as monthly_limit,
          cost_per_message_ref_usd_micros::text as per_message_ref,
          whatsapp_queries_per_month as queries
        from tenant_limit_overrides where tenant_id = ${tenantId}::uuid
      `);
      const own = overrides.rows[0];
      const stored = own
        ? {
            monthlyLimitUsdMicros: own.monthly_limit === null ? null : toSafeInt(own.monthly_limit),
            perMessageRefUsdMicros:
              own.per_message_ref === null ? null : toSafeInt(own.per_message_ref),
            queriesPerMonth: own.queries,
          }
        : { ...NO_OVERRIDES };
      return {
        ...toAccountItem(account),
        cnpj: account.cnpj,
        trialStartedAt: account.trial_started_at,
        trialEndsAt: account.trial_ends_at,
        units: units.rows,
        members: members.rows,
        limits: { overrides: stored, effective: effectiveLimits(stored, quotaPlan(account.plan)) },
      };
    },

    /** Todas as empresas, da mais cara para a mais barata. `month` em `AAAA-MM`. */
    async usageByMonth(month: string): Promise<InternalUsage> {
      const range = businessMonthRange(month);
      const from = sql`${range.from.toISOString()}::timestamptz`;
      const to = sql`${range.to.toISOString()}::timestamptz`;
      const { rows } = await db.execute<RawUsage>(sql`
        select t.id, t.name, t.plan,
          coalesce(c.total, 0)::text as total,
          coalesce(c.transcription, 0)::text as transcription,
          coalesce(p.n, 0)::int as processed,
          coalesce(q.n, 0)::int as queries,
          o.whatsapp_queries_per_month as queries_quota
        from tenants t
        left join tenant_limit_overrides o on o.tenant_id = t.id
        left join (
          select tenant_id, sum(cost_usd_micros) as total,
            sum(cost_usd_micros) filter (where provider = ${TRANSCRIPTION_PROVIDER})
              as transcription
          from ai_usage where created_at >= ${from} and created_at < ${to}
          group by tenant_id
        ) c on c.tenant_id = t.id
        left join (
          select tenant_id, count(*) as n from inbound_messages
          where status = 'processed' and received_at >= ${from} and received_at < ${to}
          group by tenant_id
        ) p on p.tenant_id = t.id
        left join (
          select tenant_id, count(*) as n from whatsapp_queries
          where created_at >= ${from} and created_at < ${to}
          group by tenant_id
        ) q on q.tenant_id = t.id
        order by coalesce(c.total, 0) desc, t.name, t.id
      `);
      let total = 0n;
      let transcription = 0n;
      let processed = 0;
      const items = rows.map((row) => {
        total += BigInt(row.total);
        transcription += BigInt(row.transcription);
        processed += row.processed;
        const quota = effectiveLimits(
          { queriesPerMonth: row.queries_quota },
          quotaPlan(row.plan),
        ).queriesPerMonth;
        return {
          tenant: { id: row.id, name: row.name },
          ...usageSums(toSafeInt(row.total), toSafeInt(row.transcription), row.processed),
          queriesUsed: row.queries,
          queriesQuota: quota,
          queriesRatioPermille: ratioPermille(row.queries, quota),
        };
      });
      return {
        month,
        items,
        totals: usageSums(toSafeInt(String(total)), toSafeInt(String(transcription)), processed),
      };
    },

    /** Só metadado: nunca texto, telefone nem a mensagem do erro (RF38.R2). */
    async health(at: Date): Promise<InternalHealth> {
      const until = sql`${at.toISOString()}::timestamptz`;
      const summary = await db.execute<{ queued: number; average_ms: string | null }>(sql`
        select
          count(*) filter (where status in ('received', 'processing'))::int as queued,
          round(avg(greatest(extract(epoch from (updated_at - received_at)) * 1000, 0)) filter (
            where status = 'processed'
              and updated_at > ${until} - interval '24 hours' and updated_at <= ${until}
          ))::text as average_ms
        from inbound_messages
        where status in ('received', 'processing', 'processed')
      `);
      const failures = await db.execute<{
        id: string;
        received_at: string;
        type: InternalHealth["failures"][number]["type"];
        tenant_id: string | null;
        tenant_name: string | null;
        error: string | null;
      }>(sql`
        select i.id, ${utcText("i.received_at")} as received_at, i.type, i.tenant_id,
          t.name as tenant_name, i.error
        from inbound_messages i
        left join tenants t on t.id = i.tenant_id
        where i.status = 'failed'
        order by i.received_at desc, i.id desc
        limit ${INTERNAL_HEALTH_FAILURES_MAX}
      `);
      const sendFailures = await db.execute<{
        occurred_at: string;
        tenant_id: string | null;
        tenant_name: string | null;
        error_code: number | null;
        error_title: string | null;
      }>(sql`
        select ${utcText("coalesce(e.occurred_at, e.received_at)")} as occurred_at, e.tenant_id,
          t.name as tenant_name, e.error_code, e.error_title
        from whatsapp_status_events e
        left join tenants t on t.id = e.tenant_id
        where e.status = ${SEND_FAILED}
        order by coalesce(e.occurred_at, e.received_at) desc
        limit ${INTERNAL_HEALTH_FAILURES_MAX}
      `);
      const ref = (id: string | null, name: string | null) =>
        id === null || name === null ? null : { id, name };
      const { queued, average_ms: averageMs } = summary.rows[0] ?? { queued: 0, average_ms: null };
      return {
        queuedCount: queued,
        averageProcessingMs: averageMs === null ? null : Number(averageMs),
        failures: failures.rows.map((row) => ({
          id: row.id,
          receivedAt: row.received_at,
          type: row.type,
          tenant: ref(row.tenant_id, row.tenant_name),
          // Texto livre nunca sai: poderia levar conteúdo da mensagem.
          errorCode: internalHealthFailureSchema.shape.errorCode.safeParse(row.error).success
            ? row.error
            : "UnknownError",
        })),
        sendFailures: sendFailures.rows.map((row) => ({
          occurredAt: row.occurred_at,
          tenant: ref(row.tenant_id, row.tenant_name),
          errorCode: row.error_code,
          errorTitle: row.error_title?.slice(0, SEND_ERROR_TITLE_MAX) ?? null,
        })),
      };
    },

    /** `month` em `AAAA-MM`. */
    async listAlerts(month: string): Promise<InternalAlertList> {
      businessMonthRange(month);
      const { rows } = await db.execute<{
        id: string;
        tenant_id: string;
        tenant_name: string;
        kind: InternalAlertList["items"][number]["kind"];
        value: string;
        threshold: string;
        created_at: string;
      }>(sql`
        select a.id, a.tenant_id, t.name as tenant_name, a.kind,
          a.value_usd_micros::text as value, a.threshold_usd_micros::text as threshold,
          ${utcText("a.created_at")} as created_at
        from internal_alerts a
        join tenants t on t.id = a.tenant_id
        where a.month = ${`${month}-01`}::date
        order by a.created_at desc, a.id desc
      `);
      return {
        month,
        items: rows.map((row) => ({
          id: row.id,
          tenant: { id: row.tenant_id, name: row.tenant_name },
          kind: row.kind,
          valueUsdMicros: toSafeInt(row.value),
          thresholdUsdMicros: toSafeInt(row.threshold),
          createdAt: row.created_at,
        })),
      };
    },
  };
}
