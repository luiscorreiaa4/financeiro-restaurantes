import { computeIndicators, type PeriodSums, type ReportScope } from "@app/core";
import type { BreakdownDimension, Period } from "@app/core/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, createPool, type Database, withTenant } from "../src/client";
import { reportReader } from "../src/report-reader";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { type DashboardReference, seedDashboardReference } from "./report-fixtures";

let db: TestDatabase;
let appPool: ReturnType<typeof createPool>;
let appDb: Database;
let ref: DashboardReference;

const OCTOBER: Period = { from: "2026-10-01", to: "2026-10-31" };
const PAYROLL: Pick<ReportScope, "canSeePayroll"> = { canSeePayroll: true };

function sums(tenantId: string, unitIds: ReportScope["unitIds"], period = OCTOBER) {
  return withTenant(appDb, tenantId, (tx) =>
    reportReader.periodSums(tx, { unitIds, ...PAYROLL }, period),
  );
}

/** Uma consulta independente, escrita à mão, pela conexão admin e com tenant_id explícito. */
async function scalar(sql: string, params: unknown[]): Promise<number> {
  const r = await db.admin.query<{ v: string }>(sql, params);
  return Number(r.rows[0]?.v);
}

beforeAll(async () => {
  db = await startTestDatabase();
  appPool = createPool(db.urls.app);
  appDb = createDatabase(appPool);
  ref = await seedDashboardReference(db.admin);
}, 120_000);

afterAll(async () => {
  await appPool?.end();
  await db?.stop();
});

describe("reportReader.periodSums", () => {
  it("CA01: bate com os números feitos à mão", async () => {
    expect(await sums(ref.tenantA, [ref.unitA1])).toEqual(ref.expected);
  });

  it("CA01: cada campo bate com uma consulta SQL independente", async () => {
    const got = await sums(ref.tenantA, [ref.unitA1]);
    const base =
      "tenant_id = $1 and unit_id = $2 and deleted_at is null and occurred_on between '2026-10-01' and '2026-10-31'";
    const p = [ref.tenantA, ref.unitA1];
    const rev = `select coalesce(sum(amount_cents),0)::text v from entries where ${base} and type='revenue'`;
    const expense = (cond: string) =>
      `select coalesce(sum(e.amount_cents),0)::text v from entries e left join categories c on c.id = e.category_id
        where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
          and e.occurred_on between '2026-10-01' and '2026-10-31' and e.type='expense' and ${cond}`;
    const operating = "(c.kind is null or c.kind not in ('deduction','investment'))";

    expect(got.grossRevenueCents).toBe(await scalar(rev, p));
    expect(got.revenueWithOrdersCents).toBe(await scalar(`${rev} and orders is not null`, p));
    expect(got.ordersCount).toBe(
      await scalar(
        `select coalesce(sum(orders),0)::text v from entries where ${base} and type='revenue'`,
        p,
      ),
    );
    expect(got.feesCents).toBe(
      await scalar(
        `select coalesce(sum(fee_cents),0)::text v from entries where ${base} and type='revenue'`,
        p,
      ),
    );
    expect(got.deductionExpensesCents).toBe(await scalar(expense("c.kind = 'deduction'"), p));
    expect(got.investmentsCents).toBe(await scalar(expense("c.kind = 'investment'"), p));
    expect(got.operatingExpensesCents).toBe(await scalar(expense(operating), p));
    expect(got.cmvCents).toBe(await scalar(expense(`${operating} and c.dre_group = 'cmv'`), p));
    expect(got.payrollCents).toBe(
      await scalar(expense(`${operating} and c.dre_group = 'pessoal'`), p),
    );
    expect(got.fixedCostsCents).toBe(
      await scalar(
        expense(`${operating} and c.nature = 'fixed' and c.dre_group is distinct from 'cmv'`),
        p,
      ),
    );
    expect(got.entryCount).toBe(
      await scalar(`select count(*)::text v from entries where ${base}`, p),
    );
  });

  it("não soma lixeira, setembro, novembro, outra unidade nem outro tenant", async () => {
    const got = await sums(ref.tenantA, [ref.unitA1]);
    expect(got.entryCount).toBe(11);
    expect(got.cmvCents).toBe(309000);
  });

  it("scope [A2] soma só A2", async () => {
    const got: PeriodSums = await sums(ref.tenantA, [ref.unitA2]);
    expect(got).toEqual({
      grossRevenueCents: 50000,
      revenueWithOrdersCents: 0,
      ordersCount: 0,
      feesCents: 0,
      deductionExpensesCents: 0,
      operatingExpensesCents: 44000,
      cmvCents: 44000,
      payrollCents: 0,
      fixedCostsCents: 0,
      investmentsCents: 0,
      entryCount: 2,
    });
  });

  it('scope "all" soma A1 e A2 do tenant A e não o B', async () => {
    const got = await sums(ref.tenantA, "all");
    expect(got.grossRevenueCents).toBe(1150000 + 50000);
    expect(got.operatingExpensesCents).toBe(691000 + 44000);
    expect(got.cmvCents).toBe(309000 + 44000);
    expect(got.entryCount).toBe(13);
  });

  it("tenant B vê só o que é dele", async () => {
    const got = await sums(ref.tenantB, "all");
    expect(got.grossRevenueCents).toBe(99999);
    expect(got.ordersCount).toBe(10);
    expect(got.operatingExpensesCents).toBe(88888);
    expect(got.entryCount).toBe(2);
  });

  it("scope vazio não soma nada", async () => {
    const got = await sums(ref.tenantA, []);
    expect(got.entryCount).toBe(0);
    expect(got.grossRevenueCents).toBe(0);
  });
});

const SEPTEMBER: Period = { from: "2026-09-01", to: "2026-09-30" };
const WINDOW: Period = { from: "2026-09-01", to: "2026-10-31" };

function monthly(tenantId: string, unitIds: ReportScope["unitIds"], window = WINDOW) {
  return withTenant(appDb, tenantId, (tx) =>
    reportReader.monthlySums(tx, { unitIds, ...PAYROLL }, window),
  );
}

function breakdown(
  tenantId: string,
  unitIds: ReportScope["unitIds"],
  by: BreakdownDimension,
  canSeePayroll: boolean,
  period = OCTOBER,
) {
  return withTenant(appDb, tenantId, (tx) =>
    reportReader.breakdown(tx, { unitIds, canSeePayroll }, period, by),
  );
}

const byKey = (rows: readonly { key: string | null; amountCents: number }[]) =>
  Object.fromEntries(rows.map((r) => [String(r.key), r.amountCents]));

const sumOf = (rows: readonly { amountCents: number }[]) =>
  rows.reduce((acc, r) => acc + r.amountCents, 0);

describe("reportReader.monthlySums", () => {
  it("devolve só os meses com dados, em ordem, e outubro bate com o resultado do período", async () => {
    const rows = await monthly(ref.tenantA, [ref.unitA1]);
    expect(rows.map((r) => r.month)).toEqual(["2026-09", "2026-10"]);
    // setembro: receita 10000; despesas 22222 + 3000 (dedução) + 4000 (categoria de outro tenant)
    expect(rows[0]).toEqual({ month: "2026-09", grossRevenueCents: 10000, expenseCents: 29222 });
    const october = rows[1];
    const indicators = computeIndicators(await sums(ref.tenantA, [ref.unitA1]));
    expect(october?.grossRevenueCents).toBe(ref.expected.grossRevenueCents);
    expect((october?.grossRevenueCents ?? 0) - (october?.expenseCents ?? 0)).toBe(
      indicators.resultCents,
    );
  });

  it("scope [A2] só traz outubro de A2; lista vazia não traz nada", async () => {
    expect(await monthly(ref.tenantA, [ref.unitA2])).toEqual([
      { month: "2026-10", grossRevenueCents: 50000, expenseCents: 44000 },
    ]);
    expect(await monthly(ref.tenantA, [])).toEqual([]);
  });

  it("o tenant B não aparece no tenant A", async () => {
    const rows = await monthly(ref.tenantA, "all");
    expect(rows.find((r) => r.month === "2026-10")?.grossRevenueCents).toBe(1150000 + 50000);
    const b = await monthly(ref.tenantB, "all");
    expect(b).toEqual([{ month: "2026-10", grossRevenueCents: 99999, expenseCents: 88888 }]);
  });
});

describe("reportReader.breakdown por categoria", () => {
  it("sem VER_FOLHA: folha em restricted, nunca em pessoal", async () => {
    const rows = await breakdown(ref.tenantA, [ref.unitA1], "category", false);
    const map = byKey(rows);
    expect(map.restricted).toBe(250000);
    expect(map.pessoal).toBeUndefined();
    expect(map).toEqual({
      restricted: 250000,
      cmv: 309000,
      ocupacao: 120000,
      outras: 7000,
      uncategorized: 5000,
      deducoes: 20000,
      fees: 37500,
    });
    expect(rows.every((r) => r.name === null)).toBe(true);
  });

  it("com VER_FOLHA: pessoal aparece e restricted não", async () => {
    const map = byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", true));
    expect(map.pessoal).toBe(250000);
    expect(map.restricted).toBeUndefined();
  });

  it("a soma dos itens é deduções + operacionais + taxas (investimento fora)", async () => {
    for (const canSee of [true, false]) {
      const rows = await breakdown(ref.tenantA, [ref.unitA1], "category", canSee);
      const e = ref.expected;
      expect(sumOf(rows)).toBe(e.deductionExpensesCents + e.operatingExpensesCents + e.feesCents);
    }
  });

  it("Review Focus 1: categoria de outro tenant vira restricted sem VER_FOLHA e conta no operacional", async () => {
    const hidden = byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", false, SEPTEMBER));
    expect(hidden.restricted).toBe(4000);
    expect(hidden.uncategorized).toBeUndefined();
    const visible = byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", true, SEPTEMBER));
    expect(visible.uncategorized).toBe(4000);
    expect(visible.restricted).toBeUndefined();
    const s = await sums(ref.tenantA, [ref.unitA1], SEPTEMBER);
    expect(s.operatingExpensesCents).toBe(22222 + 4000);
  });

  it("precedência: dedução sensível cai em deducoes, nunca em restricted", async () => {
    for (const canSee of [true, false]) {
      const map = byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", canSee, SEPTEMBER));
      expect(map.deducoes).toBe(3000);
    }
  });

  it("scope [A2] e lista vazia", async () => {
    expect(byKey(await breakdown(ref.tenantA, [ref.unitA2], "category", false))).toEqual({
      cmv: 44000,
    });
    expect(await breakdown(ref.tenantA, [], "category", true)).toEqual([]);
  });

  it("isolamento: o tenant B só vê o dele", async () => {
    const map = byKey(await breakdown(ref.tenantB, "all", "category", true));
    expect(map).toEqual({ cmv: 88888 });
  });
});

describe("reportReader.breakdown por canal e forma de pagamento", () => {
  it("forma de pagamento: receita sem forma tem key null e a soma é a receita bruta", async () => {
    const rows = await breakdown(ref.tenantA, [ref.unitA1], "payment_method", false);
    expect(rows).toEqual([
      { key: expect.any(String), name: "Pix", amountCents: 1000000 },
      { key: null, name: null, amountCents: 150000 },
    ]);
    expect(sumOf(rows)).toBe(ref.expected.grossRevenueCents);
  });

  it("canal de venda: nome do cadastro (receita sempre tem canal, por CHECK do banco)", async () => {
    const oct = await breakdown(ref.tenantA, [ref.unitA1], "sales_channel", true);
    expect(oct).toEqual([{ key: expect.any(String), name: "Salão", amountCents: 1150000 }]);
    const sep = await breakdown(ref.tenantA, [ref.unitA1], "sales_channel", true, SEPTEMBER);
    expect(sep).toEqual([{ key: expect.any(String), name: "Salão", amountCents: 10000 }]);
  });

  it("scope [A2], lista vazia e isolamento", async () => {
    const a2 = await breakdown(ref.tenantA, [ref.unitA2], "sales_channel", true);
    expect(sumOf(a2)).toBe(50000);
    expect(await breakdown(ref.tenantA, [], "payment_method", true)).toEqual([]);
    const b = await breakdown(ref.tenantB, "all", "sales_channel", true);
    expect(b).toEqual([{ key: expect.any(String), name: "Salão", amountCents: 99999 }]);
  });
});

/** Dados novos do próprio teste, em períodos que nenhum outro teste consulta (tenant A, unidade A1). */
interface NewCategory {
  name: string;
  kind: "expense" | "investment" | "deduction";
  dreGroup: string;
  sensitive: boolean;
}

async function newCategory(c: NewCategory): Promise<string> {
  const id = uuidv7();
  await db.admin.query(
    `insert into categories (id, tenant_id, name, kind, nature, dre_group, is_sensitive)
     values ($1, $2, $3, $4, 'variable', $5, $6)`,
    [id, ref.tenantA, c.name, c.kind, c.dreGroup, c.sensitive],
  );
  return id;
}

async function newEntry(e: {
  type: "revenue" | "expense";
  on: string;
  amount: number;
  fee?: number;
  orders?: number;
  category?: string;
}): Promise<void> {
  const user = (
    await db.admin.query<{ created_by: string }>(
      "select created_by from entries where tenant_id = $1 limit 1",
      [ref.tenantA],
    )
  ).rows[0]?.created_by;
  const channel = (
    await db.admin.query<{ id: string }>(
      "select id from sales_channels where tenant_id = $1 limit 1",
      [ref.tenantA],
    )
  ).rows[0]?.id;
  const fee = e.fee ?? 0;
  await db.admin.query(
    `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
       amount_cents, fee_cents, net_cents, orders, category_id, sales_channel_id, created_by)
     values ($1, $2, $3, $4, $5, $5, 'Lançamento', $6, $7, $8, $9, $10, $11, $12)`,
    [
      uuidv7(),
      ref.tenantA,
      ref.unitA1,
      e.type,
      e.on,
      e.amount,
      fee,
      e.amount - fee,
      e.orders ?? null,
      e.category ?? null,
      e.type === "revenue" ? channel : null,
      user,
    ],
  );
}

describe("reportReader.breakdown: folha pelo grupo da DRE e sensível", () => {
  const MARCH: Period = { from: "2025-03-01", to: "2025-03-31" };
  const FEBRUARY: Period = { from: "2025-02-01", to: "2025-02-28" };
  const JANUARY: Period = { from: "2025-01-01", to: "2025-01-31" };

  it("categoria não sensível com grupo pessoal: restricted sem VER_FOLHA, pessoal com", async () => {
    const cat = await newCategory({
      name: "Pessoal não marcada",
      kind: "expense",
      dreGroup: "pessoal",
      sensitive: false,
    });
    await newEntry({ type: "expense", on: "2025-03-10", amount: 12345, category: cat });
    const hidden = byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", false, MARCH));
    expect(hidden).toEqual({ restricted: 12345 });
    const visible = byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", true, MARCH));
    expect(visible).toEqual({ pessoal: 12345 });
  });

  it("categoria sensível com grupo outras: restricted sem VER_FOLHA, outras com", async () => {
    const cat = await newCategory({
      name: "Sensível outras",
      kind: "expense",
      dreGroup: "outras",
      sensitive: true,
    });
    await newEntry({ type: "expense", on: "2025-02-10", amount: 6789, category: cat });
    expect(byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", false, FEBRUARY))).toEqual({
      restricted: 6789,
    });
    expect(byKey(await breakdown(ref.tenantA, [ref.unitA1], "category", true, FEBRUARY))).toEqual({
      outras: 6789,
    });
  });

  it("categoria sensível de investimento fica fora do breakdown", async () => {
    const cat = await newCategory({
      name: "Investimento sensível",
      kind: "investment",
      dreGroup: "pessoal",
      sensitive: true,
    });
    await newEntry({ type: "expense", on: "2025-01-10", amount: 5555, category: cat });
    for (const canSee of [true, false]) {
      expect(await breakdown(ref.tenantA, [ref.unitA1], "category", canSee, JANUARY)).toEqual([]);
    }
  });
});

describe("reportReader.periodSums: reforço em períodos isolados", () => {
  const JULY: Period = { from: "2025-07-01", to: "2025-07-31" };
  const SEPT: Period = { from: "2025-09-01", to: "2025-09-30" };
  const OCT25: Period = { from: "2025-10-01", to: "2025-10-31" };

  it("bordas: primeiro e último dia entram; dia anterior e seguinte não", async () => {
    // Dentro: 1000 (01/07) + 2000 (31/07) = 3000. Fora: 400 (30/06) e 800 (01/08).
    await newEntry({ type: "revenue", on: "2025-07-01", amount: 1000 });
    await newEntry({ type: "revenue", on: "2025-07-31", amount: 2000 });
    await newEntry({ type: "revenue", on: "2025-06-30", amount: 400 });
    await newEntry({ type: "revenue", on: "2025-08-01", amount: 800 });
    const got = await sums(ref.tenantA, [ref.unitA1], JULY);
    expect(got.grossRevenueCents).toBe(3000);
    expect(got.entryCount).toBe(2);
  });

  it("despesa com taxa não soma em taxas; despesa com pedidos é recusada pelo CHECK", async () => {
    // Despesa de 5000 com taxa 700: feesCents continua 0; receita de 9000 com taxa 450 e 3 pedidos.
    await newEntry({ type: "expense", on: "2025-09-05", amount: 5000, fee: 700 });
    await newEntry({ type: "revenue", on: "2025-09-06", amount: 9000, fee: 450, orders: 3 });
    const got = await sums(ref.tenantA, [ref.unitA1], SEPT);
    expect(got.feesCents).toBe(450);
    expect(got.ordersCount).toBe(3);
    expect(got.revenueWithOrdersCents).toBe(9000);
    // entries_orders_check: pedidos só em receita.
    await expect(
      newEntry({ type: "expense", on: "2025-09-07", amount: 100, orders: 2 }),
    ).rejects.toThrow(/entries_orders_check/);
  });

  it("dedução com grupo cmv e investimento com grupo pessoal não contam em cmv nem folha", async () => {
    const deduction = await newCategory({
      name: "Dedução cmv",
      kind: "deduction",
      dreGroup: "cmv",
      sensitive: false,
    });
    const invest = await newCategory({
      name: "Investimento pessoal",
      kind: "investment",
      dreGroup: "pessoal",
      sensitive: false,
    });
    await newEntry({ type: "expense", on: "2025-10-05", amount: 1500, category: deduction });
    await newEntry({ type: "expense", on: "2025-10-06", amount: 2500, category: invest });
    const got = await sums(ref.tenantA, [ref.unitA1], OCT25);
    expect(got.cmvCents).toBe(0);
    expect(got.payrollCents).toBe(0);
    expect(got.operatingExpensesCents).toBe(0);
    expect(got.deductionExpensesCents).toBe(1500);
    expect(got.investmentsCents).toBe(2500);
  });

  it("sem VER_FOLHA os totais ainda incluem a folha (DD-41), no período e na série mensal", async () => {
    // Folha de 7000 em 2025-11 (categoria sensível com grupo pessoal) e despesa comum de 1000.
    const folha = await newCategory({
      name: "Folha nov",
      kind: "expense",
      dreGroup: "pessoal",
      sensitive: true,
    });
    await newEntry({ type: "expense", on: "2025-11-05", amount: 7000, category: folha });
    await newEntry({ type: "expense", on: "2025-11-06", amount: 1000 });
    const period: Period = { from: "2025-11-01", to: "2025-11-30" };
    const scope = { unitIds: [ref.unitA1], canSeePayroll: false };
    const s = await withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.periodSums(tx, scope, period),
    );
    expect(s.payrollCents).toBe(7000);
    expect(s.operatingExpensesCents).toBe(8000);
    const m = await withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.monthlySums(tx, scope, period),
    );
    expect(m).toEqual([{ month: "2025-11", grossRevenueCents: 0, expenseCents: 8000 }]);
  });
});

describe("reportReader.periodSums com excludeSensitive", () => {
  const exclude = (period: Period) =>
    withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.periodSums(tx, { unitIds: [ref.unitA1], canSeePayroll: false }, period, {
        excludeSensitive: true,
      }),
    );

  it("tira a folha das somas e mantém o sem categoria (números à mão)", async () => {
    // Outubro de A1 sem a folha de 250000 (única categoria sensível do período).
    expect(await exclude(OCTOBER)).toEqual({
      ...ref.expected,
      operatingExpensesCents: 441000,
      payrollCents: 0,
      fixedCostsCents: 120000,
      entryCount: 10,
    });
  });

  it("reconcilia com SQL independente (admin, tenant_id explícito)", async () => {
    const got = await exclude(OCTOBER);
    const operating = await scalar(
      `select coalesce(sum(e.amount_cents),0)::text v from entries e
         left join categories c on c.id = e.category_id
        where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
          and e.occurred_on between '2026-10-01' and '2026-10-31' and e.type = 'expense'
          and (e.category_id is null or c.is_sensitive = false)
          and (c.kind is null or c.kind not in ('deduction','investment'))`,
      [ref.tenantA, ref.unitA1],
    );
    expect(got.operatingExpensesCents).toBe(operating);
    const count = await scalar(
      `select count(*)::text v from entries e left join categories c on c.id = e.category_id
        where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
          and e.occurred_on between '2026-10-01' and '2026-10-31'
          and (e.category_id is null or c.is_sensitive = false)`,
      [ref.tenantA, ref.unitA1],
    );
    expect(got.entryCount).toBe(count);
  });

  it("excludeSensitive trata categoria ausente como sensível", async () => {
    // Setembro de A1: receita 10000; insumos 22222; dedução sensível 3000; e 4000 apontando
    // para categoria de outro tenant (a junção não a traz).
    const september: Period = { from: "2026-09-01", to: "2026-09-30" };
    const all = await sums(ref.tenantA, [ref.unitA1], september);
    expect(all.operatingExpensesCents).toBe(26222);
    expect(all.deductionExpensesCents).toBe(3000);
    expect(all.entryCount).toBe(4);
    const got = await exclude(september);
    expect(got.operatingExpensesCents).toBe(22222);
    expect(got.deductionExpensesCents).toBe(0);
    expect(got.grossRevenueCents).toBe(10000);
    expect(got.entryCount).toBe(2);
  });

  it("sem a opção o resultado não muda", async () => {
    expect(await sums(ref.tenantA, [ref.unitA1])).toEqual(ref.expected);
  });
});

describe("reportReader.dreSums", () => {
  const dre = (
    tenantId: string,
    unitIds: ReportScope["unitIds"],
    canSeePayroll: boolean,
    period: Period = OCTOBER,
    detail: "groups" | "categories" = "groups",
  ) =>
    withTenant(appDb, tenantId, (tx) =>
      reportReader.dreSums(tx, { unitIds, canSeePayroll }, period, detail),
    );
  const amounts = (rows: readonly { key: string; amountCents: number }[]) =>
    Object.fromEntries(rows.map((r) => [r.key, r.amountCents]));

  it("dreSums reconcilia com periodSums (dono e gerente sem VER_FOLHA)", async () => {
    for (const canSee of [true, false]) {
      for (const unitIds of [[ref.unitA1], [ref.unitA2], "all"] as const) {
        const scope = { unitIds, canSeePayroll: canSee };
        const got = await dre(ref.tenantA, unitIds, canSee);
        const base = await withTenant(appDb, ref.tenantA, (tx) =>
          reportReader.periodSums(tx, scope, OCTOBER),
        );
        expect(sumOf(got.revenueByChannel)).toBe(base.grossRevenueCents);
        expect(got.feesCents + sumOf(got.deductions)).toBe(
          base.feesCents + base.deductionExpensesCents,
        );
        expect(sumOf(got.operating)).toBe(base.operatingExpensesCents);
        expect(got.investmentsCents).toBe(base.investmentsCents);
      }
    }
  });

  it("números à mão de A1 em outubro, com e sem VER_FOLHA", async () => {
    const owner = await dre(ref.tenantA, [ref.unitA1], true);
    expect(amounts(owner.revenueByChannel)).toEqual({ [ref.channelA]: 1150000 });
    expect(owner.revenueByChannel[0]?.label).toBe("Salão");
    expect(owner.feesCents).toBe(37500);
    expect(owner.deductions.map((d) => [d.label, d.amountCents])).toEqual([
      ["Comissão de plataforma", 20000],
    ]);
    expect(amounts(owner.operating)).toEqual({
      pessoal: 250000,
      cmv: 309000,
      ocupacao: 120000,
      other: 7000,
      uncategorized: 5000,
    });
    expect(owner.investmentsCents).toBe(320000);
    const manager = await dre(ref.tenantA, [ref.unitA1], false);
    expect(amounts(manager.operating)).toEqual({
      restricted: 250000,
      cmv: 309000,
      ocupacao: 120000,
      other: 7000,
      uncategorized: 5000,
    });
  });

  it("gerente sem VER_FOLHA: pessoal e sensível no balde restricted, sem name", async () => {
    for (const detail of ["groups", "categories"] as const) {
      const got = await dre(ref.tenantA, [ref.unitA1], false, OCTOBER, detail);
      const raw = JSON.stringify(got);
      expect(raw).not.toContain("Folha de pagamento");
      expect(raw).not.toContain("pessoal");
      const restricted = got.operating.find((b) => b.key === "restricted");
      expect(restricted?.amountCents).toBe(250000);
      expect(restricted?.children).toBeUndefined();
    }
  });

  it("dedução sensível vira restricted_deduction, sem name", async () => {
    const september: Period = { from: "2026-09-01", to: "2026-09-30" };
    const hidden = await dre(ref.tenantA, [ref.unitA1], false, september, "categories");
    expect(hidden.deductions).toEqual([
      { key: "restricted_deduction", label: expect.any(String), amountCents: 3000 },
    ]);
    expect(JSON.stringify(hidden)).not.toContain("Taxa sensível");
    // categoria de outro tenant (junção vazia) é restrita sem VER_FOLHA; com VER_FOLHA é sem categoria.
    expect(amounts(hidden.operating)).toEqual({ cmv: 22222, restricted: 4000 });
    const visible = await dre(ref.tenantA, [ref.unitA1], true, september, "categories");
    expect(visible.deductions.map((d) => d.label)).toEqual(["Taxa sensível"]);
    expect(amounts(visible.operating)).toEqual({ cmv: 22222, uncategorized: 4000 });
  });

  it("duas empresas: B não soma nada de A", async () => {
    const b = await dre(ref.tenantB, "all", true);
    expect(sumOf(b.revenueByChannel)).toBe(99999);
    expect(amounts(b.operating)).toEqual({ cmv: 88888 });
    expect(b.deductions).toEqual([]);
    expect(b.feesCents).toBe(0);
    const empty = await dre(ref.tenantA, [], true);
    expect(sumOf(empty.revenueByChannel)).toBe(0);
    expect(empty.operating).toEqual([]);
  });

  it("lixeira fora: o insumo apagado de 11111 não entra", async () => {
    const got = await dre(ref.tenantA, [ref.unitA1], true);
    expect(got.operating.find((b) => b.key === "cmv")?.amountCents).toBe(309000);
  });

  it("modo categories abre children por nome; groups não", async () => {
    const groups = await dre(ref.tenantA, [ref.unitA1], true, OCTOBER, "groups");
    expect(groups.operating.every((b) => b.children === undefined)).toBe(true);
    const cats = await dre(ref.tenantA, [ref.unitA1], true, OCTOBER, "categories");
    const cmv = cats.operating.find((b) => b.key === "cmv");
    expect(cmv?.children?.map((c) => [c.label, c.amountCents])).toEqual(
      expect.arrayContaining([
        ["Insumos", 300000],
        ["Insumo contratado", 9000],
      ]),
    );
    expect(cmv?.children).toHaveLength(2);
    const lodging = cats.operating.find((b) => b.key === "ocupacao");
    expect(lodging?.children?.map((c) => c.label)).toEqual(["Aluguel"]);
  });

  it("reconciliação com SQL independente (admin, tenant_id explícito)", async () => {
    const got = await dre(ref.tenantA, [ref.unitA1], false);
    const restricted = await scalar(
      `select coalesce(sum(e.amount_cents),0)::text v from entries e
         left join categories c on c.id = e.category_id
        where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
          and e.occurred_on between '2026-10-01' and '2026-10-31' and e.type = 'expense'
          and (c.kind is null or c.kind not in ('deduction','investment'))
          and (e.category_id is not null and (c.is_sensitive is not false or c.dre_group = 'pessoal'))`,
      [ref.tenantA, ref.unitA1],
    );
    expect(got.operating.find((b) => b.key === "restricted")?.amountCents).toBe(restricted);
    const channel = await scalar(
      `select coalesce(sum(amount_cents),0)::text v from entries
        where tenant_id = $1 and unit_id = $2 and deleted_at is null and type = 'revenue'
          and sales_channel_id = $3 and occurred_on between '2026-10-01' and '2026-10-31'`,
      [ref.tenantA, ref.unitA1, ref.channelA],
    );
    expect(amounts(got.revenueByChannel)[ref.channelA]).toBe(channel);
    expect(got.feesCents).toBe(
      await scalar(
        `select coalesce(sum(fee_cents),0)::text v from entries
          where tenant_id = $1 and unit_id = $2 and deleted_at is null and type = 'revenue'
            and occurred_on between '2026-10-01' and '2026-10-31'`,
        [ref.tenantA, ref.unitA1],
      ),
    );
  });
});

describe("reportReader.recurringMissing", () => {
  const missing = (canSeePayroll: boolean, unitIds: ReportScope["unitIds"] = [ref.unitA1]) =>
    withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.recurringMissing(tx, { unitIds, canSeePayroll }, "2024-12"),
    );

  it("lista só categoria com os 3 meses anteriores e nenhum no mês; folha vira uma linha sem nome", async () => {
    const mk = (name: string, sensitive: boolean, kind: NewCategory["kind"] = "expense") =>
      newCategory({ name, kind, dreGroup: sensitive ? "pessoal" : "operacionais", sensitive });
    const rec = await mk("Recorrente completa", false);
    const partial = await mk("Recorrente parcial", false);
    const trashed = await mk("Recorrente na lixeira", false);
    const paid = await mk("Recorrente paga em dez", false);
    const ded = await mk("Recorrente dedução", false, "deduction");
    const invest = await mk("Recorrente investimento", false, "investment");
    const folhaA = await mk("Folha secreta A", true);
    const folhaB = await mk("Folha secreta B", true);
    for (const month of ["09", "10", "11"]) {
      for (const category of [rec, trashed, paid, ded, invest, folhaA, folhaB]) {
        await newEntry({ type: "expense", on: `2024-${month}-10`, amount: 1000, category });
      }
    }
    for (const month of ["10", "11"]) {
      await newEntry({ type: "expense", on: `2024-${month}-10`, amount: 1000, category: partial });
    }
    await newEntry({ type: "expense", on: "2024-12-05", amount: 1000, category: paid });
    await db.admin.query(
      `update entries set deleted_at = now(), deleted_by = created_by, restorable_until = current_date + 30
        where tenant_id = $1 and category_id = $2 and occurred_on = '2024-11-10'`,
      [ref.tenantA, trashed],
    );

    const owner = await missing(true);
    expect(owner.map((r) => r.label).sort()).toEqual([
      "Folha secreta A",
      "Folha secreta B",
      "Recorrente completa",
      "Recorrente dedução",
    ]);
    expect(owner.every((r) => !r.restricted)).toBe(true);

    const manager = await missing(false);
    expect(manager.filter((r) => r.restricted)).toEqual([
      { label: "Pessoal (restrito)", restricted: true },
    ]);
    expect(manager.map((r) => r.label).sort()).toEqual([
      "Pessoal (restrito)",
      "Recorrente completa",
      "Recorrente dedução",
    ]);
    expect(JSON.stringify(manager)).not.toContain("Folha secreta");

    expect(await missing(true, [ref.unitA2])).toEqual([]);
    expect(await missing(true, [])).toEqual([]);
    const other = await withTenant(appDb, ref.tenantB, (tx) =>
      reportReader.recurringMissing(tx, { unitIds: "all", canSeePayroll: true }, "2024-12"),
    );
    expect(other).toEqual([]);
  });
});

describe("reportReader.dreSums e recurringMissing: restrito sem is_sensitive e receita sem canal", () => {
  const JUNE23: Period = { from: "2023-06-01", to: "2023-06-30" };
  const dreOf = (canSeePayroll: boolean, detail: "groups" | "categories") =>
    withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.dreSums(tx, { unitIds: [ref.unitA1], canSeePayroll }, JUNE23, detail),
    );
  const missingOf = (canSeePayroll: boolean, month: string) =>
    withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.recurringMissing(tx, { unitIds: [ref.unitA1], canSeePayroll }, month),
    );
  let proLabore = "";
  let sigilosa = "";
  let normal = "";

  it("grupo pessoal sem is_sensitive e sensível fora de pessoal vão ao balde restricted", async () => {
    proLabore = await newCategory({
      name: "Pró-labore",
      kind: "expense",
      dreGroup: "pessoal",
      sensitive: false,
    });
    sigilosa = await newCategory({
      name: "Consultoria sigilosa",
      kind: "expense",
      dreGroup: "operacionais",
      sensitive: true,
    });
    normal = await newCategory({
      name: "Compras gerais",
      kind: "expense",
      dreGroup: "operacionais",
      sensitive: false,
    });
    for (const month of ["04", "05", "06"]) {
      await newEntry({
        type: "expense",
        on: `2023-${month}-10`,
        amount: 15000,
        category: proLabore,
      });
      await newEntry({ type: "expense", on: `2023-${month}-11`, amount: 8000, category: sigilosa });
    }
    await newEntry({ type: "expense", on: "2023-06-12", amount: 5000, category: normal });

    for (const detail of ["groups", "categories"] as const) {
      const hidden = await dreOf(false, detail);
      expect(amounts23(hidden.operating)).toEqual({ restricted: 23000, operacionais: 5000 });
      const raw = JSON.stringify(hidden);
      expect(raw).not.toContain("Pró-labore");
      expect(raw).not.toContain("Consultoria sigilosa");
      const visible = await dreOf(true, detail);
      expect(amounts23(visible.operating)).toEqual({ pessoal: 15000, operacionais: 13000 });
    }
    const visible = await dreOf(true, "categories");
    expect(
      visible.operating
        .find((b) => b.key === "operacionais")
        ?.children?.map((c) => c.label)
        .sort(),
    ).toEqual(["Compras gerais", "Consultoria sigilosa"]);
  });

  it("recorrentes: as duas categorias restritas viram uma linha sem nome", async () => {
    // Abril, maio e junho com lançamento; julho sem nenhum.
    const hidden = await missingOf(false, "2023-07");
    expect(hidden).toEqual([{ label: "Pessoal (restrito)", restricted: true }]);
    expect(JSON.stringify(hidden)).not.toContain("Pró-labore");
    expect(JSON.stringify(hidden)).not.toContain("Consultoria");
    const owner = await missingOf(true, "2023-07");
    expect(owner.map((r) => r.label).sort()).toEqual(["Consultoria sigilosa", "Pró-labore"]);
  });

  it("recorrentes na virada do ano: janeiro olha out, nov e dez do ano anterior", async () => {
    const cat = await newCategory({
      name: "Virada de ano",
      kind: "expense",
      dreGroup: "utilidades",
      sensitive: false,
    });
    const partial = await newCategory({
      name: "Virada incompleta",
      kind: "expense",
      dreGroup: "utilidades",
      sensitive: false,
    });
    for (const month of ["10", "11", "12"]) {
      await newEntry({ type: "expense", on: `2024-${month}-15`, amount: 900, category: cat });
    }
    for (const month of ["10", "11"]) {
      await newEntry({ type: "expense", on: `2024-${month}-15`, amount: 900, category: partial });
    }
    const labels = (await missingOf(true, "2025-01")).map((r) => r.label);
    expect(labels).toContain("Virada de ano");
    expect(labels).not.toContain("Virada incompleta");
    // Em dezembro de 2024 a categoria já tem lançamento no mês, então não está faltando.
    expect((await missingOf(true, "2024-12")).map((r) => r.label)).not.toContain("Virada de ano");
  });

  it("receita sem canal vira a chave none", async () => {
    // O CHECK é tirado e recolocado NOT VALID só para este insert.
    await db.admin.query("alter table entries drop constraint entries_revenue_channel_check");
    try {
      await db.admin.query(
        `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
           amount_cents, fee_cents, net_cents, created_by)
         select $1, $2, $3, 'revenue', '2023-02-10', '2023-02-10', 'Sem canal', 7000, 500, 6500,
                created_by from entries where tenant_id = $2 limit 1`,
        [uuidv7(), ref.tenantA, ref.unitA1],
      );
    } finally {
      await db.admin.query(
        `alter table entries add constraint entries_revenue_channel_check
           check (type <> 'revenue' or sales_channel_id is not null) not valid`,
      );
    }
    const feb: Period = { from: "2023-02-01", to: "2023-02-28" };
    const got = await withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.dreSums(tx, { unitIds: [ref.unitA1], canSeePayroll: true }, feb, "groups"),
    );
    expect(got.revenueByChannel).toEqual([{ key: "none", label: "Sem canal", amountCents: 7000 }]);
    expect(got.feesCents).toBe(500);
  });

  it("reconciliação com SQL independente: deduções, grupos e investimentos de outubro", async () => {
    const got = await withTenant(appDb, ref.tenantA, (tx) =>
      reportReader.dreSums(tx, { unitIds: [ref.unitA1], canSeePayroll: true }, OCTOBER, "groups"),
    );
    const e = ref.expected;
    const expense = (cond: string) =>
      scalar(
        `select coalesce(sum(e.amount_cents),0)::text v from entries e
           left join categories c on c.id = e.category_id
          where e.tenant_id = $1 and e.unit_id = $2 and e.deleted_at is null
            and e.occurred_on between '2026-10-01' and '2026-10-31' and e.type = 'expense' and ${cond}`,
        [ref.tenantA, ref.unitA1],
      );
    expect(sumOf(got.deductions)).toBe(await expense("c.kind = 'deduction'"));
    expect(sumOf(got.deductions)).toBe(e.deductionExpensesCents);
    expect(got.investmentsCents).toBe(await expense("c.kind = 'investment'"));
    expect(got.investmentsCents).toBe(e.investmentsCents);
    const op = "(c.kind is null or c.kind not in ('deduction','investment'))";
    const bucket = (key: string) => got.operating.find((b) => b.key === key)?.amountCents ?? 0;
    expect(bucket("cmv")).toBe(await expense(`${op} and c.dre_group = 'cmv'`));
    expect(bucket("cmv")).toBe(e.cmvCents);
    expect(bucket("pessoal")).toBe(await expense(`${op} and c.dre_group = 'pessoal'`));
    expect(bucket("pessoal")).toBe(e.payrollCents);
    expect(bucket("ocupacao")).toBe(await expense(`${op} and c.dre_group = 'ocupacao'`));
    expect(bucket("uncategorized")).toBe(await expense("e.category_id is null"));
    expect(sumOf(got.operating)).toBe(e.operatingExpensesCents);
  });
});

const amounts23 = (rows: readonly { key: string; amountCents: number }[]) =>
  Object.fromEntries(rows.map((r) => [r.key, r.amountCents]));

describe("reportReader.revenueByMonth", () => {
  const revenueOf = (
    tenantId: string,
    unitIds: ReportScope["unitIds"],
    period: Period,
    canSeePayroll = true,
  ) =>
    withTenant(appDb, tenantId, (tx) =>
      reportReader.revenueByMonth(tx, { unitIds, canSeePayroll }, period),
    );
  const WINDOW_26: Period = { from: "2026-08-01", to: "2026-11-30" };

  it("devolve 0 em mês sem receita e respeita unidades", async () => {
    // Agosto não tem lançamento; setembro e novembro só em A1; outubro em A1 e A2.
    expect(await revenueOf(ref.tenantA, [ref.unitA1], WINDOW_26)).toEqual([
      { month: "2026-08", grossRevenueCents: 0 },
      { month: "2026-09", grossRevenueCents: 10000 },
      { month: "2026-10", grossRevenueCents: 1150000 },
      { month: "2026-11", grossRevenueCents: 77777 },
    ]);
    expect(await revenueOf(ref.tenantA, [ref.unitA2], WINDOW_26)).toEqual([
      { month: "2026-08", grossRevenueCents: 0 },
      { month: "2026-09", grossRevenueCents: 0 },
      { month: "2026-10", grossRevenueCents: 50000 },
      { month: "2026-11", grossRevenueCents: 0 },
    ]);
    const all = await revenueOf(ref.tenantA, "all", WINDOW_26);
    expect(all.map((row) => row.grossRevenueCents)).toEqual([0, 10000, 1200000, 77777]);
  });

  it("bate com periodSums no mesmo período e recorte (receita bruta)", async () => {
    const [october] = await revenueOf(ref.tenantA, [ref.unitA1], OCTOBER);
    expect(october).toEqual({
      month: "2026-10",
      grossRevenueCents: ref.expected.grossRevenueCents,
    });
  });

  it("lista vazia de unidades não soma nada, mas os meses continuam", async () => {
    expect(await revenueOf(ref.tenantA, [], OCTOBER)).toEqual([
      { month: "2026-10", grossRevenueCents: 0 },
    ]);
  });

  it("lixeira fora, despesa fora e o período pode virar o ano", async () => {
    await newEntry({ type: "revenue", on: "2022-12-20", amount: 5000 });
    await newEntry({ type: "revenue", on: "2022-12-21", amount: 9999 });
    await db.admin.query(
      `update entries set deleted_at = now(), deleted_by = created_by, restorable_until = current_date + 30
        where tenant_id = $1 and occurred_on = '2022-12-21'`,
      [ref.tenantA],
    );
    await newEntry({ type: "expense", on: "2022-12-22", amount: 4000 });
    await newEntry({ type: "revenue", on: "2023-01-05", amount: 3000 });
    expect(
      await revenueOf(ref.tenantA, [ref.unitA1], { from: "2022-11-01", to: "2023-01-31" }),
    ).toEqual([
      { month: "2022-11", grossRevenueCents: 0 },
      { month: "2022-12", grossRevenueCents: 5000 },
      { month: "2023-01", grossRevenueCents: 3000 },
    ]);
  });

  it("período que corta o mês soma só os dias dentro, com os dois limites incluídos", async () => {
    await newEntry({ type: "revenue", on: "2021-06-10", amount: 1000 });
    await newEntry({ type: "revenue", on: "2021-07-20", amount: 2000 });
    // Começa depois do dia 10 e termina no dia 20: junho perde o lançamento, julho o inclui.
    expect(await revenueOf(ref.tenantA, "all", { from: "2021-06-11", to: "2021-07-20" })).toEqual([
      { month: "2021-06", grossRevenueCents: 0 },
      { month: "2021-07", grossRevenueCents: 2000 },
    ]);
    // Começa no dia 10 (incluído) e termina antes do dia 20: julho perde o lançamento.
    expect(await revenueOf(ref.tenantA, "all", { from: "2021-06-10", to: "2021-07-19" })).toEqual([
      { month: "2021-06", grossRevenueCents: 1000 },
      { month: "2021-07", grossRevenueCents: 0 },
    ]);
  });

  it("duas empresas: B não soma nada de A", async () => {
    expect(await revenueOf(ref.tenantB, "all", WINDOW_26)).toEqual([
      { month: "2026-08", grossRevenueCents: 0 },
      { month: "2026-09", grossRevenueCents: 0 },
      { month: "2026-10", grossRevenueCents: 99999 },
      { month: "2026-11", grossRevenueCents: 0 },
    ]);
    // Unidade de A pedida por B: nada (RLS e recorte).
    expect(await revenueOf(ref.tenantB, [ref.unitA1], OCTOBER)).toEqual([
      { month: "2026-10", grossRevenueCents: 0 },
    ]);
  });
});
