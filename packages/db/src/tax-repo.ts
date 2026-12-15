import {
  type DomainError,
  fail,
  ok,
  type ReportScope,
  type Result,
  TAX_REGIMES,
  type TaxRegime,
  type TaxRegimeChoice,
  type TaxRule,
  type TaxSettingsPeriod,
  validateTaxSettings,
} from "@app/core";
import type { Period } from "@app/core/contracts";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { auditLog, taxRules, taxSettings } from "../schema";
import { type Database, type Transaction, withTenant } from "./client";
import { toCents } from "./entry-reader";
import { restrictedExpression, unitFilter } from "./report-reader";
import { uuidv7 } from "./uuid";

/**
 * Categoria do sistema (global, sem `tenant_id`) onde o dono lança o imposto que já pagou
 * (RF39.R6). Ela e as subcategorias dela formam o balde "imposto lançado".
 */
export const LAUNCHED_TAX_CATEGORY_NAME = "Impostos sobre faturamento";

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface TaxSettingsInput {
  /** Data de início do regime (RF39.R2). */
  readonly validFrom: string;
  readonly enabled: boolean;
  readonly regime: TaxRegimeChoice;
  readonly params: Readonly<Record<string, number>>;
  /** O histórico da empresa cobre os 12 meses anteriores; dispensa o RBT12 informado (RF39.R3). */
  readonly historyComplete: boolean;
}

/** Uma linha de `tax_settings`, inclusive desligada e com regime "não sei". */
export interface TaxSettingsRow {
  readonly validFrom: string;
  readonly enabled: boolean;
  readonly regime: TaxRegimeChoice;
  readonly params: Readonly<Record<string, number>>;
}

/**
 * `enabled` é o da configuração mais recente; `periods` só traz regimes calculáveis;
 * `undecidedFrom` são os inícios das linhas em "não sei": a partir de cada um não há regime até a
 * próxima linha calculável (o mês não herda o regime anterior).
 */
export interface TaxSettingsView {
  readonly enabled: boolean;
  readonly periods: readonly TaxSettingsPeriod[];
  readonly undecidedFrom: readonly string[];
}

export interface TaxRepo {
  loadSettings(tenantId: string): Promise<TaxSettingsView>;
  /**
   * Igual a `loadSettings`, na transação de quem chama (sem abrir outro `withTenant`). As rotas de
   * relatório seguram uma conexão do pool; uma segunda por requisição trava o pool sob carga.
   */
  loadSettingsIn(tx: Transaction, tenantId: string): Promise<TaxSettingsView>;
  /** Todas as linhas de configuração da empresa, da mais antiga à mais nova (F12). */
  loadSettingsHistory(tenantId: string): Promise<readonly TaxSettingsRow[]>;
  /**
   * Receita bruta da EMPRESA INTEIRA (todas as unidades, de propósito: o RBT12 é da empresa) nos 12
   * meses civis anteriores a `month` (AAAA-MM), sem lixeira. `historyComplete` vale quando a
   * receita mais antiga não apagada é anterior ao 1º dia de M−12. Roda no `withTenant` de quem
   * chama; o valor serve ao cálculo e nunca é enviado ao ator (RF39.R3).
   */
  companyRevenueHistory(
    tx: Transaction,
    tenantId: string,
    month: string,
  ): Promise<{ historyCents: number; historyComplete: boolean }>;
  /**
   * Despesas de dedução da categoria `LAUNCHED_TAX_CATEGORY_NAME` e das subcategorias dela, por mês
   * civil do período (meses sem valor voltam com 0), no recorte de unidades. Não inclui outras
   * deduções. Sem VER_FOLHA, categoria sensível ou do grupo pessoal nunca entra (falha fechado).
   */
  launchedTaxByMonth(
    tx: Transaction,
    scope: ReportScope,
    period: Period,
  ): Promise<readonly { month: string; amountCents: number }[]>;
  /** Regras de cálculo do sistema, versionadas por vigência. */
  loadRules(tenantId: string): Promise<readonly TaxRule[]>;
  /** Igual a `loadRules`, na transação de quem chama. */
  loadRulesIn(tx: Transaction): Promise<readonly TaxRule[]>;
  /** Grava a configuração e registra quem, quando, antes e depois na auditoria (RF39.R8). */
  saveSettings(
    tenantId: string,
    actorId: string,
    input: TaxSettingsInput,
  ): Promise<Result<true, DomainError>>;
}

const isTaxRegime = (value: string): value is TaxRegime =>
  (TAX_REGIMES as readonly string[]).includes(value);

async function readSettings(tx: Transaction, tenantId: string): Promise<TaxSettingsView> {
  const rows = await tx
    .select()
    .from(taxSettings)
    .where(eq(taxSettings.tenantId, tenantId))
    .orderBy(asc(taxSettings.validFrom));
  const latest = rows.at(-1);
  return {
    enabled: latest?.enabled ?? false,
    periods: rows
      .filter((row) => isTaxRegime(row.regime))
      .map((row) => ({
        validFrom: row.validFrom,
        regime: row.regime as TaxRegime,
        params: row.params as Record<string, number>,
      })),
    undecidedFrom: rows.filter((row) => !isTaxRegime(row.regime)).map((row) => row.validFrom),
  };
}

async function readRules(tx: Transaction): Promise<readonly TaxRule[]> {
  const rows = await tx.select().from(taxRules).orderBy(desc(taxRules.validFrom));
  return rows.map((row) => ({
    regime: row.regime as TaxRegime,
    validFrom: row.validFrom,
    validTo: row.validTo,
    components: row.components as TaxRule["components"],
  }));
}

/** Adaptador do imposto estimado: papel `app`, dentro de `withTenant` (regra 2). */
export function createTaxRepo(db: Database): TaxRepo {
  return {
    loadSettings: (tenantId) => withTenant(db, tenantId, (tx) => readSettings(tx, tenantId)),
    loadSettingsIn: (tx, tenantId) => readSettings(tx, tenantId),

    async loadSettingsHistory(tenantId) {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(taxSettings)
          .where(eq(taxSettings.tenantId, tenantId))
          .orderBy(asc(taxSettings.validFrom)),
      );
      return rows.map((row) => ({
        validFrom: row.validFrom,
        enabled: row.enabled,
        regime: row.regime as TaxRegimeChoice,
        params: row.params as Record<string, number>,
      }));
    },

    async companyRevenueHistory(tx, tenantId, month) {
      if (!MONTH_PATTERN.test(month)) throw new Error("companyRevenueHistory: mês inválido");
      const start = `${month}-01`;
      const result = await tx.execute<{ history: string; complete: boolean }>(
        sql`
        select
          coalesce(sum(e.amount_cents) filter (
            where e.occurred_on >= (${start}::date - interval '12 months')
              and e.occurred_on < ${start}::date), 0)::bigint::text as history,
          coalesce(min(e.occurred_on) < (${start}::date - interval '12 months'), false) as complete
        from entries e
        where e.tenant_id = ${tenantId}::uuid
          and e.type = 'revenue'
          and e.deleted_at is null
      `,
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("taxRepo: consulta sem linha");
      return { historyCents: toCents(row.history), historyComplete: row.complete };
    },

    async launchedTaxByMonth(tx, scope, period) {
      const restricted = sql.raw(restrictedExpression(scope));
      const result = await tx.execute<{ month: string; amount: string }>(sql`
        select to_char(m.month, 'YYYY-MM') as month,
          coalesce(sum(t.amount_cents), 0)::bigint::text as amount
        from generate_series(
          date_trunc('month', ${period.from}::date)::date::timestamp,
          date_trunc('month', ${period.to}::date)::date::timestamp,
          interval '1 month'
        ) as m(month)
        left join (
          select e.occurred_on, e.amount_cents
          from entries e
          join categories c on c.id = e.category_id
          left join categories p on p.id = c.parent_id
          where e.type = 'expense'
            and e.deleted_at is null
            and c.kind = 'deduction'
            and e.occurred_on between ${period.from}::date and ${period.to}::date
            and ${unitFilter(scope)}
            and not ${restricted}
            and (
              (c.tenant_id is null and c.parent_id is null and c.name = ${LAUNCHED_TAX_CATEGORY_NAME})
              or (p.tenant_id is null and p.parent_id is null and p.name = ${LAUNCHED_TAX_CATEGORY_NAME})
            )
        ) t
          on t.occurred_on >= m.month::date
         and t.occurred_on < (m.month + interval '1 month')::date
        group by m.month
        order by m.month
      `);
      return result.rows.map((row) => ({ month: row.month, amountCents: toCents(row.amount) }));
    },

    loadRules: (tenantId) => withTenant(db, tenantId, (tx) => readRules(tx)),
    loadRulesIn: (tx) => readRules(tx),

    async saveSettings(tenantId, actorId, input) {
      const valid = validateTaxSettings({
        enabled: input.enabled,
        regime: input.regime,
        params: input.params,
        historyComplete: input.historyComplete,
      });
      if (!valid.ok) return valid;
      const month = input.validFrom.slice(0, 7);
      return withTenant(db, tenantId, async (tx): Promise<Result<true, DomainError>> => {
        const rows = await tx
          .select()
          .from(taxSettings)
          .where(eq(taxSettings.tenantId, tenantId))
          .orderBy(asc(taxSettings.validFrom));
        // Ligar ou desligar vale pela linha mais recente: um mês anterior ao dela não teria efeito
        // e responderia 200 em vão, então é recusado. Corrigir regime ou parâmetros de um período
        // antigo, sem mudar o liga/desliga, passa (RF39: o dono altera a qualquer momento). O
        // re-chaveamento abaixo não muda o mês nem o `enabled` de ninguém, então a checagem vale
        // antes de qualquer escrita.
        const latest = rows.at(-1);
        if (
          latest !== undefined &&
          month < latest.validFrom.slice(0, 7) &&
          input.enabled !== latest.enabled
        ) {
          return fail("TaxSettingsInvalid", { reason: "valid_from_invalid" });
        }
        // Linha legada do autocadastro (data completa do cadastro, não o dia 1) no mesmo mês: vira
        // a vigência pedida, em vez de ficar ao lado e mandar por ser a mais recente.
        const hasExact = rows.some((row) => row.validFrom === input.validFrom);
        const legacy = hasExact
          ? undefined
          : rows.find((row) => row.validFrom.slice(0, 7) === month);
        if (legacy !== undefined) {
          await tx
            .update(taxSettings)
            .set({ validFrom: input.validFrom })
            .where(and(eq(taxSettings.tenantId, tenantId), eq(taxSettings.id, legacy.id)));
        }
        const before = legacy ?? rows.find((row) => row.validFrom === input.validFrom);
        const after = { enabled: input.enabled, regime: input.regime, params: input.params };
        // Upsert atômico: dois PUTs simultâneos da mesma vigência não viram 500.
        await tx
          .insert(taxSettings)
          .values({
            id: uuidv7(),
            tenantId,
            validFrom: input.validFrom,
            ...after,
            createdBy: actorId,
          })
          .onConflictDoUpdate({
            target: [taxSettings.tenantId, taxSettings.validFrom],
            set: { ...after, createdBy: actorId },
          });
        await tx.insert(auditLog).values({
          id: uuidv7(),
          tenantId,
          actorId,
          action: "tax_settings_changed",
          target: input.validFrom,
          metadata: {
            validFrom: input.validFrom,
            ...(legacy === undefined ? {} : { previousValidFrom: legacy.validFrom }),
            before: before
              ? { enabled: before.enabled, regime: before.regime, params: before.params }
              : null,
            after,
          },
        });
        return ok(true);
      });
    },
  };
}
