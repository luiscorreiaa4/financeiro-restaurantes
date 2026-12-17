import {
  businessDateSchema,
  ENTRY_CURSOR_MAX,
  ENTRY_PAGE_DEFAULT,
  ENTRY_PAGE_MAX,
  type SupportEntries,
  type SupportEntryItem,
} from "@app/core/contracts";
import { type SQL, sql } from "drizzle-orm";
import { supportAccessViews } from "../schema";
import type { Database, Transaction } from "./client";
import { InvalidCursorError, sensitiveExpression, toCents } from "./entry-reader";
import { createInternalAuditStore } from "./internal-audit-store";
import { isUuid, uuidv7 } from "./uuid";

// Leitura de lançamentos pela equipe (RF38.R3, desenho F10 C14, C15) com o papel `app_internal`.
// O banco já barra (política de `entries`, `categories` e `payment_methods`), mas o código nunca
// depende só dele: confere a autorização, repete o recorte (lixeira, categoria sensível, pai
// sensível) e grava a visualização e a trilha ANTES de ler. Nada aqui entra em log: o motivo e a
// descrição são dado do cliente (RNF11).

/** Ação da trilha interna; o motivo, a descrição e os valores nunca entram nela. */
export const SUPPORT_ENTRIES_VIEW_ACTION = "support.entries.view";

/** SQLSTATE `insufficient_privilege`: a política de linha recusou o INSERT. */
const INSUFFICIENT_PRIVILEGE = "42501";
const CURSOR_SCOPE = "support-entries";

export interface SupportEntriesParams {
  /** `AAAA-MM`, mês de negócio. */
  readonly month: string;
  readonly cursor?: string | undefined;
  readonly limit: number;
  /** Já aparado (1..200). Vai para a trilha do dono, nunca para a trilha interna nem para o log. */
  readonly reason: string;
  readonly staffUserId: string;
}

export type SupportEntriesResult =
  | { readonly kind: "ok"; readonly entries: SupportEntries }
  | { readonly kind: "not_found" }
  /** Sem autorização vigente do dono (nunca houve, venceu ou foi revogada). */
  | { readonly kind: "access_required" };

/** Interrompe a transação (desfaz a visualização e a trilha) quando a autorização cai no meio. */
class AccessRevokedError extends Error {
  constructor() {
    super("supportEntriesReader: autorização do dono não vale mais");
    this.name = "AccessRevokedError";
  }
}

interface Cursor {
  /** `occurred_on` do último item da página. */
  readonly d: string;
  readonly id: string;
}

const encodeCursor = (tenantId: string, month: string, { d, id }: Cursor): string =>
  Buffer.from(JSON.stringify({ s: CURSOR_SCOPE, t: tenantId, m: month, d, id }), "utf8").toString(
    "base64url",
  );

/** Confere tudo antes do SQL; o cursor é preso à empresa e ao mês do pedido. */
function decodeCursor(text: string, tenantId: string, month: string): Cursor {
  if (text.length > ENTRY_CURSOR_MAX) throw new InvalidCursorError();
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof payload !== "object" || payload === null) throw new InvalidCursorError();
  const { s, t, m, d, id } = payload as Record<string, unknown>;
  if (s !== CURSOR_SCOPE || typeof t !== "string" || typeof m !== "string") {
    throw new InvalidCursorError();
  }
  if (typeof d !== "string" || typeof id !== "string") throw new InvalidCursorError();
  if (t.toLowerCase() !== tenantId.toLowerCase() || m !== month) throw new InvalidCursorError();
  if (!isUuid(id) || !businessDateSchema.safeParse(d).success || d.slice(0, 7) !== month) {
    throw new InvalidCursorError();
  }
  return { d, id };
}

/** SQLSTATE do erro do driver, que o Drizzle embrulha em `cause`. */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = cause;
  }
  return undefined;
}

const IS_SENSITIVE = sql.raw(sensitiveExpression("e", "c"));

/** Recorte de leitura: empresa, mês, fora da lixeira e fora da categoria sensível (e do pai). */
const scope = (tenantId: string, firstDay: string): SQL => sql`
  e.tenant_id = ${tenantId}::uuid
  and e.occurred_on >= ${firstDay}::date
  and e.occurred_on < (${firstDay}::date + interval '1 month')
  and e.deleted_at is null
  and not ${IS_SENSITIVE}
  and not (c.parent_id is not null and p.is_sensitive is not false)
`;

const FROM = sql`
  from entries e
  join units u on u.id = e.unit_id and u.tenant_id = e.tenant_id
  left join categories c on c.id = e.category_id
    and (c.tenant_id is null or c.tenant_id = e.tenant_id)
  left join categories p on p.id = c.parent_id
    and (p.tenant_id is null or p.tenant_id = c.tenant_id)
  left join payment_methods pm on pm.id = e.payment_method_id and pm.tenant_id = e.tenant_id
`;

interface RawItem extends Record<string, unknown> {
  id: string;
  occurred_on: string;
  type: SupportEntryItem["type"];
  description: string;
  category_name: string | null;
  unit_name: string;
  payment_method_name: string | null;
  amount_cents: string;
}

const toItem = (row: RawItem): SupportEntryItem => ({
  id: row.id,
  occurredOn: row.occurred_on,
  type: row.type,
  description: row.description,
  categoryName: row.category_name,
  unitName: row.unit_name,
  paymentMethodName: row.payment_method_name,
  amountCents: toCents(row.amount_cents),
});

async function activeGrantId(tx: Transaction, tenantId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select id from support_access_grants
    where tenant_id = ${tenantId}::uuid and revoked_at is null and expires_at > now()
    order by expires_at desc, id desc
    limit 1
  `);
  return rows[0]?.id ?? null;
}

/**
 * Leitura autorizada de lançamentos (RF38.R3, C14). Tudo numa transação do `app_internal`:
 * 1) confere a autorização vigente (sem ela, nada é gravado); 2) grava a visualização (o INSERT
 * é barrado pelo banco se a autorização caiu entre a conferência e ele: vira "sem autorização",
 * nunca erro); 3) grava a trilha interna; 4) lê a lista e os totais; 5) confere de novo que a
 * autorização segue valendo, porque uma revogação no meio deixaria a leitura vazia com a
 * visualização gravada. Qualquer falha desfaz tudo: não há visualização sem leitura nem leitura
 * sem visualização. Cada chamada (página) grava a sua visualização.
 */
export function createSupportEntriesReader(
  db: Database,
  options: { log?: { warn(fields: Record<string, unknown>, message: string): void } } = {},
) {
  return {
    /**
     * @throws InvalidCursorError quando o cursor não é deste leitor, desta empresa e deste mês.
     */
    async list(tenantId: string, params: SupportEntriesParams): Promise<SupportEntriesResult> {
      if (!isUuid(tenantId)) return { kind: "not_found" };
      const { month, reason, staffUserId } = params;
      // Teto do projeto também aqui: quem chamar sem passar pelo contrato não lê além dele.
      const limit = Number.isFinite(params.limit)
        ? Math.min(Math.max(1, Math.floor(params.limit)), ENTRY_PAGE_MAX)
        : ENTRY_PAGE_DEFAULT;
      const cursor =
        params.cursor === undefined ? null : decodeCursor(params.cursor, tenantId, month);
      const firstDay = `${month}-01`;

      try {
        return await db.transaction(async (tx): Promise<SupportEntriesResult> => {
          const tenant = await tx.execute(sql`select id from tenants where id = ${tenantId}::uuid`);
          if (tenant.rows.length === 0) return { kind: "not_found" };

          const grantId = await activeGrantId(tx, tenantId);
          if (grantId === null) return { kind: "access_required" };

          const staff = await tx.execute<{ name: string }>(
            sql`select name from users where id = ${staffUserId}::uuid`,
          );
          const staffName = staff.rows[0]?.name;
          if (staffName === undefined) throw new Error("supportEntriesReader: pessoa sem cadastro");

          const viewId = uuidv7();
          try {
            // Sem RETURNING nem ON CONFLICT: o papel não tem SELECT nesta tabela.
            await tx.insert(supportAccessViews).values({
              id: viewId,
              tenantId,
              grantId,
              staffUserId,
              staffName,
              reason,
              month: firstDay,
            });
          } catch (error) {
            if (sqlState(error) === INSUFFICIENT_PRIVILEGE) {
              // Sem dado: só o código, para um GRANT ausente não passar por revogação (RNF11).
              options.log?.warn(
                { errorCode: INSUFFICIENT_PRIVILEGE },
                "visualização do suporte recusada pelo banco",
              );
              throw new AccessRevokedError();
            }
            throw error;
          }
          await createInternalAuditStore(tx).record({
            actorUserId: staffUserId,
            action: SUPPORT_ENTRIES_VIEW_ACTION,
            tenantId,
            target: viewId,
            metadata: { month },
          });

          const { rows } = await tx.execute<RawItem>(sql`
            select e.id, to_char(e.occurred_on, 'YYYY-MM-DD') as occurred_on, e.type, e.description,
              c.name as category_name, u.name as unit_name, pm.name as payment_method_name,
              e.amount_cents::text as amount_cents
            ${FROM}
            where ${scope(tenantId, firstDay)}
              ${cursor ? sql`and (e.occurred_on, e.id) < (${cursor.d}::date, ${cursor.id}::uuid)` : sql``}
            order by e.occurred_on desc, e.id desc
            limit ${limit + 1}
          `);
          const totals = await tx.execute<{ revenue_cents: string; expense_cents: string }>(sql`
            select coalesce(sum(e.amount_cents) filter (where e.type = 'revenue'), 0)::text as revenue_cents,
                   coalesce(sum(e.amount_cents) filter (where e.type = 'expense'), 0)::text as expense_cents
            ${FROM}
            where ${scope(tenantId, firstDay)}
          `);

          if ((await activeGrantId(tx, tenantId)) === null) throw new AccessRevokedError();

          const page = rows.slice(0, limit);
          const last = page.at(-1);
          return {
            kind: "ok",
            entries: {
              items: page.map(toItem),
              totals: {
                revenueCents: toCents(totals.rows[0]?.revenue_cents ?? "0"),
                expenseCents: toCents(totals.rows[0]?.expense_cents ?? "0"),
              },
              nextCursor:
                rows.length > limit && last
                  ? encodeCursor(tenantId, month, { d: last.occurred_on, id: last.id })
                  : null,
            },
          };
        });
      } catch (error) {
        if (error instanceof AccessRevokedError) return { kind: "access_required" };
        throw error;
      }
    },
  };
}
