import {
  DRE_OPERATING_GROUPS,
  type DreBucket,
  type DreDetail,
  type DreSums,
  dreGroupLabel,
  type PeriodSums,
  RECURRING_LOOKBACK_MONTHS,
  type ReportScope,
} from "@app/core";
import {
  type BreakdownDimension,
  DRE_RESTRICTED_DEDUCTION_LABEL,
  DRE_RESTRICTED_PAYROLL_LABEL,
  type Period,
} from "@app/core/contracts";
import { sql } from "drizzle-orm";
import type { Transaction } from "./client";
import { arrayLiteral, sensitiveExpression, toCents } from "./entry-reader";

interface RawSums extends Record<string, unknown> {
  gross: string;
  with_orders: string;
  orders: string;
  fees: string;
  deduction: string;
  operating: string;
  cmv: string;
  payroll: string;
  fixed: string;
  investments: string;
  entry_count: string;
}

/**
 * Despesa operacional: tudo o que não é dedução nem investimento, inclusive sem categoria ou
 * com categoria que a junção não trouxe (`c.kind` nulo). Texto fixo do código.
 */
const OPERATING = `e.type = 'expense' and (c.kind is null or c.kind not in ('deduction', 'investment'))`;

export interface PeriodSumsOptions {
  /** Tira de todas as somas os lançamentos de categoria sensível (DD-41 não vale no WhatsApp). */
  excludeSensitive?: boolean;
}

export interface MonthlyRow {
  month: string;
  grossRevenueCents: number;
  expenseCents: number;
}

export interface BreakdownRow {
  key: string | null;
  name: string | null;
  amountCents: number;
}

/** Despesa que entra no total mensal: dedução ou operacional (investimento fora). */
const EXPENSE_COUNTED = `e.type = 'expense' and (c.kind is null or c.kind <> 'investment')`;

/** Filtro de unidades do recorte (`e.unit_id`); lista vazia não casa nada. */
export function unitFilter(scope: ReportScope) {
  return scope.unitIds === "all"
    ? sql`true`
    : sql`e.unit_id = any(${arrayLiteral(scope.unitIds)}::uuid[])`;
}

/** Grupos da DRE com linha própria; qualquer outro (inclusive `impostos`) cai em "other". */
const DRE_KNOWN_GROUPS: ReadonlySet<string> = new Set(DRE_OPERATING_GROUPS);

/**
 * Despesa restrita para o ator: sem VER_FOLHA, categoria sensível (falha fechado) ou do grupo
 * "pessoal". Nunca nula. Texto fixo do código.
 */
export function restrictedExpression(scope: ReportScope): string {
  return scope.canSeePayroll
    ? "false"
    : `(${sensitiveExpression("e", "c")} or c.dre_group is not distinct from 'pessoal')`;
}

/** Soma `expr` nas linhas que casam, sempre inteiro (nunca nulo). */
function total(expr: string, filter: string): string {
  return `coalesce(sum(${expr}) filter (where ${filter}), 0)::bigint::text`;
}

/**
 * Consultas de leitura do dashboard (F4, RF27). Rodam na transação de `withTenant`; quem chama
 * já resolveu o recorte com `reportScopeFor`. Os totais incluem a folha para todos (DD-41): o
 * sensível só afeta o detalhe por categoria, que não passa por aqui.
 */
export const reportReader = {
  /** Somas do período (competência, `occurred_on`) no recorte de unidades, calculadas pelo banco. */
  async periodSums(
    tx: Transaction,
    scope: ReportScope,
    period: Period,
    options: PeriodSumsOptions = {},
  ): Promise<PeriodSums> {
    // Consulta pelo WhatsApp: nenhuma soma leva a folha (falha fechado: categoria ausente conta).
    const sensitive =
      options.excludeSensitive === true
        ? sql`and not ${sql.raw(sensitiveExpression("e", "c"))}`
        : sql``;
    const unit =
      scope.unitIds === "all"
        ? sql`true`
        : sql`e.unit_id = any(${arrayLiteral(scope.unitIds)}::uuid[])`;
    const result = await tx.execute<RawSums>(sql`
      select
        ${sql.raw(total("e.amount_cents", "e.type = 'revenue'"))} as gross,
        ${sql.raw(total("e.amount_cents", "e.type = 'revenue' and e.orders is not null"))} as with_orders,
        ${sql.raw(total("e.orders", "e.type = 'revenue' and e.orders is not null"))} as orders,
        ${sql.raw(total("e.fee_cents", "e.type = 'revenue'"))} as fees,
        ${sql.raw(total("e.amount_cents", "e.type = 'expense' and c.kind = 'deduction'"))} as deduction,
        ${sql.raw(total("e.amount_cents", OPERATING))} as operating,
        ${sql.raw(total("e.amount_cents", `${OPERATING} and c.dre_group = 'cmv'`))} as cmv,
        ${sql.raw(total("e.amount_cents", `${OPERATING} and c.dre_group = 'pessoal'`))} as payroll,
        ${sql.raw(
          total(
            "e.amount_cents",
            `${OPERATING} and c.nature = 'fixed' and c.dre_group is distinct from 'cmv'`,
          ),
        )} as fixed,
        ${sql.raw(total("e.amount_cents", "e.type = 'expense' and c.kind = 'investment'"))} as investments,
        count(*)::text as entry_count
      from entries e
      left join categories c on c.id = e.category_id
      where e.deleted_at is null
        and e.occurred_on between ${period.from}::date and ${period.to}::date
        and ${unit}
        ${sensitive}
    `);
    const row = result.rows[0];
    if (row === undefined) throw new Error("reportReader: consulta sem linha");
    return {
      grossRevenueCents: toCents(row.gross),
      revenueWithOrdersCents: toCents(row.with_orders),
      ordersCount: toCents(row.orders),
      feesCents: toCents(row.fees),
      deductionExpensesCents: toCents(row.deduction),
      operatingExpensesCents: toCents(row.operating),
      cmvCents: toCents(row.cmv),
      payrollCents: toCents(row.payroll),
      fixedCostsCents: toCents(row.fixed),
      investmentsCents: toCents(row.investments),
      entryCount: toCents(row.entry_count),
    };
  },

  /**
   * Série mensal (competência) no recorte: receita bruta e despesa total (taxas + deduções +
   * operacionais; investimento fora). Só meses com dados, em ordem. A folha entra no total (DD-41);
   * a consulta pelo WhatsApp passa `excludeSensitive` e tira a folha de tudo (falha fechado).
   */
  async monthlySums(
    tx: Transaction,
    scope: ReportScope,
    window: Period,
    options: PeriodSumsOptions = {},
  ): Promise<readonly MonthlyRow[]> {
    const sensitive =
      options.excludeSensitive === true
        ? sql`and not ${sql.raw(sensitiveExpression("e", "c"))}`
        : sql``;
    const result = await tx.execute<{ month: string; gross: string; expense: string }>(sql`
      select
        to_char(e.occurred_on, 'YYYY-MM') as month,
        ${sql.raw(total("e.amount_cents", "e.type = 'revenue'"))} as gross,
        (
          coalesce(sum(e.fee_cents) filter (where e.type = 'revenue'), 0)
          + coalesce(sum(e.amount_cents) filter (where ${sql.raw(EXPENSE_COUNTED)}), 0)
        )::bigint::text as expense
      from entries e
      left join categories c on c.id = e.category_id
      where e.deleted_at is null
        and e.occurred_on between ${window.from}::date and ${window.to}::date
        and ${unitFilter(scope)}
        ${sensitive}
      group by 1
      order by 1
    `);
    return result.rows.map((row) => ({
      month: row.month,
      grossRevenueCents: toCents(row.gross),
      expenseCents: toCents(row.expense),
    }));
  },

  /**
   * Quebra do período. Por categoria: só despesa e taxas, com o balde decidido por lançamento
   * (investimento fora; dedução; restrito para quem não vê sensíveis, falhando fechado; grupo da
   * DRE). Por canal e forma: só receitas. O nome nunca sai na quebra por categoria.
   */
  async breakdown(
    tx: Transaction,
    scope: ReportScope,
    period: Period,
    by: BreakdownDimension,
  ): Promise<readonly BreakdownRow[]> {
    const window = sql`e.deleted_at is null
      and e.occurred_on between ${period.from}::date and ${period.to}::date
      and ${unitFilter(scope)}`;
    if (by === "category") {
      // Sem VER_FOLHA, o grupo "pessoal" também é restrito, mesmo em categoria não marcada como
      // sensível. `is not distinct from` evita nulo: a expressão nunca é nula.
      const restricted = restrictedExpression(scope);
      const result = await tx.execute<{ key: string; amount: string }>(sql`
        select key, sum(amount)::bigint::text as amount from (
          select
            case
              when c.kind = 'deduction' then 'deducoes'
              when ${sql.raw(restricted)} then 'restricted'
              else coalesce(c.dre_group, 'uncategorized')
            end as key,
            e.amount_cents as amount
          from entries e
          left join categories c on c.id = e.category_id
          where e.type = 'expense'
            and (c.kind is null or c.kind <> 'investment')
            and ${window}
          union all
          select 'fees', e.fee_cents
          from entries e
          where e.type = 'revenue' and ${window}
        ) t
        group by key
        having sum(amount) <> 0
        order by amount desc, key
      `);
      return result.rows.map((row) => ({
        key: row.key,
        name: null,
        amountCents: toCents(row.amount),
      }));
    }
    const [column, table] =
      by === "sales_channel"
        ? (["sales_channel_id", "sales_channels"] as const)
        : (["payment_method_id", "payment_methods"] as const);
    const result = await tx.execute<{ key: string | null; name: string | null; amount: string }>(
      sql`
      select e.${sql.raw(column)}::text as key, d.name as name,
        sum(e.amount_cents)::bigint::text as amount
      from entries e
      left join ${sql.raw(table)} d on d.id = e.${sql.raw(column)}
      where e.type = 'revenue' and ${window}
      group by e.${sql.raw(column)}, d.name
      order by sum(e.amount_cents) desc, e.${sql.raw(column)}::text nulls last
    `,
    );
    return result.rows.map((row) => ({
      key: row.key,
      name: row.name,
      amountCents: toCents(row.amount),
    }));
  },

  /**
   * Somas da DRE por chave de linha (F12, RF28), com as mesmas definições de `periodSums`: a soma
   * das chaves bate com ele no mesmo período e recorte. Sem VER_FOLHA, despesa sensível ou do
   * grupo pessoal vai ao balde "restricted" (e a dedução sensível a "restricted_deduction"), sem
   * nenhum nome de categoria (a coluna `name` nem é lida nesses casos).
   */
  async dreSums(
    tx: Transaction,
    scope: ReportScope,
    period: Period,
    detail: DreDetail,
  ): Promise<DreSums> {
    const window = sql`e.deleted_at is null
      and e.occurred_on between ${period.from}::date and ${period.to}::date
      and ${unitFilter(scope)}`;
    const restricted = sql.raw(restrictedExpression(scope));

    const revenue = await tx.execute<{
      channel_id: string | null;
      name: string | null;
      amount: string;
      fees: string;
    }>(sql`
      select e.sales_channel_id::text as channel_id, sc.name as name,
        sum(e.amount_cents)::bigint::text as amount, sum(e.fee_cents)::bigint::text as fees
      from entries e
      left join sales_channels sc on sc.id = e.sales_channel_id
      where e.type = 'revenue' and ${window}
      group by e.sales_channel_id, sc.name
      order by sum(e.amount_cents) desc, e.sales_channel_id::text nulls last
    `);
    let feesCents = 0;
    const revenueByChannel: DreBucket[] = revenue.rows.map((row) => {
      feesCents += toCents(row.fees);
      return {
        key: row.channel_id ?? "none",
        label: row.name ?? "Sem canal",
        amountCents: toCents(row.amount),
      };
    });

    const expenses = await tx.execute<{
      section: "investment" | "deduction" | "operating";
      restricted: boolean;
      category_id: string | null;
      dre_group: string | null;
      name: string | null;
      amount: string;
    }>(sql`
      select
        case when c.kind = 'investment' then 'investment'
             when c.kind = 'deduction' then 'deduction'
             else 'operating' end as section,
        ${restricted} as restricted,
        c.id::text as category_id,
        c.dre_group as dre_group,
        case when ${restricted} then null else c.name end as name,
        sum(e.amount_cents)::bigint::text as amount
      from entries e
      left join categories c on c.id = e.category_id
      where e.type = 'expense' and ${window}
      group by 1, 2, 3, 4, 5
      order by 1, 2, 5 nulls last, 3 nulls last
    `);

    const deductions = new Map<string, DreBucket>();
    const operating = new Map<
      string,
      { key: string; label: string; amountCents: number; children: Map<string, DreBucket> }
    >();
    let investmentsCents = 0;
    for (const row of expenses.rows) {
      const amountCents = toCents(row.amount);
      if (row.section === "investment") {
        investmentsCents += amountCents;
      } else if (row.section === "deduction") {
        const key = row.restricted ? "restricted_deduction" : (row.category_id ?? "uncategorized");
        const label = row.restricted
          ? DRE_RESTRICTED_DEDUCTION_LABEL
          : (row.name ?? "Sem categoria");
        const found = deductions.get(key);
        if (found) found.amountCents += amountCents;
        else deductions.set(key, { key, label, amountCents });
      } else {
        const key = row.restricted
          ? "restricted"
          : row.category_id === null
            ? "uncategorized"
            : DRE_KNOWN_GROUPS.has(row.dre_group ?? "")
              ? (row.dre_group as string)
              : "other";
        const label = row.restricted
          ? DRE_RESTRICTED_PAYROLL_LABEL
          : key === "uncategorized"
            ? "Sem categoria"
            : dreGroupLabel(key);
        const bucket = operating.get(key) ?? { key, label, amountCents: 0, children: new Map() };
        bucket.amountCents += amountCents;
        if (detail === "categories" && !row.restricted && row.category_id !== null) {
          const child = bucket.children.get(row.category_id);
          if (child) child.amountCents += amountCents;
          else {
            bucket.children.set(row.category_id, {
              key: row.category_id,
              label: row.name ?? "Sem categoria",
              amountCents,
            });
          }
        }
        operating.set(key, bucket);
      }
    }

    return {
      revenueByChannel,
      feesCents,
      deductions: [...deductions.values()],
      operating: [...operating.values()].map(({ children, ...bucket }) =>
        detail === "categories" && children.size > 0
          ? { ...bucket, children: [...children.values()] }
          : bucket,
      ),
      investmentsCents,
    };
  },

  /**
   * Receita bruta por mês civil do período, no recorte de unidades, com a mesma definição de
   * `periodSums` (todo lançamento `revenue`, sem lixeira). Meses sem receita voltam com 0 (F12,
   * RF39). Em ordem; `period` cobre os meses civis de `from` até `to`.
   */
  async revenueByMonth(
    tx: Transaction,
    scope: ReportScope,
    period: Period,
  ): Promise<readonly { month: string; grossRevenueCents: number }[]> {
    const result = await tx.execute<{ month: string; gross: string }>(sql`
      select to_char(m.month, 'YYYY-MM') as month,
        coalesce(sum(e.amount_cents), 0)::bigint::text as gross
      from generate_series(
        date_trunc('month', ${period.from}::date)::date::timestamp,
        date_trunc('month', ${period.to}::date)::date::timestamp,
        interval '1 month'
      ) as m(month)
      left join entries e
        on e.type = 'revenue'
       and e.deleted_at is null
       and e.occurred_on between ${period.from}::date and ${period.to}::date
       and e.occurred_on >= m.month::date
       and e.occurred_on < (m.month + interval '1 month')::date
       and ${unitFilter(scope)}
      group by m.month
      order by m.month
    `);
    return result.rows.map((row) => ({
      month: row.month,
      grossRevenueCents: toCents(row.gross),
    }));
  },

  /**
   * Categorias de despesa (operacional ou dedução) com lançamento em cada um dos
   * `RECURRING_LOOKBACK_MONTHS` meses anteriores e nenhum em `month` (AAAA-MM), no recorte de
   * unidades (RF28.R2). Categoria restrita para o ator entra uma vez só, sem nome.
   */
  async recurringMissing(
    tx: Transaction,
    scope: ReportScope,
    month: string,
  ): Promise<readonly { label: string; restricted: boolean }[]> {
    const start = `${month}-01`;
    const restricted = sql.raw(restrictedExpression(scope));
    const result = await tx.execute<{ restricted: boolean; name: string | null }>(sql`
      select ${restricted} as restricted,
        case when ${restricted} then null else c.name end as name
      from entries e
      left join categories c on c.id = e.category_id
      where e.type = 'expense'
        and e.category_id is not null
        and c.kind is distinct from 'investment'
        and e.deleted_at is null
        and ${unitFilter(scope)}
        and e.occurred_on >= (${start}::date - make_interval(months => ${RECURRING_LOOKBACK_MONTHS}))
        and e.occurred_on < (${start}::date + interval '1 month')
      group by e.category_id, c.name, 1
      having count(distinct date_trunc('month', e.occurred_on))
          filter (where e.occurred_on < ${start}::date) = ${RECURRING_LOOKBACK_MONTHS}
        and count(*) filter (where e.occurred_on >= ${start}::date) = 0
      order by 2 nulls last
    `);
    const named = result.rows
      .filter((row) => !row.restricted && row.name !== null)
      .map((row) => ({ label: row.name as string, restricted: false }));
    return result.rows.some((row) => row.restricted)
      ? [...named, { label: DRE_RESTRICTED_PAYROLL_LABEL, restricted: true }]
      : named;
  },
};
