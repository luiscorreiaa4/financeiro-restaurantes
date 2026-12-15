import { estimateTax, type ReportScope, TAX_REGIMES, type TaxRule } from "@app/core";
import type { Period } from "@app/core/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Transaction, withTenant } from "../src/client";
import { createTaxRepo, LAUNCHED_TAX_CATEGORY_NAME } from "../src/tax-repo";
import { uuidv7 } from "../src/uuid";
import { asTenant, attempt, startTestDatabase, type TestDatabase } from "./database";
import { createTenant, type TenantFixture } from "./fixtures";

let db: TestDatabase;
let a: TenantFixture;
let b: TenantFixture;

beforeAll(async () => {
  db = await startTestDatabase();
  a = await createTenant(db.admin, "Restaurante A");
  b = await createTenant(db.admin, "Restaurante B");
});

afterAll(async () => {
  await db?.stop();
});

const repo = () => createTaxRepo(createDatabase(db.app));

describe("TaxRepo: configuração por empresa (RF39.R1, R2, R8)", () => {
  it("empresa nova não tem a opção ligada (RF39.CA01)", async () => {
    const t = await createTenant(db.admin, "Sem imposto");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    expect(await repo().loadSettings(t.tenantId)).toEqual({
      enabled: false,
      periods: [],
      undecidedFrom: [],
    });
  });

  it("grava o regime e os parâmetros e registra na auditoria quem, quando e antes/depois", async () => {
    const saved = await repo().saveSettings(a.tenantId, a.userId, {
      validFrom: "2027-01-01",
      enabled: true,
      regime: "lucro_presumido",
      params: {},
      historyComplete: true,
    });
    expect(saved).toEqual({ ok: true, value: true });

    const loaded = await repo().loadSettings(a.tenantId);
    expect(loaded.enabled).toBe(true);
    expect(loaded.periods.map((period) => period.regime)).toEqual([
      "simples_nacional",
      "lucro_presumido",
    ]);

    const audit = await db.admin.query(
      "select actor_id, action, metadata from audit_log where tenant_id = $1 and action = 'tax_settings_changed'",
      [a.tenantId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_id: a.userId,
      metadata: {
        validFrom: "2027-01-01",
        before: null,
        after: { enabled: true, regime: "lucro_presumido", params: {} },
      },
    });
  });

  it("alterar parâmetros do mesmo período atualiza a linha e guarda o antes e o depois", async () => {
    // Empresa própria: a vigência não recua, e `a` já tem a de 2027 do teste anterior.
    const t = await createTenant(db.admin, "Alterar parâmetros");
    await repo().saveSettings(t.tenantId, t.userId, {
      validFrom: "2026-01-01",
      enabled: true,
      regime: "simples_nacional",
      params: { rbt12Cents: 30_000_000 },
      historyComplete: true,
    });
    const audit = await db.admin.query(
      `select metadata from audit_log
        where tenant_id = $1 and action = 'tax_settings_changed' and metadata->>'validFrom' = '2026-01-01'`,
      [t.tenantId],
    );
    expect(audit.rows[0].metadata).toMatchObject({
      before: { enabled: true, regime: "simples_nacional", params: { rbt12Cents: 24_000_000 } },
      after: { enabled: true, regime: "simples_nacional", params: { rbt12Cents: 30_000_000 } },
    });
    const rows = await db.admin.query(
      "select count(*)::int as n from tax_settings where tenant_id = $1 and valid_from = '2026-01-01'",
      [t.tenantId],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it("'não sei' não permite ativar e nada é gravado", async () => {
    const before = await db.admin.query(
      "select count(*)::int as n from tax_settings where tenant_id = $1",
      [b.tenantId],
    );
    const result = await repo().saveSettings(b.tenantId, b.userId, {
      validFrom: "2028-01-01",
      enabled: true,
      regime: "not_sure",
      params: {},
      historyComplete: true,
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "TaxSettingsInvalid", reason: "regime_required" },
    });
    const after = await db.admin.query(
      "select count(*)::int as n from tax_settings where tenant_id = $1",
      [b.tenantId],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("desligar a opção esconde os valores sem apagar a configuração", async () => {
    await repo().saveSettings(b.tenantId, b.userId, {
      validFrom: "2028-06-01",
      enabled: false,
      regime: "simples_nacional",
      params: { rbt12Cents: 24_000_000 },
      historyComplete: true,
    });
    const loaded = await repo().loadSettings(b.tenantId);
    expect(loaded.enabled).toBe(false);
    expect(loaded.periods.length).toBeGreaterThan(0);
  });
});

describe("TaxRepo: regras versionadas e cálculo de ponta a ponta (RF39.CA02, CA03)", () => {
  it("lê as regras do sistema (migration 0032) e o cálculo bate com a conta independente", async () => {
    const t = await createTenant(db.admin, "Simples");
    const settings = await repo().loadSettings(t.tenantId);
    const rules = await repo().loadRules(t.tenantId);
    const estimate = estimateTax({
      enabled: settings.enabled,
      month: "2026-11",
      revenueCents: 2_000_000,
      settings: settings.periods,
      rules,
    });
    // RBT12 R$ 240.000 → 4,825% de R$ 20.000 = R$ 965,00.
    expect(estimate).toMatchObject({ ok: true, value: { totalCents: 96_500 } });
  });
});

describe("Regras provisórias da migration 0032 (RF39.R4, RF39.CA03, P16)", () => {
  const ruleAt = (rules: readonly TaxRule[], regime: string, date: string) =>
    rules.filter(
      (rule) =>
        rule.regime === regime &&
        rule.validFrom <= date &&
        (rule.validTo === null || rule.validTo >= date),
    );

  it("cada regime tem exatamente uma regra vigente em 2026-12-31", async () => {
    const rules = await repo().loadRules(a.tenantId);
    for (const regime of TAX_REGIMES) {
      expect(ruleAt(rules, regime, "2026-12-31"), regime).toHaveLength(1);
    }
  });

  it("Simples 2027 tem a 6ª faixa a 1890 e as demais iguais às de 2026", async () => {
    const rules = await repo().loadRules(a.tenantId);
    const brackets = (date: string) => {
      const formula = ruleAt(rules, "simples_nacional", date)[0]?.components[0]?.formula;
      if (formula?.kind !== "simples_brackets") throw new Error("fórmula inesperada");
      return formula.brackets;
    };
    const of2026 = brackets("2026-12-31");
    const of2027 = brackets("2027-01-31");
    expect(ruleAt(rules, "simples_nacional", "2026-12-31")[0]?.components[0]?.label).toBe(
      "Simples Nacional (Anexo I)",
    );
    expect(of2026).toEqual([
      { upToCents: 18_000_000, nominalBp: 400, deductionCents: 0 },
      { upToCents: 36_000_000, nominalBp: 730, deductionCents: 594_000 },
      { upToCents: 72_000_000, nominalBp: 950, deductionCents: 1_386_000 },
      { upToCents: 180_000_000, nominalBp: 1070, deductionCents: 2_250_000 },
      { upToCents: 360_000_000, nominalBp: 1430, deductionCents: 8_730_000 },
      { upToCents: 480_000_000, nominalBp: 1900, deductionCents: 37_800_000 },
    ]);
    expect(of2027).toHaveLength(6);
    expect(of2027[5]).toEqual({
      upToCents: 480_000_000,
      nominalBp: 1890,
      deductionCents: 37_800_000,
    });
    expect(of2027.slice(0, 5)).toEqual(of2026.slice(0, 5));
  });

  it("MEI, Presumido e Real trazem os componentes provisórios", async () => {
    const rules = await repo().loadRules(a.tenantId);
    const components = (regime: string, date: string) =>
      ruleAt(rules, regime, date)[0]?.components.map((c) => [c.label, c.formula]);
    expect(components("mei", "2025-06-30")).toEqual([
      ["DAS", { kind: "fixed_monthly", amountCents: 7690 }],
    ]);
    expect(components("mei", "2026-06-30")).toEqual([
      ["DAS", { kind: "fixed_monthly", amountCents: 8205 }],
    ]);
    expect(components("lucro_presumido", "2026-06-30")).toEqual([
      ["PIS", { kind: "percent_of_revenue", rateBp: 65 }],
      ["COFINS", { kind: "percent_of_revenue", rateBp: 300 }],
      ["IRPJ", { kind: "presumed_profit", presumptionBp: 800, rateBp: 1500 }],
      ["CSLL", { kind: "presumed_profit", presumptionBp: 1200, rateBp: 900 }],
    ]);
    expect(components("lucro_real", "2026-06-30")).toEqual([
      ["PIS e COFINS (não cumulativos)", { kind: "revenue_minus_credits", rateBp: 925 }],
    ]);
  });

  it("MEI não tem regra em 2027: o mês vira 'sem regra', nunca zero", async () => {
    const rules = await repo().loadRules(a.tenantId);
    expect(ruleAt(rules, "mei", "2027-01-31")).toHaveLength(0);
    const estimate = estimateTax({
      enabled: true,
      month: "2027-01",
      revenueCents: 1_000_000,
      settings: [{ validFrom: "2026-01-01", regime: "mei", params: {} }],
      rules,
    });
    expect(estimate).toMatchObject({
      ok: false,
      error: { code: "TaxRuleNotFound", regime: "mei", month: "2027-01" },
    });
  });

  it("vigências do mesmo regime não se sobrepõem", async () => {
    const overlaps = await db.admin.query(
      `select a.regime, a.valid_from as a_from, b.valid_from as b_from
         from tax_rules a join tax_rules b
           on a.regime = b.regime and a.id < b.id
          and daterange(a.valid_from, coalesce(a.valid_to, 'infinity'), '[]')
           && daterange(b.valid_from, coalesce(b.valid_to, 'infinity'), '[]')`,
    );
    expect(overlaps.rows).toEqual([]);
  });

  it("o app não insere, altera nem apaga em tax_rules (RF39.R4)", async () => {
    const outcomes = await asTenant(db.app, a.tenantId, async (client) => [
      await attempt(
        client,
        `insert into tax_rules (id, regime, valid_from, components) values ($1, 'mei', '2040-01-01', '[]')`,
        [uuidv7()],
      ),
      await attempt(client, `update tax_rules set valid_to = '2030-01-01' where regime = 'mei'`),
      await attempt(client, "delete from tax_rules"),
    ]);
    expect(outcomes).toEqual([{ error: "42501" }, { error: "42501" }, { error: "42501" }]);
  });
});

describe("TaxRepo: histórico de configuração e RBT12 da empresa (RF39.R3)", () => {
  const month = "2026-11";

  /** Receita ou despesa direta pela conexão admin, com `tenant_id` explícito. */
  async function addEntry(
    t: TenantFixture,
    e: {
      type?: "revenue" | "expense";
      on: string;
      amount: number;
      unit?: string;
      category?: string | null;
      deleted?: boolean;
    },
  ): Promise<void> {
    const type = e.type ?? "revenue";
    await db.admin.query(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, fee_cents, net_cents, category_id, sales_channel_id, created_by,
         deleted_at, deleted_by, restorable_until)
       values ($1, $2, $3, $4, $5, $5, 'Lançamento', $6, 0, $6, $7, $8, $9,
         case when $10 then now() end, case when $10 then $9::uuid end,
         case when $10 then current_date + 30 end)`,
      [
        uuidv7(),
        t.tenantId,
        e.unit ?? t.unitId,
        type,
        e.on,
        e.amount,
        e.category ?? null,
        type === "revenue" ? t.salesChannelId : null,
        t.userId,
        e.deleted ?? false,
      ],
    );
  }

  async function newUnit(t: TenantFixture): Promise<string> {
    const id = uuidv7();
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
      id,
      t.tenantId,
    ]);
    return id;
  }

  const history = (tenantId: string, target = tenantId, m = month) =>
    withTenant(createDatabase(db.app), tenantId, (tx) =>
      repo().companyRevenueHistory(tx, target, m),
    );

  it("loadSettingsHistory devolve todas as linhas, inclusive desligadas e 'não sei'", async () => {
    const t = await createTenant(db.admin, "Histórico de configuração");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    const insert = (validFrom: string, enabled: boolean, regime: string, params: object) =>
      db.admin.query(
        `insert into tax_settings (id, tenant_id, valid_from, enabled, regime, params, created_by)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [uuidv7(), t.tenantId, validFrom, enabled, regime, params, t.userId],
      );
    await insert("2027-01-01", false, "lucro_presumido", {});
    await insert("2026-01-01", true, "simples_nacional", { rbt12Cents: 24_000_000 });
    await insert("2026-06-01", false, "not_sure", {});
    expect(await repo().loadSettingsHistory(t.tenantId)).toEqual([
      {
        validFrom: "2026-01-01",
        enabled: true,
        regime: "simples_nacional",
        params: { rbt12Cents: 24_000_000 },
      },
      { validFrom: "2026-06-01", enabled: false, regime: "not_sure", params: {} },
      { validFrom: "2027-01-01", enabled: false, regime: "lucro_presumido", params: {} },
    ]);
    // loadSettings continua só com os regimes calculáveis e diz onde o "não sei" começa.
    const view = await repo().loadSettings(t.tenantId);
    expect(view.periods.map((p) => p.regime)).toEqual(["simples_nacional", "lucro_presumido"]);
    expect(view.undecidedFrom).toEqual(["2026-06-01"]);
  });

  it("companyRevenueHistory soma 12 meses anteriores, todas as unidades, sem lixeira", async () => {
    const t = await createTenant(db.admin, "RBT12 completo");
    const second = await newUnit(t);
    // Janela de 2026-11: de 2025-11-01 a 2026-10-31.
    await addEntry(t, { on: "2025-11-01", amount: 1000 });
    await addEntry(t, { on: "2026-10-31", amount: 2000 });
    await addEntry(t, { on: "2026-03-10", amount: 3000, unit: second });
    // Fora: dia anterior à janela, o próprio mês, mês seguinte, despesa e lixeira.
    await addEntry(t, { on: "2025-10-31", amount: 9999 });
    await addEntry(t, { on: "2026-11-01", amount: 8888 });
    await addEntry(t, { on: "2026-12-01", amount: 7777 });
    await addEntry(t, { type: "expense", on: "2026-05-05", amount: 6666 });
    await addEntry(t, { on: "2026-05-06", amount: 5555, deleted: true });
    expect(await history(t.tenantId)).toEqual({ historyCents: 6000, historyComplete: true });
  });

  it("historyComplete falso quando a 1ª receita é posterior a M−12", async () => {
    const t = await createTenant(db.admin, "RBT12 incompleto");
    await addEntry(t, { on: "2025-11-01", amount: 1000 }); // exatamente o 1º dia de M−12
    await addEntry(t, { on: "2026-04-01", amount: 2000 });
    // Receita antiga na lixeira não completa o histórico; despesa antiga também não.
    await addEntry(t, { on: "2020-01-15", amount: 4000, deleted: true });
    await addEntry(t, { type: "expense", on: "2020-02-15", amount: 4000 });
    expect(await history(t.tenantId)).toEqual({ historyCents: 3000, historyComplete: false });
    // Um mês antes (M = 2026-10) a janela começa em 2025-10-01 e a 1ª receita é posterior.
    expect(await history(t.tenantId, t.tenantId, "2026-10")).toEqual({
      historyCents: 3000,
      historyComplete: false,
    });
  });

  it("sem nenhuma receita: zero e histórico incompleto", async () => {
    const t = await createTenant(db.admin, "Sem receita");
    expect(await history(t.tenantId)).toEqual({ historyCents: 0, historyComplete: false });
  });

  it("recusa mês fora do formato AAAA-MM", async () => {
    await expect(history(a.tenantId, a.tenantId, "2026-13")).rejects.toThrow();
    await expect(history(a.tenantId, a.tenantId, "11/2026")).rejects.toThrow();
  });

  it("duas empresas: o histórico de uma não vê o da outra", async () => {
    const x = await createTenant(db.admin, "Empresa X");
    const y = await createTenant(db.admin, "Empresa Y");
    await addEntry(x, { on: "2025-09-01", amount: 1000 });
    await addEntry(x, { on: "2026-01-10", amount: 2000 });
    await addEntry(y, { on: "2026-02-10", amount: 50_000 });
    expect(await history(x.tenantId)).toEqual({ historyCents: 2000, historyComplete: true });
    expect(await history(y.tenantId)).toEqual({ historyCents: 50_000, historyComplete: false });
    // Dentro da transação de X, pedir o id de Y não devolve nada (RLS e filtro de tenant).
    expect(await history(x.tenantId, y.tenantId)).toEqual({
      historyCents: 0,
      historyComplete: false,
    });
  });

  it("saveSettings recusa ativar Simples sem rbt12 com histórico incompleto", async () => {
    const t = await createTenant(db.admin, "Simples sem RBT12");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    const result = await repo().saveSettings(t.tenantId, t.userId, {
      validFrom: "2026-11-01",
      enabled: true,
      regime: "simples_nacional",
      params: {},
      historyComplete: false,
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "TaxSettingsInvalid", reason: "params_missing", missing: ["rbt12Cents"] },
    });
    const rows = await db.admin.query(
      "select count(*)::int as n from tax_settings where tenant_id = $1",
      [t.tenantId],
    );
    expect(rows.rows[0].n).toBe(0);
    const audit = await db.admin.query(
      "select count(*)::int as n from audit_log where tenant_id = $1 and action = 'tax_settings_changed'",
      [t.tenantId],
    );
    expect(audit.rows[0].n).toBe(0);
  });
});

describe("TaxRepo.saveSettings: o Simples com histórico completo dispensa o RBT12 informado", () => {
  it("aceita ativar Simples sem rbt12 quando o histórico está completo (RF39.CA04)", async () => {
    const t = await createTenant(db.admin, "Simples com histórico");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    const result = await repo().saveSettings(t.tenantId, t.userId, {
      validFrom: "2026-11-01",
      enabled: true,
      regime: "simples_nacional",
      params: {},
      historyComplete: true,
    });
    expect(result).toEqual({ ok: true, value: true });
    expect((await repo().loadSettings(t.tenantId)).periods).toHaveLength(1);
  });
});

describe("TaxRepo: leituras na transação de quem chama (loadSettingsIn, loadRulesIn)", () => {
  it("devolvem o mesmo que loadSettings e loadRules, sob o RLS da empresa", async () => {
    const database = createDatabase(db.app);
    const inside = await withTenant(database, a.tenantId, async (tx) => ({
      settings: await repo().loadSettingsIn(tx, a.tenantId),
      rules: await repo().loadRulesIn(tx),
    }));
    expect(inside.settings).toEqual(await repo().loadSettings(a.tenantId));
    expect(inside.rules).toEqual(await repo().loadRules(a.tenantId));
    expect(inside.rules.length).toBeGreaterThan(0);
    // Outra empresa na mesma transação: a RLS não devolve a configuração dela.
    const foreign = await withTenant(database, b.tenantId, (tx) =>
      repo().loadSettingsIn(tx, a.tenantId),
    );
    expect(foreign).toEqual({ enabled: false, periods: [], undecidedFrom: [] });
  });
});

describe("TaxRepo.launchedTaxByMonth: imposto já lançado pelo dono (RF39.R6)", () => {
  const tx = <T>(tenantId: string, fn: (tx: Transaction) => Promise<T>) =>
    withTenant(createDatabase(db.app), tenantId, fn);
  const launched = (
    tenantId: string,
    scope: ReportScope,
    period: Period = { from: "2026-08-01", to: "2026-10-31" },
  ) => tx(tenantId, (t) => repo().launchedTaxByMonth(t, scope, period));
  const ALL = { unitIds: "all", canSeePayroll: true } as const;

  async function category(c: {
    tenantId: string | null;
    name: string;
    parentId?: string | null;
    sensitive?: boolean;
    kind?: string;
    group?: string;
  }): Promise<string> {
    const id = uuidv7();
    await db.admin.query(
      `insert into categories (id, tenant_id, name, kind, nature, dre_group, is_sensitive, parent_id)
       values ($1, $2, $3, $4, null, $5, $6, $7)`,
      [
        id,
        c.tenantId,
        c.name,
        c.kind ?? "deduction",
        c.group ?? "deducoes",
        c.sensitive ?? false,
        c.parentId ?? null,
      ],
    );
    return id;
  }

  async function expense(
    t: TenantFixture,
    on: string,
    amount: number,
    categoryId: string | null,
    opts: { unit?: string; deleted?: boolean } = {},
  ): Promise<void> {
    await db.admin.query(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, fee_cents, net_cents, category_id, created_by,
         deleted_at, deleted_by, restorable_until)
       values ($1, $2, $3, 'expense', $4, $4, 'Despesa', $5, 0, $5, $6, $7,
         case when $8 then now() end, case when $8 then $7::uuid end,
         case when $8 then current_date + 30 end)`,
      [
        uuidv7(),
        t.tenantId,
        opts.unit ?? t.unitId,
        on,
        amount,
        categoryId,
        t.userId,
        opts.deleted ?? false,
      ],
    );
  }

  let systemId: string;
  let x: TenantFixture;
  let y: TenantFixture;
  let xSecondUnit: string;

  beforeAll(async () => {
    const found = await db.admin.query<{ id: string }>(
      "select id from categories where tenant_id is null and parent_id is null and name = $1",
      [LAUNCHED_TAX_CATEGORY_NAME],
    );
    systemId =
      found.rows[0]?.id ?? (await category({ tenantId: null, name: LAUNCHED_TAX_CATEGORY_NAME }));
    x = await createTenant(db.admin, "Imposto lançado X");
    y = await createTenant(db.admin, "Imposto lançado Y");
    xSecondUnit = uuidv7();
    await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Filial')", [
      xSecondUnit,
      x.tenantId,
    ]);

    const own = await category({ tenantId: x.tenantId, name: "ISS do mês", parentId: systemId });
    const sensitive = await category({
      tenantId: x.tenantId,
      name: "Imposto sigiloso",
      parentId: systemId,
      sensitive: true,
    });
    const card = await category({ tenantId: x.tenantId, name: "Taxas de cartão X" });
    const investment = await category({
      tenantId: x.tenantId,
      name: "Reforma X",
      kind: "investment",
      group: "outras",
    });
    // Agosto: nada. Setembro: sistema 1000 + subcategoria 500 + outra unidade 300.
    await expense(x, "2026-09-10", 1000, systemId);
    await expense(x, "2026-09-11", 500, own);
    await expense(x, "2026-09-12", 300, own, { unit: xSecondUnit });
    // Outubro: sensível 700 e subcategoria 200.
    await expense(x, "2026-10-05", 700, sensitive);
    await expense(x, "2026-10-06", 200, own);
    // Fora do balde: outra dedução, investimento, sem categoria, lixeira, mês fora da janela.
    await expense(x, "2026-09-13", 4000, card);
    await expense(x, "2026-09-14", 5000, investment);
    await expense(x, "2026-09-15", 6000, null);
    await expense(x, "2026-09-16", 7000, systemId, { deleted: true });
    await expense(x, "2026-11-02", 8000, systemId);
    // Empresa Y: mesmo balde do sistema, valores próprios.
    await expense(y, "2026-09-10", 90_000, systemId);
  }, 60_000);

  it("inclui subcategoria do dono e exclui outra dedução", async () => {
    const rows = await launched(x.tenantId, ALL);
    expect(rows).toEqual([
      { month: "2026-08", amountCents: 0 },
      { month: "2026-09", amountCents: 1800 },
      { month: "2026-10", amountCents: 900 },
    ]);
  });

  it("respeita o recorte de unidades e a lista vazia", async () => {
    expect(
      (await launched(x.tenantId, { unitIds: [x.unitId], canSeePayroll: true })).map(
        (r) => r.amountCents,
      ),
    ).toEqual([0, 1500, 900]);
    expect(
      (await launched(x.tenantId, { unitIds: [xSecondUnit], canSeePayroll: true })).map(
        (r) => r.amountCents,
      ),
    ).toEqual([0, 300, 0]);
    expect(
      (await launched(x.tenantId, { unitIds: [], canSeePayroll: true })).map((r) => r.amountCents),
    ).toEqual([0, 0, 0]);
  });

  it("sem VER_FOLHA a dedução sensível não soma no balde do imposto lançado", async () => {
    const rows = await launched(x.tenantId, { unitIds: "all", canSeePayroll: false });
    expect(rows.map((r) => r.amountCents)).toEqual([0, 1800, 200]);
  });

  it("período que corta o mês soma só os dias dentro, com os dois limites incluídos", async () => {
    // Setembro: o lançamento do dia 10 (1000) fica fora; os dias 11 (500) e 12 (300) entram.
    // Outubro: o dia 5 (700, sensível, o dono vê) entra; o dia 6 (200) fica fora.
    const rows = await launched(x.tenantId, ALL, { from: "2026-09-11", to: "2026-10-05" });
    expect(rows).toEqual([
      { month: "2026-09", amountCents: 800 },
      { month: "2026-10", amountCents: 700 },
    ]);
  });

  it("duas empresas: cada uma soma só o que é dela", async () => {
    expect((await launched(y.tenantId, ALL)).map((r) => r.amountCents)).toEqual([0, 90_000, 0]);
    expect((await launched(x.tenantId, ALL)).map((r) => r.amountCents)).toEqual([0, 1800, 900]);
    // Unidade de X pedida por Y: nada.
    expect(
      (await launched(y.tenantId, { unitIds: [x.unitId], canSeePayroll: true })).map(
        (r) => r.amountCents,
      ),
    ).toEqual([0, 0, 0]);
  });
});

describe("TaxRepo.saveSettings: linha legada do cadastro, mês anterior e corrida (F12, I1, C1)", () => {
  const input = (validFrom: string, over: Record<string, unknown> = {}) => ({
    validFrom,
    enabled: true,
    regime: "lucro_presumido" as const,
    params: {},
    historyComplete: true,
    ...over,
  });
  const rowsOf = async (tenantId: string) =>
    (
      await db.admin.query(
        "select valid_from::text as valid_from, enabled, regime from tax_settings where tenant_id = $1 order by valid_from",
        [tenantId],
      )
    ).rows;
  const auditOf = async (tenantId: string) =>
    (
      await db.admin.query(
        "select metadata from audit_log where tenant_id = $1 and action = 'tax_settings_changed' order by created_at",
        [tenantId],
      )
    ).rows;
  async function legacyTenant(name: string) {
    const t = await createTenant(db.admin, name);
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    // Linha do autocadastro antigo: desligada, com a data completa do cadastro (dia 14).
    await db.admin.query(
      `insert into tax_settings (id, tenant_id, valid_from, enabled, regime, params, created_by)
       values ($1, $2, '2026-12-14', false, 'simples_nacional', '{}'::jsonb, $3)`,
      [uuidv7(), t.tenantId, t.userId],
    );
    return t;
  }

  it("ligar no dia 1 do mês da linha legada a re-chaveia: uma linha só, ligada, e o antes na auditoria", async () => {
    const t = await legacyTenant("Legado re-chaveado");
    const result = await repo().saveSettings(
      t.tenantId,
      t.userId,
      input("2026-12-01", { regime: "simples_nacional", params: { rbt12Cents: 100 } }),
    );
    expect(result).toEqual({ ok: true, value: true });
    expect(await rowsOf(t.tenantId)).toEqual([
      { valid_from: "2026-12-01", enabled: true, regime: "simples_nacional" },
    ]);
    expect((await repo().loadSettings(t.tenantId)).enabled).toBe(true);
    const [audit] = await auditOf(t.tenantId);
    expect(audit?.metadata).toMatchObject({
      validFrom: "2026-12-01",
      previousValidFrom: "2026-12-14",
      before: { enabled: false, regime: "simples_nacional", params: {} },
      after: { enabled: true, regime: "simples_nacional", params: { rbt12Cents: 100 } },
    });
  });

  it("não re-chaveia linha de outro mês nem de outra empresa", async () => {
    const t = await legacyTenant("Legado outro mês");
    const other = await legacyTenant("Legado vizinho");
    const result = await repo().saveSettings(t.tenantId, t.userId, input("2027-01-01"));
    expect(result).toEqual({ ok: true, value: true });
    expect((await rowsOf(t.tenantId)).map((row) => row.valid_from)).toEqual([
      "2026-12-14",
      "2027-01-01",
    ]);
    expect((await rowsOf(other.tenantId)).map((row) => row.valid_from)).toEqual(["2026-12-14"]);
  });

  it("mês anterior ao da linha mais recente: valid_from_invalid, nada gravado nem auditado", async () => {
    const t = await legacyTenant("Mês anterior");
    expect((await repo().saveSettings(t.tenantId, t.userId, input("2027-03-01"))).ok).toBe(true);
    const before = await rowsOf(t.tenantId);
    const auditBefore = (await auditOf(t.tenantId)).length;
    const result = await repo().saveSettings(
      t.tenantId,
      t.userId,
      input("2026-12-01", { enabled: false }),
    );
    expect(result).toEqual({
      ok: false,
      error: { code: "TaxSettingsInvalid", reason: "valid_from_invalid" },
    });
    expect(await rowsOf(t.tenantId)).toEqual(before);
    expect((await auditOf(t.tenantId)).length).toBe(auditBefore);
  });

  it("mês da linha mais recente é aceito (atualiza a mesma linha)", async () => {
    const t = await legacyTenant("Mesmo mês");
    expect((await repo().saveSettings(t.tenantId, t.userId, input("2027-03-01"))).ok).toBe(true);
    const result = await repo().saveSettings(
      t.tenantId,
      t.userId,
      input("2027-03-01", { enabled: false }),
    );
    expect(result).toEqual({ ok: true, value: true });
    expect((await rowsOf(t.tenantId)).at(-1)).toMatchObject({
      valid_from: "2027-03-01",
      enabled: false,
    });
  });

  it("corrida determinística: linha da mesma vigência sem commit numa conexão; o save espera, termina ok e vale o valor dele", async () => {
    const t = await createTenant(db.admin, "Corrida");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    const other = await db.admin.connect();
    try {
      await other.query("begin");
      await other.query(
        `insert into tax_settings (id, tenant_id, valid_from, enabled, regime, params, created_by)
         values ($1, $2, '2027-01-01', true, 'mei', '{}'::jsonb, $3)`,
        [uuidv7(), t.tenantId, t.userId],
      );
      // O save não enxerga a linha sem commit: o insert dele bate na chave única e espera.
      let finished = false;
      const saving = repo()
        .saveSettings(t.tenantId, t.userId, input("2027-01-01", { enabled: false }))
        .finally(() => {
          finished = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      await other.query("commit");
      expect(await saving).toEqual({ ok: true, value: true });
    } finally {
      other.release();
    }
    expect(await rowsOf(t.tenantId)).toEqual([
      { valid_from: "2027-01-01", enabled: false, regime: "lucro_presumido" },
    ]);
  });

  it("corrigir período antigo com o mesmo enabled passa e altera só aquela linha (RF39: altera a qualquer momento)", async () => {
    const t = await createTenant(db.admin, "Correção antiga");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    expect((await repo().saveSettings(t.tenantId, t.userId, input("2026-12-01"))).ok).toBe(true);
    expect((await repo().saveSettings(t.tenantId, t.userId, input("2027-03-01"))).ok).toBe(true);
    const result = await repo().saveSettings(
      t.tenantId,
      t.userId,
      input("2026-12-01", { regime: "lucro_real", params: { creditsCents: 500 } }),
    );
    expect(result).toEqual({ ok: true, value: true });
    expect(await rowsOf(t.tenantId)).toEqual([
      { valid_from: "2026-12-01", enabled: true, regime: "lucro_real" },
      { valid_from: "2027-03-01", enabled: true, regime: "lucro_presumido" },
    ]);
    expect((await auditOf(t.tenantId)).at(-1)?.metadata).toEqual({
      validFrom: "2026-12-01",
      before: { enabled: true, regime: "lucro_presumido", params: {} },
      after: { enabled: true, regime: "lucro_real", params: { creditsCents: 500 } },
    });
  });

  it("ligar com mês anterior ao da linha mais recente desligada também é recusado, sem gravar nem auditar", async () => {
    const t = await createTenant(db.admin, "Ligar no passado");
    await db.admin.query("delete from tax_settings where tenant_id = $1", [t.tenantId]);
    expect((await repo().saveSettings(t.tenantId, t.userId, input("2026-12-01"))).ok).toBe(true);
    expect(
      (await repo().saveSettings(t.tenantId, t.userId, input("2027-03-01", { enabled: false }))).ok,
    ).toBe(true);
    const rows = await rowsOf(t.tenantId);
    const audits = (await auditOf(t.tenantId)).length;
    const result = await repo().saveSettings(t.tenantId, t.userId, input("2027-01-01"));
    expect(result).toEqual({
      ok: false,
      error: { code: "TaxSettingsInvalid", reason: "valid_from_invalid" },
    });
    expect(await rowsOf(t.tenantId)).toEqual(rows);
    expect((await auditOf(t.tenantId)).length).toBe(audits);
  });
});
