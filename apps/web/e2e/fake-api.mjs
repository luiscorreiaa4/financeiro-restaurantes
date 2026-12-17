// API falsa, só para o E2E exercitar o rewrite de /api/* sem depender da API real.
import { createServer } from "node:http";
import { answerEntries, resetEntries } from "./fake-entries.mjs";
import { answerExports, resetExports } from "./fake-exports.mjs";
import { answerImports, lastUploadBytes, resetImports } from "./fake-imports.mjs";
import { answerInternal, answerSupportAccess, resetInternal } from "./fake-internal.mjs";
import { answerReports } from "./fake-reports.mjs";
import { answerSettings, createdUnits, resetSettings, taxConfigFor } from "./fake-settings.mjs";

const port = Number(process.env.FAKE_API_PORT ?? 4010);

// Valores fixos de acesso (espelham o contrato da API real, sem a regra).
const SESSION_COOKIE = "better-auth.session_token";
const SESSION_VALUE = "sessao-falsa";
const FIXED_OTP = "123456";
const FIXED_PASSWORD = "demo12345";
// E-mail de gerente sem unidade ativa: o login recusa com NO_ACTIVE_UNIT depois da credencial certa.
const NO_UNIT_EMAIL = "gerente-sem-unidade@exemplo.com";
// Equipe com segundo fator (F10a): a senha certa pede o código em vez de abrir a sessão.
const TWO_FACTOR_EMAIL = "equipe@exemplo.com";
const BACKUP_CODE = "abcde-12345";
const CHALLENGE_COOKIE = "better-auth.two_factor";
// Token do link de recuperação (RF03, DD-27): o único que a API falsa aceita; qualquer outro é inválido.
const VALID_RESET_TOKEN = "link-valido-123";

function send(res, status, body, headers = {}) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

// Valor do cookie de sessão: o fixo do login ou `sessao-falsa-<qualquer coisa>`. Os specs de perfil
// usam um valor próprio por teste, para o estado em memória não vazar entre testes em paralelo.
function sessionValue(req) {
  const prefix = `${SESSION_COOKIE}=`;
  for (const part of (req.headers.cookie ?? "").split(/;\s*/)) {
    if (!part.startsWith(prefix)) continue;
    const value = part.slice(prefix.length);
    if (value === SESSION_VALUE || value.startsWith(`${SESSION_VALUE}-`)) return value;
  }
  return null;
}

// Sessão "expira": a API passa a negar tudo depois do primeiro 401 de /api/units (como a real, em que
// o 401 vale para /api/me também; sem isso /login mandaria de volta para a página). Estado por cookie.
const expiredSessions = new Set();

function isExpiring(value) {
  return value === `${SESSION_VALUE}-expira` || value?.startsWith(`${SESSION_VALUE}-expira-`);
}

function hasSession(req) {
  const value = sessionValue(req);
  return value !== null && !expiredSessions.has(value);
}

// Senhas aceitas no login por senha: a fixa e as definidas pela recuperação.
const acceptedPasswords = new Set([FIXED_PASSWORD]);

// Perfil por sessão (RF02.R8): a atual e duas outras; senha atual de partida = FIXED_PASSWORD.
const profiles = new Map();

function profileOf(req) {
  const key = sessionValue(req);
  if (!profiles.has(key)) {
    profiles.set(key, {
      name: "Dono Demo",
      email: "dono@demo.dev",
      password: FIXED_PASSWORD,
      accountantProfile: { office: null, crc: null },
      sessions: [
        { device: "Chrome no Android", lastUsedAt: "2026-11-09T15:30:00.000Z", current: true },
        { device: "Safari no iPhone", lastUsedAt: "2026-11-08T10:00:00.000Z", current: false },
        { device: "Firefox no Linux", lastUsedAt: "2026-11-07T09:15:00.000Z", current: false },
      ],
    });
  }
  return profiles.get(key);
}

function onlyCurrent(profile) {
  profile.sessions = profile.sessions.filter((s) => s.current);
}

const UNAUTHORIZED = { code: "UNAUTHORIZED", message: "Entre para continuar." };

function passwordProblem(password) {
  if (typeof password !== "string" || password.length < 8) {
    return {
      code: "PASSWORD_TOO_SHORT",
      message: "A senha precisa ter de 8 a 64 caracteres.",
    };
  }
  return null;
}

/** Corpo bruto da requisição (o arquivo enviado em POST /api/imports). */
function readRaw(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

// Contexto do painel (F2, DD-31): personas escolhidas pelo valor do cookie de sessão
// (`sessao-falsa-owner2`, `-manager`, `-staff`, `-accountant`, `-readonly`, `-expira`); qualquer
// outro valor é o dono de uma empresa só. Os dados são fixos: a regra mora nos testes da API.
const CONTEXT_COOKIE = "fr_ctx";
const T1 = "0190a000-0000-7000-8000-000000000001";
const T2 = "0190a000-0000-7000-8000-000000000002";
const U1 = "0190a000-0000-7000-8000-0000000000a1";
const U2 = "0190a000-0000-7000-8000-0000000000a2";
const U3 = "0190a000-0000-7000-8000-0000000000a3";

const ACTIONS_BY_ROLE = {
  owner: [
    "entry:view",
    "entry:create",
    "entry:restore",
    "report:view",
    "export:data",
    "export:full",
    "import:data",
    "fiscal:send_xml",
    "catalog:view",
    "catalog:manage",
    "supplier:view",
    "supplier:manage",
    "user:view",
    "user:manage",
    "tax:configure",
    "support:grant",
    "usage:view",
    "panel:access",
  ],
  manager: [
    "entry:view",
    "entry:create",
    "entry:restore",
    "report:view",
    "import:data",
    "fiscal:send_xml",
    "catalog:view",
    "supplier:view",
    "supplier:manage",
    "user:view",
    "panel:access",
  ],
  staff: ["entry:view", "entry:create", "entry:restore", "fiscal:send_xml", "panel:access"],
  accountant: [
    "entry:view",
    "report:view",
    "export:data",
    "catalog:view",
    "supplier:view",
    "panel:access",
  ],
};

function company(tenantId, name, role, units, extra = {}) {
  const allUnits = extra.allUnits ?? true;
  const accessible = extra.unitIds ?? units.map((u) => u.id);
  return {
    tenantId,
    name,
    cnpj: extra.cnpj ?? null,
    role,
    accountStatus: extra.accountStatus ?? "active",
    allUnits,
    unitIds: accessible,
    units: units.filter((u) => accessible.includes(u.id)),
    startUnitId: allUnits ? "all" : accessible[0],
  };
}

const MATRIZ = { id: U1, name: "Matriz" };
const FILIAL = { id: U2, name: "Filial" };
const CENTRO = { id: U3, name: "Centro" };

const PERSONAS = {
  owner2: [
    company(T1, "Bistrô Demo", "owner", [MATRIZ, FILIAL]),
    company(T2, "Pizzaria Sul", "owner", [CENTRO]),
  ],
  manager: [
    company(T1, "Bistrô Demo", "manager", [MATRIZ, FILIAL], { allUnits: false, unitIds: [U1, U2] }),
  ],
  staff: [company(T1, "Bistrô Demo", "staff", [MATRIZ], { allUnits: false, unitIds: [U1] })],
  accountant: [
    company(T1, "Bistrô Demo", "accountant", [MATRIZ, FILIAL], { cnpj: "12345678000190" }),
    company(T2, "Pizzaria Sul", "accountant", [CENTRO], { cnpj: "98765432000110" }),
  ],
  readonly: [company(T1, "Bistrô Demo", "owner", [MATRIZ], { accountStatus: "read_only" })],
};
const DEFAULT_PERSONA = [company(T1, "Bistrô Demo", "owner", [MATRIZ])];

function personaCompanies(req) {
  const value = sessionValue(req) ?? "";
  const name = value.startsWith(`${SESSION_VALUE}-`) ? value.slice(SESSION_VALUE.length + 1) : "";
  return PERSONAS[name] ?? DEFAULT_PERSONA;
}

function cookieValue(req, name) {
  const prefix = `${name}=`;
  for (const part of (req.headers.cookie ?? "").split(/;\s*/)) {
    if (part.startsWith(prefix)) return part.slice(prefix.length);
  }
  return null;
}

function parseCtx(raw) {
  const m = /^([0-9a-f-]{36})\.([0-9a-f-]{36}|all)$/.exec(raw ?? "");
  return m ? { tenantId: m[1], unitId: m[2] } : null;
}

function choiceValid(companies, choice) {
  const c = companies.find((x) => x.tenantId === choice.tenantId);
  if (!c) return false;
  return choice.unitId === "all" ? c.allUnits : c.unitIds.includes(choice.unitId);
}

// Espelha resolvePanelContext do core, sem a regra completa de situação da conta.
function resolveContext(req) {
  const companies = personaCompanies(req);
  const requested = parseCtx(cookieValue(req, CONTEXT_COOKIE));
  if (requested && choiceValid(companies, requested)) {
    return {
      company: companies.find((c) => c.tenantId === requested.tenantId),
      unitId: requested.unitId,
      source: "cookie",
      companies,
    };
  }
  const kept = requested ? companies.find((c) => c.tenantId === requested.tenantId) : undefined;
  const company = kept ?? companies[0];
  return {
    company,
    unitId: company.startUnitId,
    source: requested ? "invalid_cookie" : "fallback",
    companies,
  };
}

// Sessão restrita (pós-F2, A5): personas `restrito-dono` e `restrito-sem-vinculo`. Ao criar empresa
// (`POST /api/companies`) a sessão passa a `full`, como na API real (a empresa nasce com unidade ativa).
const RESTRICTED_REASONS = {
  "restrito-dono": "owner_no_unit",
  "restrito-sem-vinculo": "no_membership",
};
const promoted = new Set();
// Persona `vira-restrito`: começa `full` e vira restrita (`owner_no_unit`) depois do primeiro 401 de
// /api/units, simulando a classificação que muda no meio da sessão. Estado por valor completo do
// cookie: spec que usa essa persona usa sufixo único.
const turnedRestricted = new Set();

function isTurning(value) {
  return value?.startsWith(`${SESSION_VALUE}-vira-restrito-`) ?? false;
}

function restrictedReason(req) {
  const value = sessionValue(req) ?? "";
  if (promoted.has(value)) return null;
  if (turnedRestricted.has(value)) return "owner_no_unit";
  const name = value.startsWith(`${SESSION_VALUE}-`) ? value.slice(SESSION_VALUE.length + 1) : "";
  // Nome exato ou com sufixo de isolamento (`restrito-dono-<id>`); o estado fica por valor completo.
  for (const [persona, reason] of Object.entries(RESTRICTED_REASONS)) {
    if (name === persona || name.startsWith(`${persona}-`)) return reason;
  }
  return null;
}

// Equipe do produto (F10a, C7/C21): `interno` não tem empresa; `equipe` é o dono que também é da
// equipe. Mesmo sufixo de isolamento das restritas.
function isPersona(req, persona) {
  const value = sessionValue(req) ?? "";
  const prefix = `${SESSION_VALUE}-${persona}`;
  return value === prefix || value.startsWith(`${prefix}-`);
}

// Rotas de tenant e de perfil recusam a sessão restrita e a interna com 401 (RNF02).
function hasFullSession(req) {
  return hasSession(req) && restrictedReason(req) === null && !isPersona(req, "interno");
}

function meBody(req) {
  const profile = profileOf(req);
  const who = { userId: "u-1", name: profile.name, email: profile.email };
  if (isPersona(req, "interno")) return { access: "internal", ...who, internalStaff: true };
  const internalStaff = isPersona(req, "equipe");
  const reason = restrictedReason(req);
  if (reason) return { access: "restricted", reason, ...who, internalStaff };
  const { company, unitId, source, companies } = resolveContext(req);
  return {
    access: "full",
    ...who,
    internalStaff,
    companies: companies.map((c) => ({
      tenantId: c.tenantId,
      name: c.name,
      cnpj: c.cnpj,
      role: c.role,
      accountStatus: c.accountStatus,
      startUnitId: c.startUnitId,
    })),
    context: {
      tenantId: company.tenantId,
      unitId,
      role: company.role,
      permissions: [],
      allUnits: company.allUnits,
      unitIds: company.unitIds,
      accountStatus: company.accountStatus,
      allowedActions: ACTIONS_BY_ROLE[company.role],
    },
    contextSource: source,
  };
}

const EXPIRE_CTX = `${CONTEXT_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;

const login = {
  "set-cookie": [`${SESSION_COOKIE}=${SESSION_VALUE}; Path=/; HttpOnly; SameSite=Lax`, EXPIRE_CTX],
};

function isValidCnpj(value) {
  // CNPJ numérico ou alfanumérico (valor do caractere = ASCII - 48), igual ao core.
  const d = value.replace(/[.\-/\s]/g, "").toUpperCase();
  if (!/^[0-9A-Z]{12}[0-9]{2}$/.test(d) || /^(.)\1+$/.test(d)) return false;
  const digit = (len) => {
    let sum = 0;
    let weight = len - 7;
    for (let i = 0; i < len; i++) {
      sum += (d.charCodeAt(i) - 48) * weight--;
      if (weight < 2) weight = 9;
    }
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return digit(12) === Number(d[12]) && digit(13) === Number(d[13]);
}

createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  const { method, url } = req;

  if (method === "GET" && url === "/api/health") return send(res, 200, { ok: true });

  if (method === "GET" && url === "/api/me") {
    return hasSession(req)
      ? send(res, 200, meBody(req))
      : send(res, 401, { code: "UNAUTHORIZED", message: "Entre para continuar." });
  }

  // Contexto do painel (F2): o cookie fr_ctx só é gravado aqui, e só se o par for válido.
  if (method === "POST" && url === "/api/context") {
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const body = await readJson(req);
    const choice = { tenantId: body.tenantId, unitId: body.unitId };
    if (!choiceValid(personaCompanies(req), choice)) {
      return send(res, 403, { code: "context_invalid" });
    }
    res.setHeader(
      "set-cookie",
      `${CONTEXT_COOKIE}=${choice.tenantId}.${choice.unitId}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`,
    );
    res.statusCode = 204;
    return res.end();
  }

  if (method === "GET" && url === "/api/units") {
    if (isExpiring(sessionValue(req))) expiredSessions.add(sessionValue(req));
    if (isTurning(sessionValue(req))) turnedRestricted.add(sessionValue(req));
    if (!hasFullSession(req)) {
      return send(res, 401, UNAUTHORIZED);
    }
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    if (req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    return send(res, 200, { units: [...company.units, ...createdUnits(company.tenantId)] });
  }

  // Lançamentos (A12, B8): leitura e escrita com as mesmas checagens de /api/units (sessão completa
  // e contexto). O corpo só é lido nas escritas.
  const { pathname } = new URL(url, "http://localhost");
  if (pathname.startsWith("/api/entries") || pathname === "/api/trash") {
    const body = method === "GET" ? {} : await readJson(req);
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    if (req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    const answer = answerEntries(method, url, body, company, unitId);
    return send(res, answer.status, answer.body);
  }

  // Cota de consultas pelo WhatsApp (F10c, RF21.R3): só o dono (usage:view); o dado é fixo, acima de 80%.
  if (method === "GET" && pathname === "/api/usage/queries") {
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    if (req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    if (!ACTIONS_BY_ROLE[company.role].includes("usage:view")) {
      return send(res, 403, { code: "forbidden" });
    }
    return send(res, 200, { used: 250, quota: 300, ratioPermille: 833, warn: true });
  }

  // Relatórios do dashboard (F4, RF27): as mesmas checagens de sessão e contexto das rotas de lançamentos.
  if (pathname.startsWith("/api/reports/")) {
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    if (req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    const answer = answerReports(method, url, company, taxConfigFor(company.tenantId));
    return send(res, answer.status, answer.body);
  }

  // Exportações (F5, RF29): mesmas checagens de sessão e contexto. O download sai como texto (`raw`).
  if (pathname.startsWith("/api/exports")) {
    const body = method === "GET" ? {} : await readJson(req);
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    // O download é navegação do navegador (sem X-Context), como na API real (T11): só as rotas de fetch o exigem.
    const isDownload = method === "GET" && /^\/api\/exports\/[^/]+\/download$/.test(pathname);
    if (!isDownload && req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    const answer = answerExports(method, url, body);
    if (answer.raw !== undefined) {
      res.statusCode = answer.status;
      for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, v);
      return res.end(answer.raw);
    }
    return send(res, answer.status, answer.body);
  }

  // Importações (F13b, RF35, RF31): mesmas checagens de sessão e contexto. O envio do arquivo chega
  // como corpo bruto (`application/octet-stream`); o resto, como JSON.
  if (pathname.startsWith("/api/imports")) {
    const isUpload = method === "POST" && pathname === "/api/imports";
    const body = isUpload ? await readRaw(req) : method === "GET" ? {} : await readJson(req);
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    if (req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    const requestId = req.headers["x-client-request-id"];
    const answer = answerImports(method, url, body, {
      role: company.role,
      requestId: typeof requestId === "string" ? requestId : undefined,
    });
    return send(res, answer.status, answer.body);
  }

  // Configurações (F6a, RF05, RF08, RF09): mesmas checagens de sessão e contexto das exportações.
  if (pathname.startsWith("/api/settings")) {
    const body = method === "GET" ? {} : await readJson(req);
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const { company, unitId, source } = resolveContext(req);
    if (source === "invalid_cookie") return send(res, 403, { code: "context_invalid" });
    if (req.headers["x-context"] !== `${company.tenantId}.${unitId}`) {
      return send(res, 409, { code: "context_changed" });
    }
    const answer =
      pathname === "/api/settings/support-access"
        ? answerSupportAccess(method, company)
        : answerSettings(method, url, body, company);
    return send(res, answer.status, answer.body);
  }

  // Rotas da sessão restrita (A5): só com sessão restrita; sem contexto de empresa.
  if (pathname.startsWith("/api/restricted")) {
    if (!hasSession(req) || restrictedReason(req) === null) return send(res, 401, UNAUTHORIZED);
    const answer = answerSettings(method, url, {}, null);
    return send(res, answer.status, answer.body);
  }

  // Rota de teste: quantos bytes chegaram no último envio de arquivo (o proxy do Next não pode cortar).
  if (method === "GET" && url === "/__imports/last-upload-bytes") {
    return send(res, 200, { bytes: lastUploadBytes() });
  }

  // Rota de teste: volta os lançamentos, os fornecedores, as exportações e as configurações ao estado inicial.
  if (method === "POST" && url === "/__reset") {
    resetEntries();
    resetExports();
    resetImports();
    resetSettings();
    resetInternal();
    res.statusCode = 204;
    return res.end();
  }

  if (method === "POST" && url === "/api/auth/email-otp/send-verification-otp") {
    return send(res, 200, { success: true });
  }

  if (method === "POST" && url === "/api/auth/sign-in/email-otp") {
    const body = await readJson(req);
    if (body.otp === FIXED_OTP && body.email === NO_UNIT_EMAIL) {
      return send(res, 403, { code: "NO_ACTIVE_UNIT" });
    }
    return body.otp === FIXED_OTP
      ? send(res, 200, { token: "t", user: {} }, login)
      : send(res, 400, {
          code: "INVALID_OTP",
          message: "Código inválido. Confira e tente de novo.",
        });
  }

  if (method === "POST" && url === "/api/auth/sign-in/email") {
    const body = await readJson(req);
    // Gerente/contador sem unidade ativa: só depois da senha certa (RF02.R1, RF02.CA10).
    if (acceptedPasswords.has(body.password) && body.email === NO_UNIT_EMAIL) {
      return send(res, 403, { code: "NO_ACTIVE_UNIT" });
    }
    if (body.password === FIXED_PASSWORD && body.email === TWO_FACTOR_EMAIL) {
      return send(
        res,
        200,
        { twoFactorRedirect: true, twoFactorMethods: ["totp"] },
        { "set-cookie": `${CHALLENGE_COOKIE}=desafio; Path=/; HttpOnly; SameSite=Lax` },
      );
    }
    return acceptedPasswords.has(body.password)
      ? send(res, 200, { token: "t", user: {} }, login)
      : send(res, 401, {
          code: "INVALID_EMAIL_OR_PASSWORD",
          message: "E-mail ou senha incorretos.",
        });
  }

  // Segundo passo (F10a): só com o cookie do desafio; a sessão que nasce é a da equipe sem empresa.
  const isTotp = url === "/api/auth/two-factor/verify-totp";
  if (method === "POST" && (isTotp || url === "/api/auth/two-factor/verify-backup-code")) {
    const body = await readJson(req);
    // Como a API real, todo erro vem com `code` e `message` (a tela usa o texto dela, não este).
    const refuse = (code) => send(res, 401, { code, message: "Erro da API falsa." });
    if (cookieValue(req, CHALLENGE_COOKIE) === null) return refuse("INVALID_TWO_FACTOR_COOKIE");
    if (body.code !== (isTotp ? FIXED_OTP : BACKUP_CODE)) {
      return refuse(isTotp ? "INVALID_CODE" : "INVALID_BACKUP_CODE");
    }
    return send(
      res,
      200,
      { token: "t", user: {} },
      {
        "set-cookie": [
          `${SESSION_COOKIE}=${SESSION_VALUE}-interno; Path=/; HttpOnly; SameSite=Lax`,
          `${CHALLENGE_COOKIE}=; Path=/; Max-Age=0; HttpOnly`,
          EXPIRE_CTX,
        ],
      },
    );
  }

  // Painel interno (F10a): `equipe-sem2fa` é da equipe mas entrou sem o código do app.
  if (url.startsWith("/api/internal/")) {
    const body = method === "GET" ? {} : await readJson(req);
    if (!hasSession(req)) return send(res, 401, UNAUTHORIZED);
    const staff = isPersona(req, "interno") || isPersona(req, "equipe");
    const actor = !staff
      ? "outsider"
      : isPersona(req, "equipe-sem2fa")
        ? "no_second_factor"
        : "staff";
    const answer = answerInternal(url, actor, method, body);
    return send(res, answer.status, answer.body);
  }

  if (method === "POST" && url === "/api/auth/sign-out") {
    return send(
      res,
      200,
      { success: true },
      { "set-cookie": [`${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly`, EXPIRE_CTX] },
    );
  }

  // Recuperação de senha por link (F1c, RF03, DD-27): espelha /api/recovery/*, sem a regra de verdade.
  if (method === "POST" && url === "/api/recovery/request") {
    return send(res, 200, { success: true });
  }

  if (method === "POST" && url === "/api/recovery/reset") {
    const body = await readJson(req);
    if (body.token !== VALID_RESET_TOKEN) {
      return send(res, 400, {
        code: "INVALID_TOKEN",
        message: "Link inválido ou expirado. Peça um novo.",
      });
    }
    const problem = passwordProblem(body.password);
    if (problem) return send(res, 400, problem);
    if (body.password === FIXED_PASSWORD) {
      return send(res, 400, {
        code: "SAME_PASSWORD",
        message: "A nova senha não pode ser igual à atual.",
      });
    }
    acceptedPasswords.add(body.password);
    return send(res, 200, { success: true });
  }

  // Perfil (F1c, RF02.R8, CA09): espelha /api/profile/*, com estado por sessão.
  if (url?.startsWith("/api/profile")) {
    if (!hasFullSession(req)) return send(res, 401, UNAUTHORIZED);
    const profile = profileOf(req);
    const isAccountant = personaCompanies(req).some((c) => c.role === "accountant");
    const profileBody = () => ({
      name: profile.name,
      email: profile.email,
      hasPassword: true,
      accountantProfile: isAccountant ? profile.accountantProfile : null,
      sessions: profile.sessions,
    });

    if (method === "GET" && url === "/api/profile") {
      return send(res, 200, profileBody());
    }

    if (method === "PATCH" && url === "/api/profile/accountant") {
      if (!isAccountant) return send(res, 403, { code: "not_accountant" });
      const body = await readJson(req);
      profile.accountantProfile = { office: body.office ?? null, crc: body.crc ?? null };
      return send(res, 200, profileBody());
    }

    if (method === "PATCH" && url === "/api/profile/name") {
      const body = await readJson(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 120) {
        return send(res, 400, {
          code: "INVALID_NAME",
          message: "Informe um nome de 1 a 120 caracteres.",
        });
      }
      profile.name = name;
      return send(res, 200, { success: true });
    }

    if (method === "POST" && url === "/api/profile/password") {
      const body = await readJson(req);
      if (body.currentPassword !== profile.password) {
        return send(res, 400, { code: "INVALID_PASSWORD", message: "Senha atual incorreta." });
      }
      const problem = passwordProblem(body.newPassword);
      if (problem) return send(res, 400, problem);
      if (body.newPassword === profile.password) {
        return send(res, 400, {
          code: "SAME_PASSWORD",
          message: "A nova senha não pode ser igual à atual.",
        });
      }
      profile.password = body.newPassword;
      acceptedPasswords.add(body.newPassword);
      onlyCurrent(profile);
      return send(res, 200, { success: true });
    }

    if (method === "POST" && url === "/api/profile/password/link") {
      return send(res, 200, { success: true });
    }

    if (method === "POST" && url === "/api/profile/sessions/revoke-others") {
      onlyCurrent(profile);
      return send(res, 200, { success: true });
    }
  }

  // Autocadastro (F1b): espelha apps/api/src/http/signup/signup-routes.ts, sem a regra.
  if (method === "POST" && url === "/api/signup/code") {
    return send(res, 200, { success: true });
  }

  if (method === "POST" && url === "/api/signup/verify") {
    const body = await readJson(req);
    return body.code === FIXED_OTP
      ? send(res, 200, { receipt: "comprovante-falso" })
      : send(res, 400, { code: "INVALID_CODE", message: "Código inválido ou vencido." });
  }

  if (method === "POST" && (url === "/api/signup" || url === "/api/companies")) {
    const body = await readJson(req);
    if (url === "/api/companies" && !hasSession(req)) {
      return send(res, 401, { code: "UNAUTHORIZED", message: "Entre para continuar." });
    }
    if (url === "/api/signup" && body.receipt !== "comprovante-falso") {
      return send(res, 401, { code: "RECEIPT_INVALID" });
    }
    // "Criar outra empresa" sempre pede o celular (DD-51 j). A conferência com o da conta é da API.
    if (url === "/api/companies" && !body.owner?.phone) {
      return send(res, 400, {
        code: "INVALID_FIELDS",
        message: "Confira os campos marcados.",
        fields: { "owner.phone": "phone_required" },
      });
    }
    // Código de indicação (F10c, RF01.R14): só o CONTABILX existe e está ativo; inativo e inexistente saem iguais.
    if (url === "/api/signup" && body.referralCode !== undefined) {
      if (String(body.referralCode).trim().toUpperCase() !== "CONTABILX") {
        return send(res, 422, { code: "referral_code_not_found" });
      }
    }
    const cnpj = body.company?.cnpj ?? "";
    if (cnpj.trim() !== "" && !isValidCnpj(cnpj)) {
      return send(res, 400, {
        code: "INVALID_FIELDS",
        message: "Confira os campos marcados.",
        fields: { "company.cnpj": "cnpj_invalid" },
      });
    }
    if (url === "/api/companies") promoted.add(sessionValue(req));
    return send(res, 201, { tenantId: "t-novo" }, url === "/api/signup" ? login : {});
  }

  send(res, 404, { error: "not_found" });
}).listen(port, () => {
  console.log(`API falsa em http://localhost:${port}`);
});
