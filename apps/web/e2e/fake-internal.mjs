// Painel interno (F10a, RF38) na API falsa: repete o contrato de @app/core/contracts, sem a regra de
// verdade (ela mora nos testes da API). `features/internal/fake-internal-contract.test.ts` confere.
const STAFF_EMAIL = "equipe@exemplo.com";
const AT = "2026-12-16T15:30:00.000Z";
const CANTINA = { id: "0190a100-0000-7000-8000-000000000001", name: "Cantina da Praça" };
const BISTRO = { id: "0190a100-0000-7000-8000-000000000002", name: "Bistrô do Porto" };
const UNIT_ID = "0190a100-0000-7000-8000-0000000000a1";
const USER_ID = "0190a100-0000-7000-8000-0000000000b1";

function item(tenant, extra) {
  return {
    ...tenant,
    plan: "trial",
    status: "active",
    createdAt: AT,
    unitCount: 1,
    activeUserCount: 2,
    lastEntryAt: AT,
    hasAlert: false,
    ...extra,
  };
}

const ACCOUNTS = [item(CANTINA, { hasAlert: true }), item(BISTRO, { lastEntryAt: null })];

function detail(account) {
  return {
    ...account,
    cnpj: "11222333000181",
    trialStartedAt: AT,
    trialEndsAt: AT,
    units: [{ id: UNIT_ID, name: "Centro", status: "active" }],
    members: [
      {
        userId: USER_ID,
        name: "Ana Souza",
        email: "ana@exemplo.com",
        role: "owner",
        status: "active",
      },
    ],
  };
}

function usageItem(tenant, total, processed, average) {
  return {
    tenant,
    llmCostUsdMicros: total,
    transcriptionCostUsdMicros: 0,
    totalCostUsdMicros: total,
    processedMessages: processed,
    averageCostPerMessageUsdMicros: average,
    queriesUsed: 30,
    queriesQuota: 300,
    queriesRatioPermille: 100,
  };
}

function usage(month) {
  return {
    month,
    items: [usageItem(CANTINA, 5_200_000, 400, 13_000), usageItem(BISTRO, 0, 0, null)],
    totals: {
      llmCostUsdMicros: 5_200_000,
      transcriptionCostUsdMicros: 0,
      totalCostUsdMicros: 5_200_000,
      processedMessages: 400,
      averageCostPerMessageUsdMicros: 13_000,
    },
  };
}

const HEALTH = {
  queuedCount: 3,
  averageProcessingMs: 1_800,
  failures: [{ receivedAt: AT, type: "audio", tenant: CANTINA, errorCode: "Error:ETIMEDOUT" }],
  sendFailures: [
    { occurredAt: AT, tenant: null, errorCode: 131047, errorTitle: "Re-engagement message" },
  ],
};

function alerts(month) {
  return {
    month,
    items: [
      {
        id: "0190a100-0000-7000-8000-0000000000c1",
        tenant: CANTINA,
        kind: "monthly_cost",
        valueUsdMicros: 5_200_000,
        thresholdUsdMicros: 5_000_000,
        createdAt: AT,
      },
    ],
  };
}

/**
 * Responde `GET /api/internal/*` para quem a API falsa já reconheceu. `actor` é `"staff"`,
 * `"no_second_factor"` (da equipe, entrou sem o código) ou `"outsider"`.
 */
export function answerInternal(rawUrl, actor) {
  if (actor === "outsider") return { status: 403, body: { code: "forbidden" } };
  if (actor === "no_second_factor") {
    return { status: 403, body: { code: "internal_second_factor_required" } };
  }
  const url = new URL(rawUrl, "http://api");
  const path = url.pathname.replace("/api/internal", "");
  if (path === "/me") return { status: 200, body: { email: STAFF_EMAIL } };
  if (path === "/accounts") {
    const q = (url.searchParams.get("q") ?? "").toLocaleLowerCase("pt-BR");
    const items = ACCOUNTS.filter((a) => a.name.toLocaleLowerCase("pt-BR").includes(q));
    return { status: 200, body: { items, nextCursor: null } };
  }
  const account = ACCOUNTS.find((a) => path === `/accounts/${a.id}`);
  if (account) return { status: 200, body: detail(account) };
  const month = url.searchParams.get("month") ?? "";
  if (path === "/usage") return { status: 200, body: usage(month) };
  if (path === "/health") return { status: 200, body: HEALTH };
  if (path === "/alerts") return { status: 200, body: alerts(month) };
  return { status: 404, body: { code: "not_found" } };
}
