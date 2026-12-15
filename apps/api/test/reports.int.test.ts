import { computeIndicators, type PeriodSums } from "@app/core";
import {
  type BreakdownReport,
  breakdownReportSchema,
  type DashboardSummary,
  type DreReport,
  dashboardSummarySchema,
  dreReportSchema,
  type MonthlyReport,
  monthlyReportSchema,
} from "@app/core/contracts";
import { uuidv7 } from "@app/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type DashboardReference,
  seedDashboardReference,
} from "../../../packages/db/test/report-fixtures";
import { type AuthHarness, startAuthHarness } from "./support/auth-harness";

// Rotas de relatório do dashboard (F4, RF27) sobre o seed de referência do T6/T7. A matriz
// papel × rota fica em `entries-panel.int.test.ts` (ROUTE_MATRIX); aqui ficam os critérios de
// aceite, o isolamento entre empresas e o recorte por unidade.

const PASSWORD = "senhaForte1";
const CTX = "__Secure-fr_ctx";
const OCTOBER = "from=2026-10-01&to=2026-10-31";

let h: AuthHarness;
let ref: DashboardReference;
let ipCounter = 0;
const nextIp = () => `10.9.${Math.floor(ipCounter / 250)}.${++ipCounter % 250}`;
const admin = (sql: string, params: unknown[] = []) => h.db.admin.query(sql, params);

interface Who {
  session: string;
  ctx: string;
}
let owner: Who;
let manager: Who; // VER_FOLHA, só a unidade A1, seletor na A1
let managerAll: Who; // VER_FOLHA, só a unidade A1, seletor em "todas"
let managerNoPayroll: Who; // sem VER_FOLHA, só a unidade A1
let accountant: Who;
let ownerB: Who;

async function addUser(): Promise<{ userId: string; email: string }> {
  const user = await h.createUser({ password: PASSWORD });
  await admin("update memberships set status = 'deactivated' where user_id = $1", [user.userId]);
  return user;
}

async function addMembership(
  userId: string,
  tenantId: string,
  options: { role: string; unitIds?: string[]; permissions?: string[] },
): Promise<void> {
  const id = uuidv7();
  await admin(
    `insert into memberships (id, tenant_id, user_id, role, all_units, panel_access, permissions)
     values ($1, $2, $3, $4, $5, true, $6::jsonb)`,
    [
      id,
      tenantId,
      userId,
      options.role,
      options.unitIds === undefined,
      JSON.stringify(options.permissions ?? []),
    ],
  );
  for (const unitId of options.unitIds ?? []) {
    await admin(
      "insert into membership_units (id, tenant_id, membership_id, unit_id) values ($1, $2, $3, $4)",
      [uuidv7(), tenantId, id, unitId],
    );
  }
}

async function open(
  user: { userId: string; email: string },
  tenantId: string,
  unit: string,
): Promise<Who> {
  const response = await h.post(
    "/api/auth/sign-in/email",
    { email: user.email, password: PASSWORD },
    undefined,
    nextIp(),
  );
  expect(response.statusCode).toBe(200);
  return { session: h.sessionCookie(response), ctx: `${tenantId}.${unit}` };
}

function get(who: Who, url: string) {
  return h.app.inject({
    method: "GET",
    url,
    remoteAddress: nextIp(),
    headers: {
      origin: h.origin,
      "user-agent": "vitest",
      cookie: `${who.session}; ${CTX}=${who.ctx}`,
      "x-context": who.ctx,
    },
  });
}

/** A resposta tem de ser idêntica ao contrato: nada além do que ele declara. */
async function summaryOf(who: Who, query: string): Promise<DashboardSummary> {
  const response = await get(who, `/api/reports/summary?${query}`);
  expect(response.statusCode).toBe(200);
  const parsed = dashboardSummarySchema.parse(response.json());
  expect(response.json()).toEqual(parsed);
  return parsed;
}

async function breakdownOf(who: Who, query: string): Promise<BreakdownReport> {
  const response = await get(who, `/api/reports/breakdown?${query}`);
  expect(response.statusCode).toBe(200);
  const parsed = breakdownReportSchema.parse(response.json());
  expect(response.json()).toEqual(parsed);
  return parsed;
}

async function monthlyOf(who: Who, query: string): Promise<MonthlyReport> {
  const response = await get(who, `/api/reports/monthly?${query}`);
  expect(response.statusCode).toBe(200);
  const parsed = monthlyReportSchema.parse(response.json());
  expect(response.json()).toEqual(parsed);
  return parsed;
}

beforeAll(async () => {
  h = await startAuthHarness();
  ref = await seedDashboardReference(h.db.admin);
  const { tenantA, tenantB, unitA1 } = ref;

  const ownerUser = await addUser();
  await addMembership(ownerUser.userId, tenantA, { role: "owner" });
  const managerUser = await addUser();
  await addMembership(managerUser.userId, tenantA, {
    role: "manager",
    unitIds: [unitA1],
    permissions: ["VER_FOLHA"],
  });
  const noPayrollUser = await addUser();
  await addMembership(noPayrollUser.userId, tenantA, { role: "manager", unitIds: [unitA1] });
  const accountantUser = await addUser();
  await addMembership(accountantUser.userId, tenantA, { role: "accountant" });
  const bOwnerUser = await addUser();
  await addMembership(bOwnerUser.userId, tenantB, { role: "owner" });

  owner = await open(ownerUser, tenantA, "all");
  manager = await open(managerUser, tenantA, unitA1);
  managerAll = await open(managerUser, tenantA, "all");
  managerNoPayroll = await open(noPayrollUser, tenantA, unitA1);
  accountant = await open(accountantUser, tenantA, "all");
  ownerB = await open(bOwnerUser, tenantB, "all");
});

afterAll(async () => {
  await h?.stop();
});

/** Cada teste começa com a opção de imposto desligada nas duas empresas (RF39.CA01). */
afterEach(async () => {
  await admin("delete from tax_settings where tenant_id in ($1, $2)", [ref.tenantA, ref.tenantB]);
});

interface TaxRow {
  validFrom: string;
  regime: string;
  enabled?: boolean;
  params?: Record<string, number>;
}

/** Troca a configuração de imposto da empresa (conexão admin, `tenant_id` explícito). */
async function setTax(tenantId: string, rows: TaxRow[]): Promise<void> {
  await admin("delete from tax_settings where tenant_id = $1", [tenantId]);
  for (const row of rows) {
    await admin(
      `insert into tax_settings (id, tenant_id, valid_from, enabled, regime, params)
       values ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        uuidv7(),
        tenantId,
        row.validFrom,
        row.enabled ?? true,
        row.regime,
        JSON.stringify(row.params ?? {}),
      ],
    );
  }
}

/** Os indicadores esperados de `computeIndicators(sums)` no formato da rota, sem variação. */
function expectedValues(sums: PeriodSums) {
  const i = computeIndicators(sums);
  return {
    grossRevenue: i.grossRevenueCents,
    deductions: i.deductionsCents,
    netRevenue: i.netRevenueCents,
    operatingExpenses: i.operatingExpensesCents,
    result: i.resultCents,
    investments: i.investmentsCents,
    margin: i.marginPermille,
    cmvRatio: i.cmvRatioPermille,
    payrollRatio: i.payrollRatioPermille,
    averageTicket: i.averageTicketCents,
    breakEven: i.breakEvenCents,
  };
}

describe("CA01: o summary bate com as contas do domínio", () => {
  it("outubro da unidade A1: cada indicador é o de computeIndicators(expected)", async () => {
    const summary = await summaryOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&compare=none`);
    const values = Object.fromEntries(
      Object.entries(summary.indicators).map(([name, item]) => [name, item.value]),
    );
    expect(values).toEqual(expectedValues(ref.expected));
    expect(summary.ticketCoveragePermille).toBe(
      computeIndicators(ref.expected).ticketCoveragePermille,
    );
    expect(summary.isEmpty).toBe(false);
    expect(summary.comparison).toBeNull();
    expect(summary.period).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    // Contas à mão (seed): bruta 1150000, deduções 37500 + 20000, resultado 401500.
    expect(summary.indicators.result.value).toBe(401_500);
    expect(summary.indicators.deductions.value).toBe(57_500);
    // Sem comparação: nada de valor anterior nem variação.
    expect(summary.indicators.grossRevenue).toEqual({
      value: 1_150_000,
      previous: null,
      changePermille: null,
      direction: null,
    });
  });

  it("com comparação, o período anterior sai da mesma transação e traz a variação", async () => {
    const summary = await summaryOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}`);
    expect(summary.comparison).toEqual({
      kind: "previous_period",
      // Mesmo número de dias (31), imediatamente antes.
      period: { from: "2026-08-31", to: "2026-09-30" },
    });
    // Setembro em A1: receita 10000.
    expect(summary.indicators.grossRevenue.previous).toBe(10_000);
    expect(summary.indicators.grossRevenue.direction).toBe("up");
  });

  it("a série mensal completa seis meses e fecha com o resultado do summary", async () => {
    const monthly = await monthlyOf(owner, `to=2026-10-31&unitIds=${ref.unitA1}`);
    expect(monthly.months.map((month) => month.month)).toEqual([
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
    ]);
    const october = monthly.months[5];
    expect(october).toEqual({
      month: "2026-10",
      revenueCents: 1_150_000,
      expenseCents: 37_500 + 20_000 + 691_000,
      resultCents: 401_500,
    });
    expect(monthly.months[0]).toEqual({
      month: "2026-05",
      revenueCents: 0,
      expenseCents: 0,
      resultCents: 0,
    });
  });
});

describe("CA03: investimento fica fora do resultado", () => {
  it("aparece em investments e não muda o resultado", async () => {
    const summary = await summaryOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&compare=none`);
    expect(summary.indicators.investments.value).toBe(320_000);
    const { grossRevenue, deductions, operatingExpenses, result } = summary.indicators;
    expect(result.value).toBe(
      (grossRevenue.value as number) -
        (deductions.value as number) -
        (operatingExpenses.value as number),
    );
    const categories = await breakdownOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&by=category`);
    expect(categories.items.some((item) => item.label === "Reforma")).toBe(false);
  });
});

describe("CA04: período sem receita", () => {
  it("margem, CMV e ticket nulos, status 200", async () => {
    // 02 a 04/10: dedução, investimento e folha, nenhuma receita.
    const summary = await summaryOf(
      owner,
      `from=2026-10-02&to=2026-10-04&unitIds=${ref.unitA1}&compare=none`,
    );
    expect(summary.isEmpty).toBe(false);
    expect(summary.indicators.margin.value).toBeNull();
    expect(summary.indicators.cmvRatio.value).toBeNull();
    expect(summary.indicators.averageTicket.value).toBeNull();
    expect(summary.indicators.breakEven.value).toBeNull();
    expect(summary.indicators.grossRevenue.value).toBe(0);
  });

  it("período sem nenhum lançamento: isEmpty", async () => {
    const summary = await summaryOf(owner, "from=2025-01-01&to=2025-01-31");
    expect(summary.isEmpty).toBe(true);
  });
});

describe("CA02 e Review Focus 5: quem não vê a folha", () => {
  it("o summary não tem a chave payrollRatio; o gerente com VER_FOLHA e o contador têm", async () => {
    const query = `${OCTOBER}&unitIds=${ref.unitA1}`;
    expect("payrollRatio" in (await summaryOf(managerNoPayroll, query)).indicators).toBe(false);
    const raw = (await get(managerNoPayroll, `/api/reports/summary?${query}`)).body;
    expect(raw).not.toContain("payrollRatio");
    expect("payrollRatio" in (await summaryOf(manager, query)).indicators).toBe(true);
    expect("payrollRatio" in (await summaryOf(accountant, query)).indicators).toBe(true);
    expect("payrollRatio" in (await summaryOf(owner, query)).indicators).toBe(true);
  });

  it("os totais incluem a folha para todos (DD-41)", async () => {
    const query = `${OCTOBER}&unitIds=${ref.unitA1}&compare=none`;
    const restricted = await summaryOf(managerNoPayroll, query);
    const full = await summaryOf(owner, query);
    expect(restricted.indicators.operatingExpenses).toEqual(full.indicators.operatingExpenses);
    expect(restricted.indicators.result).toEqual(full.indicators.result);
  });

  it("o breakdown de categoria vira Pessoal (restrito), sem nome de categoria sensível", async () => {
    for (const month of [OCTOBER, "from=2026-09-01&to=2026-09-30"]) {
      const query = `${month}&unitIds=${ref.unitA1}&by=category`;
      const response = await get(managerNoPayroll, `/api/reports/breakdown?${query}`);
      expect(response.statusCode).toBe(200);
      const labels = (response.json() as BreakdownReport).items.map((item) => item.label);
      expect(labels, month).not.toContain("Pessoal");
      for (const name of ["Folha de pagamento", "Taxa sensível", "Categoria do outro tenant"]) {
        expect(response.body, `${month} ${name}`).not.toContain(name);
      }
      if (month === OCTOBER) expect(labels).toContain("Pessoal (restrito)");
    }
    const october = await breakdownOf(
      managerNoPayroll,
      `${OCTOBER}&unitIds=${ref.unitA1}&by=category`,
    );
    expect(october.items.find((item) => item.key === "restricted")?.amountCents).toBe(250_000);
  });

  it("Review Focus 1: categoria que a junção não traz cai em restrito para quem não vê a folha", async () => {
    // Setembro/A1: despesa de 4000 com categoria de outro tenant (corrompida de propósito).
    const query = "from=2026-09-01&to=2026-09-30";
    const hidden = await breakdownOf(
      managerNoPayroll,
      `${query}&unitIds=${ref.unitA1}&by=category`,
    );
    expect(hidden.items.find((item) => item.key === "restricted")?.amountCents).toBe(4_000);
    const seen = await breakdownOf(owner, `${query}&unitIds=${ref.unitA1}&by=category`);
    expect(seen.items.some((item) => item.key === "restricted")).toBe(false);
    // Quem vê a folha lê o balde "Sem categoria", não o restrito.
    expect(seen.items.find((item) => item.key === "uncategorized")?.amountCents).toBe(4_000);
  });

  it("quem vê a folha lê o grupo Pessoal", async () => {
    const seen = await breakdownOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&by=category`);
    expect(seen.items.find((item) => item.label === "Pessoal")?.amountCents).toBe(250_000);
    expect(seen.items.some((item) => item.label === "Pessoal (restrito)")).toBe(false);
  });

  it("canal e forma de pagamento: nulo vira Não informada, e a soma bate com a receita", async () => {
    const payments = await breakdownOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&by=payment_method`);
    expect(payments.items).toEqual([
      { key: expect.any(String), label: "Pix", amountCents: 1_000_000, sharePermille: 870 },
      { key: "none", label: "Não informada", amountCents: 150_000, sharePermille: 130 },
    ]);
    expect(payments.totalCents).toBe(1_150_000);
    const channels = await breakdownOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&by=sales_channel`);
    expect(channels.items).toHaveLength(1);
    expect(channels.items[0]).toMatchObject({ label: "Salão", sharePermille: 1000 });
  });
});

describe("CA08: monthly e breakdown nunca levam estimatedTax", () => {
  it("mesmo com a estimativa ligada para a empresa, nenhuma das duas rotas a traz", async () => {
    await setTax(ref.tenantA, [{ validFrom: "2026-01-01", regime: "simples_nacional" }]);
    const urls = [
      "/api/reports/monthly?to=2026-10-31",
      `/api/reports/breakdown?${OCTOBER}&by=category`,
    ];
    for (const who of [owner, manager, accountant]) {
      for (const url of urls) {
        const response = await get(who, url);
        expect(response.statusCode, url).toBe(200);
        expect(response.body, url).not.toContain("estimatedTax");
      }
    }
  });
});

describe("Isolamento entre empresas (RNF02)", () => {
  it("o summary da empresa A não muda com lançamentos da empresa B", async () => {
    const before = await summaryOf(owner, OCTOBER);
    // Só a A: A1 (1150000) + A2 (50000), sem os 99999 da B.
    expect(before.indicators.grossRevenue.value).toBe(1_200_000);
    const [unit] = (await admin("select id from units where tenant_id = $1", [ref.tenantB])).rows;
    const [user] = (await admin("select id from users order by id limit 1")).rows;
    const [channel] = (
      await admin("select id from sales_channels where tenant_id = $1", [ref.tenantB])
    ).rows;
    await admin(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, net_cents, sales_channel_id, created_by)
       values ($1, $2, $3, 'revenue', '2026-10-12', '2026-10-12', 'B', 777777, 777777, $4, $5)`,
      [uuidv7(), ref.tenantB, unit.id, channel.id, user.id],
    );
    expect(await summaryOf(owner, OCTOBER)).toEqual(before);
    const b = await summaryOf(ownerB, OCTOBER);
    expect(b.indicators.grossRevenue.value).toBe(99_999 + 777_777);
  });

  it("unidade da empresa B em unitIds: o dono (todas as unidades) recebe zero, nunca o dado da B (RLS)", async () => {
    const [unit] = (await admin("select id from units where tenant_id = $1", [ref.tenantB])).rows;
    const summary = await summaryOf(owner, `${OCTOBER}&unitIds=${unit.id}&compare=none`);
    expect(summary.isEmpty).toBe(true);
    expect(summary.indicators.grossRevenue.value).toBe(0);
    // Quem tem unidades listadas recebe 403 para unidade de fora (teste de recorte abaixo).
    const manager403 = await get(manager, `/api/reports/summary?${OCTOBER}&unitIds=${unit.id}`);
    expect(manager403.statusCode).toBe(403);
  });
});

describe("Recorte por unidade (RF06.R5)", () => {
  it("Review Focus 4: gerente de uma unidade, sem unitIds, soma só a unidade dele e nunca a A2", async () => {
    const summary = await summaryOf(manager, `${OCTOBER}&compare=none`);
    expect(summary.indicators.grossRevenue.value).toBe(1_150_000);
    const monthly = await monthlyOf(manager, "to=2026-10-31");
    expect(monthly.months[5]?.revenueCents).toBe(1_150_000);
    const categories = await breakdownOf(manager, `${OCTOBER}&by=category`);
    // A2 tem insumos de 44000: o CMV de A1 é 309000 sem ele.
    expect(categories.items.find((item) => item.label === "CMV")?.amountCents).toBe(309_000);
  });

  it("Review Focus 4: o seletor em todas não existe para quem tem uma unidade só (context_invalid), sem dado", async () => {
    const response = await get(managerAll, `/api/reports/summary?${OCTOBER}`);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "context_invalid" });
  });

  it("unidade fora do acesso em unitIds: 403 forbidden nas três rotas", async () => {
    const outside = `unitIds=${ref.unitA2}`;
    for (const url of [
      `/api/reports/summary?${OCTOBER}&${outside}`,
      `/api/reports/monthly?to=2026-10-31&${outside}`,
      `/api/reports/breakdown?${OCTOBER}&${outside}&by=category`,
    ]) {
      const response = await get(manager, url);
      expect(response.statusCode, url).toBe(403);
      expect(response.json(), url).toEqual({ code: "forbidden" });
    }
  });

  it("dono pode escolher uma unidade e a lista de unidades prevalece sobre o seletor", async () => {
    const summary = await summaryOf(owner, `${OCTOBER}&unitIds=${ref.unitA2}&compare=none`);
    expect(summary.indicators.grossRevenue.value).toBe(50_000);
  });
});

describe("Query inválida", () => {
  it("período invertido: 400 invalid_request, sem dado", async () => {
    for (const url of [
      "/api/reports/summary?from=2026-10-31&to=2026-10-01",
      "/api/reports/breakdown?from=2026-10-31&to=2026-10-01&by=category",
      "/api/reports/summary?from=2024-01-01&to=2026-10-31",
      "/api/reports/monthly?to=2026-13-01",
    ]) {
      const response = await get(owner, url);
      expect(response.statusCode, url).toBe(400);
      expect(response.json(), url).toEqual({ code: "invalid_request" });
    }
  });
});

describe("unitIds repetido", () => {
  it("a mesma unidade duas vezes dá 200 e o mesmo resultado que uma", async () => {
    const once = await summaryOf(owner, `${OCTOBER}&unitIds=${ref.unitA1}&compare=none`);
    const twice = await summaryOf(
      owner,
      `${OCTOBER}&unitIds=${ref.unitA1}&unitIds=${ref.unitA1}&compare=none`,
    );
    expect(twice).toEqual(once);
    expect(twice.indicators.grossRevenue.value).toBe(1_150_000);
  });
});

describe("GET /api/reports/dre", () => {
  const dreUrl = (query: string) => `/api/reports/dre?${query}`;

  async function dreOf(who: Who, query: string): Promise<DreReport> {
    const response = await get(who, dreUrl(query));
    expect(response.statusCode).toBe(200);
    const parsed = dreReportSchema.parse(response.json());
    expect(response.json()).toEqual(parsed);
    return parsed;
  }

  const resultOf = (dre: DreReport) => dre.lines.find((line) => line.key === "result");

  it("Resultado da DRE == Resultado do summary (RF28.CA01), para dono, gerente sem VER_FOLHA e contador", async () => {
    const cases: [string, Who, string][] = [
      ["dono, todas", owner, ""],
      ["dono, A1", owner, `&unitIds=${ref.unitA1}`],
      ["gerente sem VER_FOLHA", managerNoPayroll, ""],
      ["contador", accountant, ""],
    ];
    for (const [name, who, unit] of cases) {
      const dre = await dreOf(who, `month=2026-10${unit}`);
      const summary = await summaryOf(who, `${OCTOBER}${unit}&compare=none`);
      expect(resultOf(dre)?.amountCents, name).toBe(summary.indicators.result.value);
      expect(dre.month).toBe("2026-10");
    }
    const dre = await dreOf(owner, `month=2026-10&unitIds=${ref.unitA1}`);
    expect(resultOf(dre)?.amountCents).toBe(401_500);
  });

  it("o mês anterior é o mês civil anterior (setembro tem receita de 10000 em A1)", async () => {
    const dre = await dreOf(owner, `month=2026-10&unitIds=${ref.unitA1}`);
    const gross = dre.lines.find((line) => line.key === "revenue");
    expect(gross?.amountCents).toBe(1_150_000);
    expect(gross?.previousAmountCents).toBe(10_000);
    expect((await dreOf(owner, "month=2026-10&detail=categories")).detail).toBe("categories");
  });

  it("gerente sem VER_FOLHA: corpo cru sem nomes de folha nem grupo Pessoal", async () => {
    for (const detail of ["groups", "categories"]) {
      for (const month of ["2026-10", "2026-09"]) {
        const response = await get(
          managerNoPayroll,
          dreUrl(`month=${month}&detail=${detail}&unitIds=${ref.unitA1}`),
        );
        expect(response.statusCode).toBe(200);
        for (const name of [
          "Folha de pagamento",
          "Taxa sensível",
          "Categoria do outro tenant",
          "payrollRatio",
          '"label":"Pessoal"',
          '"key":"pessoal"',
        ]) {
          expect(response.body, `${month} ${detail} ${name}`).not.toContain(name);
        }
        if (month === "2026-10") expect(response.body).toContain("Pessoal (restrito)");
      }
    }
  });

  it("quem vê a folha lê o grupo Pessoal", async () => {
    const response = await get(owner, dreUrl(`month=2026-10&unitIds=${ref.unitA1}`));
    expect(response.body).toContain('"label":"Pessoal"');
    expect(response.body).not.toContain("Pessoal (restrito)");
  });

  it("estimatedTax ausente com a opção de imposto desligada (RF39.CA01)", async () => {
    for (const who of [owner, manager, accountant, managerNoPayroll]) {
      const response = await get(who, dreUrl("month=2026-10"));
      expect(response.statusCode).toBe(200);
      expect("estimatedTax" in (response.json() as object)).toBe(false);
      expect(response.body).not.toContain("estimatedTax");
    }
  });

  it("unidade fora do acesso: 403 forbidden", async () => {
    const response = await get(manager, dreUrl(`month=2026-10&unitIds=${ref.unitA2}`));
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "forbidden" });
  });

  it("duas empresas: a B não vê nada da A e a A não muda com a B", async () => {
    const b = await dreOf(ownerB, "month=2026-10");
    expect(JSON.stringify(b)).not.toContain("Folha de pagamento");
    // B: 99999 do seed + 777777 inseridos no teste de isolamento.
    const bSummary = await summaryOf(ownerB, `${OCTOBER}&compare=none`);
    expect(resultOf(b)?.amountCents).toBe(bSummary.indicators.result.value);
    const bGross = b.lines.find((line) => line.key === "revenue");
    expect(bGross?.amountCents).toBe(99_999 + 777_777);
    const channelsOfA = (
      await admin("select id from sales_channels where tenant_id = $1", [ref.tenantA])
    ).rows.map((row) => row.id as string);
    for (const id of channelsOfA) expect(JSON.stringify(b)).not.toContain(id);
    const aSummary = await summaryOf(owner, `${OCTOBER}&compare=none`);
    expect(aSummary.indicators.grossRevenue.value).toBe(1_200_000);
    const a = await dreOf(owner, "month=2026-10");
    const summary = await summaryOf(owner, `${OCTOBER}&compare=none`);
    expect(resultOf(a)?.amountCents).toBe(summary.indicators.result.value);
    const [unit] = (await admin("select id from units where tenant_id = $1", [ref.tenantB])).rows;
    const foreign = await dreOf(owner, `month=2026-10&unitIds=${unit.id}`);
    expect(foreign.isEmpty).toBe(true);
  });

  it("month inválido ou ausente: 400 invalid_request", async () => {
    for (const query of [
      "month=2026-13",
      "month=2026-1",
      "month=0000-01",
      "month=",
      "",
      "month=2026-10&detail=x",
    ]) {
      const response = await get(owner, dreUrl(query));
      expect(response.statusCode, query).toBe(400);
      expect(response.json(), query).toEqual({ code: "invalid_request" });
    }
  });

  it("mês sem lançamento: isEmpty", async () => {
    expect((await dreOf(owner, "month=2025-01")).isEmpty).toBe(true);
  });
});

describe("GET /api/reports/dre: contas à mão do seed (A1, outubro/2026)", () => {
  const dreUrl = (query: string) => `/api/reports/dre?${query}`;
  const A1_OCTOBER = () => `month=2026-10&unitIds=${ref.unitA1}`;

  async function dreOf(who: Who, query: string): Promise<DreReport> {
    const response = await get(who, dreUrl(query));
    expect(response.statusCode).toBe(200);
    return dreReportSchema.parse(response.json());
  }
  const amountOf = (dre: DreReport, key: string) =>
    dre.lines.find((line) => line.key === key)?.amountCents;

  it("o dono reconcilia cada linha com as contas do seed", async () => {
    const dre = await dreOf(owner, A1_OCTOBER());
    expect(amountOf(dre, "revenue")).toBe(1_150_000);
    expect(amountOf(dre, "deductions")).toBe(57_500);
    expect(amountOf(dre, "cmv")).toBe(309_000);
    expect(amountOf(dre, "pessoal")).toBe(250_000);
    expect(amountOf(dre, "ocupacao")).toBe(120_000);
    expect(amountOf(dre, "other")).toBe(7_000);
    expect(amountOf(dre, "uncategorized")).toBe(5_000);
    expect(amountOf(dre, "investments")).toBe(320_000);
    expect(amountOf(dre, "result")).toBe(401_500);
  });

  it("gerente sem VER_FOLHA: a folha vira restricted de 250000", async () => {
    const dre = await dreOf(managerNoPayroll, A1_OCTOBER());
    expect(amountOf(dre, "restricted")).toBe(250_000);
    expect(amountOf(dre, "pessoal")).toBeUndefined();
    expect(amountOf(dre, "result")).toBe(401_500);
  });

  it("detail=categories: CMV tem filhos; em groups não há children", async () => {
    const detailed = await dreOf(owner, `${A1_OCTOBER()}&detail=categories`);
    const cmv = detailed.lines.find((line) => line.key === "cmv");
    const children = Object.fromEntries(
      (cmv?.children ?? []).map((child) => [child.label, child.amountCents]),
    );
    expect(children).toMatchObject({ Insumos: 300_000, "Insumo contratado": 9_000 });
    const grouped = await dreOf(owner, `${A1_OCTOBER()}&detail=groups`);
    // Receita (por canal) e deduções sempre abrem; os grupos de despesa só em categories.
    expect(grouped.lines.find((line) => line.key === "cmv")?.children).toBeUndefined();
  });

  it("virada de ano: janeiro/2027 traz dezembro/2026 em previousAmountCents", async () => {
    await insertRevenue("2026-12-20", 33_333);
    const dre = await dreOf(owner, `month=2027-01&unitIds=${ref.unitA1}`);
    expect(dre.lines.find((line) => line.key === "revenue")?.previousAmountCents).toBe(33_333);
    const december = await dreOf(owner, `month=2026-12&unitIds=${ref.unitA1}`);
    expect(amountOf(december, "revenue")).toBe(33_333);
  });

  it("ano bissexto: fevereiro/2028 inclui o dia 29 e não o 1º de março", async () => {
    await insertRevenue("2028-02-29", 44_444);
    await insertRevenue("2028-03-01", 55_555);
    const dre = await dreOf(owner, `month=2028-02&unitIds=${ref.unitA1}`);
    expect(amountOf(dre, "revenue")).toBe(44_444);
  });

  async function insertRevenue(on: string, amount: number): Promise<void> {
    const [user] = (await admin("select id from users order by id limit 1")).rows;
    await admin(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, net_cents, sales_channel_id, created_by)
       values ($1, $2, $3, 'revenue', $4, $4, 'DRE', $5, $5, $6, $7)`,
      [uuidv7(), ref.tenantA, ref.unitA1, on, amount, ref.channelA, user.id],
    );
  }

  it("recortes: gerente com A1 e A2 → 403; dono com lista de 2 unidades soma as duas; seletor em todas → context_invalid", async () => {
    const outside = await get(
      manager,
      dreUrl(`month=2026-10&unitIds=${ref.unitA1}&unitIds=${ref.unitA2}`),
    );
    expect(outside.statusCode).toBe(403);
    expect(outside.json()).toEqual({ code: "forbidden" });
    const both = await dreOf(owner, `month=2026-10&unitIds=${ref.unitA1}&unitIds=${ref.unitA2}`);
    expect(amountOf(both, "revenue")).toBe(1_200_000);
    const all = await get(managerAll, dreUrl("month=2026-10"));
    expect(all.statusCode).toBe(403);
    expect(all.json()).toEqual({ code: "context_invalid" });
  });
});

describe("RF39: imposto estimado no summary e na DRE (F12)", () => {
  const TAX_WHO = (): [string, Who][] => [
    ["dono", owner],
    ["gerente", manager],
    ["gerente sem VER_FOLHA", managerNoPayroll],
    ["contador", accountant],
  ];
  const SIMPLES_INFORMED: TaxRow = {
    validFrom: "2026-01-01",
    regime: "simples_nacional",
    params: { rbt12Cents: 24_000_000 },
  };

  const taxOf = async (who: Who, query: string) => {
    const response = await get(who, `/api/reports/summary?${query}`);
    expect(response.statusCode).toBe(200);
    return { body: response.body, tax: dashboardSummarySchema.parse(response.json()).estimatedTax };
  };

  const dreTaxOf = async (who: Who, query: string) => {
    const response = await get(who, `/api/reports/dre?${query}`);
    expect(response.statusCode).toBe(200);
    return { body: response.body, tax: dreReportSchema.parse(response.json()).estimatedTax };
  };

  const insertedIds: string[] = [];
  async function insertRevenueB(on: string, amount: number): Promise<void> {
    const [unit] = (await admin("select id from units where tenant_id = $1", [ref.tenantB])).rows;
    const [channel] = (
      await admin("select id from sales_channels where tenant_id = $1", [ref.tenantB])
    ).rows;
    const [user] = (await admin("select id from users order by id limit 1")).rows;
    const id = uuidv7();
    insertedIds.push(id);
    await admin(
      `insert into entries (id, tenant_id, unit_id, type, occurred_on, paid_on, description,
         amount_cents, net_cents, sales_channel_id, created_by)
       values ($1, $2, $3, 'revenue', $4, $4, 'Imposto', $5, $5, $6, $7)`,
      [id, ref.tenantB, unit.id, on, amount, channel.id, user.id],
    );
  }
  afterEach(async () => {
    if (insertedIds.length === 0) return;
    await admin("delete from entries where id = any($1::uuid[])", [insertedIds]);
    insertedIds.length = 0;
  });

  it("desligado: a chave estimatedTax não existe no summary nem na DRE (RF39.CA01, RF27.CA08)", async () => {
    // Sem nenhuma configuração e com a opção salva como desligada.
    for (const rows of [[], [{ ...SIMPLES_INFORMED, enabled: false }]]) {
      await setTax(ref.tenantA, rows);
      for (const [name, who] of TAX_WHO()) {
        for (const url of [`/api/reports/summary?${OCTOBER}`, "/api/reports/dre?month=2026-10"]) {
          const response = await get(who, url);
          expect(response.statusCode, name).toBe(200);
          expect("estimatedTax" in (response.json() as object), name).toBe(false);
          expect(response.body, name).not.toContain("estimatedTax");
        }
      }
    }
  });

  it("CA02: Simples, um mês, bate com a alíquota efetiva feita à mão; a empresa A não é afetada", async () => {
    // RBT12 informado R$ 240.000 (2ª faixa, 7,30%, parcela R$ 5.940): efetiva
    // (240000 × 7,30% − 5940) / 240000 = 4,825%. Receita do mês R$ 20.000 → R$ 965,00.
    await setTax(ref.tenantB, [SIMPLES_INFORMED]);
    await insertRevenueB("2026-06-10", 2_000_000);
    const { body, tax } = await taxOf(ownerB, "from=2026-06-01&to=2026-06-30&compare=none");
    expect(tax).toMatchObject({
      amountCents: 96_500,
      revenueSharePermille: 48,
      regime: "simples_nacional",
      issues: [],
      months: [
        {
          month: "2026-06",
          amountCents: 96_500,
          regime: "simples_nacional",
          rbt12Source: "informed",
        },
      ],
    });
    // O valor do RBT12 nunca sai, só a origem.
    expect(body).not.toContain("rbt12Cents");
    expect(body).not.toContain("24000000");
    // A configuração da B não vaza para a A.
    expect((await taxOf(owner, OCTOBER)).tax).toBeUndefined();
  });

  it("gerente: estimativa sobre a receita das unidades dele, corpo cru sem o RBT12", async () => {
    await setTax(ref.tenantA, [SIMPLES_INFORMED]);
    // Alíquota efetiva da empresa (4,825%) × receita de outubro: A1 R$ 11.500,00 → 55.487,5 →
    // 55.488 (meio para cima); empresa toda R$ 12.000,00 → 57.900.
    const cases: [string, Who, number][] = [
      ["gerente A1", manager, 55_488],
      ["gerente A1 sem VER_FOLHA", managerNoPayroll, 55_488],
      ["dono", owner, 57_900],
      ["contador", accountant, 57_900],
    ];
    for (const [name, who, expected] of cases) {
      const { body, tax } = await taxOf(who, `${OCTOBER}&compare=none`);
      expect(tax?.amountCents, name).toBe(expected);
      expect(tax?.months, name).toHaveLength(1);
      expect(tax?.months[0]?.rbt12Source, name).toBe("informed");
      expect(body, name).not.toContain("rbt12Cents");
      expect(body, name).not.toContain("24000000");
    }
  });

  it("DRE traz a estimativa só com a opção ligada, e o resultado não muda", async () => {
    const before = await dreTaxOf(owner, "month=2026-10");
    expect(before.tax).toBeUndefined();
    const resultBefore = dreReportSchema
      .parse((await get(owner, "/api/reports/dre?month=2026-10")).json())
      .lines.find((line) => line.key === "result")?.amountCents;

    await setTax(ref.tenantA, [SIMPLES_INFORMED]);
    const owned = await dreTaxOf(owner, "month=2026-10");
    expect(owned.tax).toMatchObject({ amountCents: 57_900, regime: "simples_nacional" });
    const scoped = await dreTaxOf(manager, `month=2026-10&unitIds=${ref.unitA1}`);
    expect(scoped.tax?.amountCents).toBe(55_488);
    expect(scoped.body).not.toContain("rbt12Cents");
    // O imposto estimado é informativo: não mexe no resultado (RF28.CA01).
    const resultAfter = dreReportSchema
      .parse((await get(owner, "/api/reports/dre?month=2026-10")).json())
      .lines.find((line) => line.key === "result")?.amountCents;
    expect(resultAfter).toBe(resultBefore);
  });

  it("troca de regime no meio do período: setembro no Simples e outubro no Presumido", async () => {
    await setTax(ref.tenantA, [
      SIMPLES_INFORMED,
      { validFrom: "2026-10-01", regime: "lucro_presumido" },
    ]);
    const september = Number(
      (
        await admin(
          `select coalesce(sum(amount_cents), 0)::bigint::text as total from entries
            where tenant_id = $1 and type = 'revenue' and deleted_at is null
              and occurred_on between '2026-09-01' and '2026-09-30'`,
          [ref.tenantA],
        )
      ).rows[0].total,
    );
    // Setembro: 4,825% da receita. Outubro (R$ 12.000,00), Presumido: PIS 7.800 + COFINS 36.000
    // + IRPJ 14.400 + CSLL 12.960.
    const septemberTax = Math.floor((2 * september * 4_825 + 100_000) / 200_000);
    const { tax } = await taxOf(owner, "from=2026-09-01&to=2026-10-31&compare=none");
    expect(tax?.months.map((month) => [month.month, month.amountCents])).toEqual([
      ["2026-09", septemberTax],
      ["2026-10", 71_160],
    ]);
    expect(tax?.regime).toBe("lucro_presumido");
    expect(tax?.months.map((month) => month.regime)).toEqual([
      "simples_nacional",
      "lucro_presumido",
    ]);
    expect(tax?.amountCents).toBe(septemberTax + 71_160);
    expect(tax?.months[1]).not.toHaveProperty("rbt12Source");
  });

  it("virada de 2026 para 2027 com regras reais: Simples 19,00% e 18,90%; MEI sem regra em 2027", async () => {
    await insertRevenueB("2026-12-10", 1_000_000);
    await insertRevenueB("2027-01-10", 1_000_000);
    // RBT12 informado R$ 4.000.000 (6ª faixa): efetiva 9,55% em dezembro e 9,45% em janeiro.
    await setTax(ref.tenantB, [
      {
        validFrom: "2026-01-01",
        regime: "simples_nacional",
        params: { rbt12Cents: 400_000_000 },
      },
    ]);
    const period = "from=2026-12-01&to=2027-01-31&compare=none";
    const simples = (await taxOf(ownerB, period)).tax;
    expect(simples?.months.map((month) => [month.month, month.amountCents])).toEqual([
      ["2026-12", 95_500],
      ["2027-01", 94_500],
    ]);
    expect(simples?.amountCents).toBe(190_000);

    await setTax(ref.tenantB, [{ validFrom: "2026-01-01", regime: "mei" }]);
    const mei = (await taxOf(ownerB, period)).tax;
    expect(mei?.issues).toEqual([{ month: "2027-01", reason: "rule_missing" }]);
    expect(mei?.amountCents).toBeNull();
    expect(mei?.revenueSharePermille).toBeNull();
    expect(mei?.months.map((month) => [month.month, month.amountCents])).toEqual([
      ["2026-12", 8205],
    ]);
  });

  it("a estimativa usa a transação da rota: nenhuma conexão a mais do pool (I1)", async () => {
    // Uma segunda conexão por requisição, segurada enquanto a rota segura a dela, trava o pool
    // sob carga. O monthly tem um `withTenant` só e serve de referência da contagem.
    await setTax(ref.tenantA, [SIMPLES_INFORMED]);
    const connect = vi.spyOn(h.appPool, "connect");
    const connectionsOf = async (url: string): Promise<number> => {
      connect.mockClear();
      const response = await get(owner, url);
      expect(response.statusCode, url).toBe(200);
      return connect.mock.calls.length;
    };
    try {
      const baseline = await connectionsOf("/api/reports/monthly?to=2026-10-31");
      expect(baseline).toBeGreaterThan(0);
      expect(await connectionsOf(`/api/reports/summary?${OCTOBER}`)).toBe(baseline);
      expect(await connectionsOf("/api/reports/dre?month=2026-10")).toBe(baseline);
    } finally {
      connect.mockRestore();
    }
  });

  it("mês sem receita: Simples dá 0 e MEI dá o valor fixo do ano", async () => {
    await setTax(ref.tenantB, [SIMPLES_INFORMED]);
    const simples = await taxOf(ownerB, "from=2026-03-01&to=2026-03-31&compare=none");
    expect(simples.tax).toMatchObject({ amountCents: 0, revenueSharePermille: null });
    await setTax(ref.tenantB, [{ validFrom: "2026-01-01", regime: "mei" }]);
    const mei = await taxOf(ownerB, "from=2026-03-01&to=2026-03-31&compare=none");
    expect(mei.tax?.amountCents).toBe(8205);
  });
});
