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

// Estado das ações de suporte (F10b): volta ao início com `POST /__reset`. A API falsa tem uma
// autorização só, sem separar por empresa; o isolamento de verdade é provado nos testes da API.
const NO_OVERRIDES = {
  monthlyLimitUsdMicros: null,
  perMessageRefUsdMicros: null,
  queriesPerMonth: null,
};
const DEFAULT_LIMITS = {
  monthlyLimitUsdMicros: 5_000_000,
  perMessageRefUsdMicros: 15_000,
  perMessageMinMessages: 30,
  queriesPerMonth: 300,
};
const OWNER_CODE = "123456";
const STAFF_NAME = "Luís da equipe";
// Códigos de indicação (F10c): dois de partida; `resetInternal` volta a eles.
const SEED_REFERRALS = () => [
  {
    id: "0190a100-0000-7000-8000-0000000000c1",
    code: "CONTABILX",
    partnerName: "Contabilidade X",
    partnerKind: "accountant",
    active: true,
    createdAt: AT,
    accountCount: 7,
  },
  {
    id: "0190a100-0000-7000-8000-0000000000c2",
    code: "FEIRA-2026",
    partnerName: "Feira do Bom Prato",
    partnerKind: "other",
    active: false,
    createdAt: AT,
    accountCount: 0,
  },
];
const state = {
  referrals: SEED_REFERRALS(),
  overrides: new Map(),
  trialEnds: new Map(),
  ownerEmail: new Map(),
  reprocessed: new Set(),
  grant: null,
  views: [],
  change: null,
  attempts: 0,
};

export function resetInternal() {
  state.referrals = SEED_REFERRALS();
  state.overrides.clear();
  state.trialEnds.clear();
  state.ownerEmail.clear();
  state.reprocessed.clear();
  state.grant = null;
  state.views = [];
  state.change = null;
  state.attempts = 0;
}

const ACCOUNTS = [item(CANTINA, { hasAlert: true }), item(BISTRO, { lastEntryAt: null })];

function detail(account) {
  return {
    ...account,
    cnpj: "11222333000181",
    trialStartedAt: AT,
    trialEndsAt: state.trialEnds.get(account.id) ?? AT,
    units: [{ id: UNIT_ID, name: "Centro", status: "active" }],
    members: [
      {
        userId: USER_ID,
        name: "Ana Souza",
        email: state.ownerEmail.get(account.id) ?? "ana@exemplo.com",
        role: "owner",
        status: "active",
      },
    ],
    limits: limitsOf(account.id),
  };
}

function limitsOf(accountId) {
  const overrides = state.overrides.get(accountId) ?? NO_OVERRIDES;
  return {
    overrides,
    effective: {
      monthlyLimitUsdMicros:
        overrides.monthlyLimitUsdMicros ?? DEFAULT_LIMITS.monthlyLimitUsdMicros,
      perMessageRefUsdMicros:
        overrides.perMessageRefUsdMicros ?? DEFAULT_LIMITS.perMessageRefUsdMicros,
      perMessageMinMessages: DEFAULT_LIMITS.perMessageMinMessages,
      queriesPerMonth: overrides.queriesPerMonth ?? DEFAULT_LIMITS.queriesPerMonth,
    },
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

const FAILED_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60";
const FAILURE = {
  id: FAILED_ID,
  receivedAt: AT,
  type: "audio",
  tenant: CANTINA,
  errorCode: "Error:ETIMEDOUT",
};

const health = () => ({
  ...HEALTH,
  failures: state.reprocessed.has(FAILED_ID) ? [] : [FAILURE],
});

const HEALTH = {
  queuedCount: 3,
  averageProcessingMs: 1_800,
  failures: [],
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

const invalidRequest = { status: 422, body: { code: "invalid_request" } };
const notFound = { status: 404, body: { code: "not_found" } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// As regras abaixo CALCAM os schemas de corpo de @app/core/contracts (o .mjs não importa o pacote
// TypeScript); `features/internal/fake-internal-contract.test.ts` prova que a fake recusa o que o
// contrato recusa. Tetos: USD_MICROS_LIMIT_MAX, QUERIES_PER_MONTH_MAX, 1..90 dias, motivo 1..200.
const USD_MICROS_LIMIT_MAX = 1_000_000_000_000;
const QUERIES_PER_MONTH_MAX = 2_147_483_647;
const TRIAL_DAYS = { min: 1, max: 90 };
const SUPPORT_REASON_MAX = 200;
const CURSOR_MAX = 512;
const PAGE_MAX = 100;
const IDENTITY_METHODS = ["video_call_document", "company_data_and_phone", "other"];
const IDENTITY_NOTE_MAX = 500;
const EMAIL_MAX = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const hasControl = (text) =>
  [...text].some((c) => c.charCodeAt(0) <= 0x1f || c.charCodeAt(0) === 0x7f);
const isCount = (value, max) =>
  value === null || (Number.isInteger(value) && value >= 0 && value <= max);
const onlyKeys = (input, allowed) => Object.keys(input).every((key) => allowed.includes(key));

/** Lançamentos de exemplo do mês: o total do servidor é de propósito diferente da soma das linhas. */
const ENTRY = {
  id: "0190a100-0000-7000-8000-0000000000e1",
  occurredOn: "2026-12-10",
  type: "revenue",
  description: "Vendas do dia",
  categoryName: null,
  unitName: "Centro",
  paymentMethodName: "Pix",
  amountCents: 3000,
};

function grantActive(now = Date.now()) {
  return state.grant !== null && Date.parse(state.grant.expiresAt) > now;
}

/** Corpo de `POST /accounts/:id/entries`, como `supportEntriesBodySchema` (`.strict()`). */
function entriesBodyValid(input) {
  if (!onlyKeys(input, ["month", "reason", "cursor", "limit"])) return false;
  if (typeof input.month !== "string" || !MONTH.test(input.month)) return false;
  if (typeof input.reason !== "string") return false;
  const reason = input.reason.trim();
  if (reason === "" || reason.length > SUPPORT_REASON_MAX || hasControl(reason)) return false;
  if (input.cursor !== undefined) {
    if (
      typeof input.cursor !== "string" ||
      input.cursor === "" ||
      input.cursor.length > CURSOR_MAX
    ) {
      return false;
    }
  }
  if (input.limit !== undefined) {
    const limit =
      typeof input.limit === "string" && input.limit.trim() !== ""
        ? Number(input.limit)
        : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return false;
  }
  return true;
}

function answerEntries(input) {
  if (!entriesBodyValid(input)) return invalidRequest;
  // Sem autorização vigente do dono, nada é lido nem registrado (CA02).
  if (!grantActive()) return { status: 403, body: { code: "support_access_required" } };
  state.views.unshift({
    staffName: STAFF_NAME,
    reason: input.reason.trim(),
    month: input.month,
    viewedAt: new Date().toISOString(),
  });
  return {
    status: 200,
    body: {
      items: [ENTRY],
      totals: { revenueCents: 100_000, expenseCents: 900_000 },
      nextCursor: null,
    },
  };
}

const REFERRAL_FORMAT = /^[A-Z0-9-]{3,32}$/;

function answerReferralCodes(method, path, input) {
  if (method === "POST" && path === "/referral-codes") {
    const code = typeof input.code === "string" ? input.code.trim().toUpperCase() : "";
    const name = typeof input.partnerName === "string" ? input.partnerName.trim() : "";
    const kind = input.partnerKind;
    if (!REFERRAL_FORMAT.test(code) || name === "" || !["accountant", "other"].includes(kind)) {
      return { status: 422, body: { code: "invalid_request" } };
    }
    if (state.referrals.some((r) => r.code === code)) {
      return { status: 409, body: { code: "referral_code_taken" } };
    }
    const created = {
      id: `0190a100-0000-7000-8000-0000000000d${state.referrals.length}`,
      code,
      partnerName: name,
      partnerKind: kind,
      active: true,
      createdAt: new Date().toISOString(),
      accountCount: 0,
    };
    state.referrals.unshift(created);
    return { status: 201, body: created };
  }
  const match = /^\/referral-codes\/([^/]+)$/.exec(path);
  if (method === "PATCH" && match) {
    const found = state.referrals.find((r) => r.id === match[1]);
    if (!found) return notFound;
    if (typeof input.active === "boolean") found.active = input.active;
    if (typeof input.partnerName === "string") found.partnerName = input.partnerName.trim();
    return { status: 200, body: found };
  }
  return null;
}

function answerAction(method, path, body) {
  const input = body && typeof body === "object" ? body : {};
  const referral = answerReferralCodes(method, path, input);
  if (referral !== null) return referral;
  const limitsMatch = /^\/accounts\/([^/]+)\/limits$/.exec(path);
  if (method === "PUT" && limitsMatch) {
    const id = limitsMatch[1];
    if (!ACCOUNTS.some((a) => a.id === id)) return notFound;
    const keys = Object.keys(NO_OVERRIDES);
    const maxOf = {
      monthlyLimitUsdMicros: USD_MICROS_LIMIT_MAX,
      perMessageRefUsdMicros: USD_MICROS_LIMIT_MAX,
      queriesPerMonth: QUERIES_PER_MONTH_MAX,
    };
    const valid =
      Object.keys(input).length === keys.length &&
      keys.every((key) => key in input && isCount(input[key], maxOf[key]));
    if (!valid) return invalidRequest;
    state.overrides.set(id, {
      monthlyLimitUsdMicros: input.monthlyLimitUsdMicros,
      perMessageRefUsdMicros: input.perMessageRefUsdMicros,
      queriesPerMonth: input.queriesPerMonth,
    });
    return { status: 200, body: limitsOf(id) };
  }
  const trialMatch = /^\/accounts\/([^/]+)\/extend-trial$/.exec(path);
  if (method === "POST" && trialMatch) {
    const id = trialMatch[1];
    if (!ACCOUNTS.some((a) => a.id === id)) return notFound;
    if (!onlyKeys(input, ["days"])) return invalidRequest;
    if (
      !Number.isInteger(input.days) ||
      input.days < TRIAL_DAYS.min ||
      input.days > TRIAL_DAYS.max
    ) {
      return invalidRequest;
    }
    const current = Date.parse(state.trialEnds.get(id) ?? AT);
    const next = new Date(Math.max(current, Date.now()) + input.days * 86_400_000).toISOString();
    state.trialEnds.set(id, next);
    return { status: 200, body: { trialEndsAt: next } };
  }
  const entriesMatch = /^\/accounts\/([^/]+)\/entries$/.exec(path);
  if (method === "POST" && entriesMatch) {
    // Ler grava a visualização do dono: por isso é POST, com o motivo no corpo.
    if (!ACCOUNTS.some((a) => a.id === entriesMatch[1])) return notFound;
    return answerEntries(input);
  }
  const reprocessMatch = /^\/messages\/([^/]+)\/reprocess$/.exec(path);
  if (method === "POST" && reprocessMatch) {
    if (Object.keys(input).length > 0) return invalidRequest;
    if (reprocessMatch[1] !== FAILED_ID || !UUID.test(reprocessMatch[1])) return notFound;
    if (state.reprocessed.has(FAILED_ID)) return { status: 409, body: { code: "not_failed" } };
    state.reprocessed.add(FAILED_ID);
    return { status: 200, body: { status: "requeued" } };
  }
  const emailMatch = /^\/accounts\/([^/]+)\/owner-email(\/confirm)?$/.exec(path);
  if (method === "POST" && emailMatch) {
    const [, id, confirm] = emailMatch;
    if (!ACCOUNTS.some((a) => a.id === id)) return notFound;
    if (!confirm) {
      if (!onlyKeys(input, ["userId", "newEmail", "identityMethod", "identityNote"])) {
        return invalidRequest;
      }
      if (input.userId !== USER_ID || typeof input.newEmail !== "string") return invalidRequest;
      const newEmail = input.newEmail.trim().toLowerCase();
      if (newEmail.length > EMAIL_MAX || !EMAIL_SHAPE.test(newEmail)) return invalidRequest;
      if (!IDENTITY_METHODS.includes(input.identityMethod)) return invalidRequest;
      if (typeof input.identityNote !== "string") return invalidRequest;
      const note = input.identityNote.trim();
      if (note === "" || note.length > IDENTITY_NOTE_MAX) return invalidRequest;
      // Como a API: e-mail da equipe (novo ou o atual do dono) e e-mail igual ao atual.
      const current = state.ownerEmail.get(id) ?? "ana@exemplo.com";
      if (newEmail === STAFF_EMAIL || current === STAFF_EMAIL) {
        return { status: 422, body: { code: "staff_email" } };
      }
      if (newEmail === current) return { status: 422, body: { code: "same_email" } };
      if (newEmail === "ocupado@exemplo.com") {
        return { status: 409, body: { code: "email_in_use" } };
      }
      state.change = {
        id: "0190a100-0000-7000-8000-0000000000d1",
        email: input.newEmail.trim().toLowerCase(),
      };
      state.attempts = 0;
      return {
        status: 200,
        body: {
          changeId: state.change.id,
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      };
    }
    if (state.change === null || input.changeId !== state.change.id) return notFound;
    if (input.code !== OWNER_CODE) {
      state.attempts += 1;
      if (state.attempts >= 3) {
        state.change = null;
        return { status: 429, body: { code: "too_many_attempts" } };
      }
      return { status: 422, body: { code: "invalid_code" } };
    }
    state.ownerEmail.set(id, state.change.email);
    state.change = null;
    return { status: 200, body: { confirmedAt: new Date().toISOString() } };
  }
  return notFound;
}

/**
 * Responde `/api/internal/*` para quem a API falsa já reconheceu. `actor` é `"staff"`,
 * `"no_second_factor"` (da equipe, entrou sem o código) ou `"outsider"`. As escritas de suporte
 * (F10b) guardam estado em memória, zerado por `resetInternal`.
 */
export function answerInternal(rawUrl, actor, method = "GET", body = {}) {
  if (actor === "outsider") return { status: 403, body: { code: "forbidden" } };
  if (actor === "no_second_factor") {
    return { status: 403, body: { code: "internal_second_factor_required" } };
  }
  const url = new URL(rawUrl, "http://api");
  const path = url.pathname.replace("/api/internal", "");
  if (method !== "GET") return answerAction(method, path, body);
  if (path === "/me") return { status: 200, body: { email: STAFF_EMAIL } };
  if (path === "/referral-codes") return { status: 200, body: { items: state.referrals } };
  if (path === "/accounts") {
    const q = (url.searchParams.get("q") ?? "").toLocaleLowerCase("pt-BR");
    const items = ACCOUNTS.filter((a) => a.name.toLocaleLowerCase("pt-BR").includes(q));
    return { status: 200, body: { items, nextCursor: null } };
  }
  const account = ACCOUNTS.find((a) => path === `/accounts/${a.id}`);
  if (account) return { status: 200, body: detail(account) };
  const month = url.searchParams.get("month") ?? "";
  if (path === "/usage") return { status: 200, body: usage(month) };
  if (path === "/health") return { status: 200, body: health() };
  if (path === "/alerts") return { status: 200, body: alerts(month) };
  return notFound;
}

const FORBIDDEN = { status: 403, body: { code: "forbidden" } };

/**
 * `/api/settings/support-access` do dono (RF38.R3): só o dono (`support:grant`); autorizar vale 24 h,
 * revogar zera. A trilha é a mesma que a leitura da equipe alimenta acima.
 */
export function answerSupportAccess(method, company) {
  if (company.role !== "owner") return FORBIDDEN;
  if (method === "POST") {
    if (company.accountStatus !== "active") {
      return { status: 403, body: { code: "account_read_only" } };
    }
    state.grant = { expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() };
  } else if (method === "DELETE") {
    state.grant = null;
  } else if (method !== "GET") {
    return notFound;
  }
  return {
    status: 200,
    body: {
      grant: grantActive() ? { expiresAt: state.grant.expiresAt } : null,
      views: state.views.slice(0, 50),
    },
  };
}
