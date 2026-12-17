import { createHash } from "node:crypto";
import {
  createAccessRepo,
  createAccountantProfileRepo,
  createAuthStore,
  createCatalogSettingsRepo,
  createCategoriesSettingsRepo,
  createDatabase,
  createEntryStore,
  createFeeReapplyRepo,
  createImportRepo,
  createInternalAuditStore,
  createInternalReader,
  createMemberDirectory,
  createMembersRepo,
  createMessageReprocessAdmin,
  createOwnedUnitsStore,
  createOwnerEmailChangeStore,
  createPanelAccessStore,
  createPool,
  createReferralCodeAdmin,
  createSuppliersSettingsRepo,
  createSupportAccessStore,
  createSupportEntriesReader,
  createTaxRepo,
  createTenantLimitsAdmin,
  createTenantLimitsStore,
  createTenantTrialAdmin,
  createUnitSettingsRepo,
  createWhatsappQueryStore,
  seedDevData,
  uuidv7,
} from "@app/db";
import { startTestDatabase, type TestDatabase } from "@app/db/testing";
import { hashPassword } from "better-auth/crypto";
import type { LightMyRequestResponse } from "fastify";
import { expect, vi } from "vitest";
import { buildApp } from "../../src/app";
import { createBackgroundTasks } from "../../src/infra/auth/background-tasks";
import { createAuth, createAuthGateway } from "../../src/infra/auth/create-auth";
import { createSystemClock } from "../../src/infra/clock";
import { createMemoryEmailSender } from "../../src/infra/email/memory-email-sender";
import { createExportLinkSigner } from "../../src/infra/exports/export-link";
import { createInMemoryExportStore } from "../../src/infra/exports/local-export-store";
import { InMemoryQueue } from "../../src/infra/in-memory-queue";
import { createInMemoryMediaStore } from "../../src/infra/media/local-media-store";
import { createCheckEntry, createCheckSession } from "../../src/modules/auth/check-session";
import { createQueriesQuotaFor } from "../../src/modules/internal/effective-limits-for";
import {
  createOwnerEmailChange,
  createOwnerEmailCodeHasher,
} from "../../src/modules/internal/owner-email-change";
import { createReprocessMessage } from "../../src/modules/internal/reprocess-message";
import { createProfileService } from "../../src/modules/profile/profile-service";
import {
  createRecoverPassword,
  createRequestRecoveryLink,
} from "../../src/modules/recovery/recover-password";

export const ORIGIN = "http://localhost:3000";
/** Número do produto nos testes (RF05.R2): cadastrá-lo como colaborador é recusado. */
export const PRODUCT_PHONE = "+5511900000000";
const SECRET = "segredo-de-teste-com-mais-de-32-caracteres";
export const START = new Date("2026-11-09T12:00:00.000Z");
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

/** Fora de `development` o cookie é `Secure` e leva o prefixo `__Secure-`. */
export const SESSION_COOKIE = "__Secure-better-auth.session_token=";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function setCookies(response: LightMyRequestResponse): string[] {
  const header = response.headers["set-cookie"];
  if (header === undefined) return [];
  return Array.isArray(header) ? header : [header];
}

/** Fila falsa das exportações: guarda os jobs e falha sob comando (`failNext`). */
export interface ExportsTestKit {
  store: ReturnType<typeof createInMemoryExportStore>;
  signer: ReturnType<typeof createExportLinkSigner>;
  jobs: Array<{ queue: string; payload: Record<string, unknown> }>;
  /** O próximo `enqueue` lança. */
  failNext: boolean;
}

export interface AuthHarness {
  exports: ExportsTestKit;
  /** Arquivos das importações; os jobs vão para `exports.jobs`, a mesma fila falsa. */
  media: ReturnType<typeof createInMemoryMediaStore>;
  /** Fila do reprocessamento de mensagens (respeita `singletonKey`; `failWith` simula fila fora do ar). */
  reprocessQueue: InMemoryQueue;
  db: TestDatabase;
  /** Lista da equipe interna (`INTERNAL_STAFF_EMAILS`); vazia até o teste acrescentar. */
  internalStaff: Set<string>;
  authPool: ReturnType<typeof createPool>;
  appPool: ReturnType<typeof createPool>;
  app: ReturnType<typeof buildApp>;
  gateway: ReturnType<typeof createAuthGateway>;
  email: ReturnType<typeof createMemoryEmailSender>;
  tasks: ReturnType<typeof createBackgroundTasks>;
  logLines: string[];
  origin: string;
  clock: {
    /** O Better Auth usa `Date` internamente (vencimento do código e da sessão): só `Date` é falso. */
    advance(ms: number): void;
    /** Volta o relógio para `START`. */
    reset(): void;
  };
  /** Teto de lançamentos da mesclagem de fornecedores (RF10); `undefined` volta ao padrão. */
  setMergeLimit(limit: number | undefined): void;
  /** Limpa tabelas, o e-mail em memória e o contador de IP; devolve o relógio para `START`. */
  reset(): Promise<void>;
  /** Fecha app, pool e banco, e volta os timers ao normal. */
  stop(): Promise<void>;
  createUser(options?: {
    password?: string;
    membership?: "active" | "deactivated";
    role?: "owner" | "manager" | "accountant";
    withUnit?: boolean;
    email?: string;
  }): Promise<{ userId: string; email: string }>;
  post(url: string, body: unknown, cookie?: string, ip?: string): Promise<LightMyRequestResponse>;
  requestCode(address: string, ip?: string): Promise<LightMyRequestResponse>;
  requestCodeOnly(address: string, ip?: string): Promise<LightMyRequestResponse>;
  signInCode(address: string, otp: string, rememberMe?: boolean): Promise<LightMyRequestResponse>;
  signInPassword(
    address: string,
    password: string,
    rememberMe?: boolean,
  ): Promise<LightMyRequestResponse>;
  lastCode(): string;
  sessionCookie(response: LightMyRequestResponse): string;
  me(cookie?: string): Promise<LightMyRequestResponse>;
  loginWithCode(address: string, rememberMe?: boolean): Promise<string>;
  seedDev(): Promise<void>;
}

export async function startAuthHarness(): Promise<AuthHarness> {
  const limits: { mergeLimit: number | undefined } = { mergeLimit: undefined };
  const db = await startTestDatabase();
  const authPool = createPool(db.urls.auth);
  const appPool = createPool(db.urls.app);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const clock = createSystemClock();
  const store = createAuthStore(createDatabase(authPool), clock);
  const email = createMemoryEmailSender();
  const tasks = createBackgroundTasks({ onError: () => undefined, onDrop: () => undefined });
  const internalStaff = new Set<string>();
  const auth = createAuth({
    pool: authPool,
    store,
    email,
    clock,
    secret: SECRET,
    baseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    secureCookies: true,
    background: tasks,
    internalStaff,
  });
  const gateway = createAuthGateway(auth, { store, clock, background: tasks, internalStaff });
  const logLines: string[] = [];
  const exportsKit: ExportsTestKit = {
    store: createInMemoryExportStore(),
    signer: createExportLinkSigner(SECRET, clock),
    jobs: [],
    failNext: false,
  };
  const media = createInMemoryMediaStore();
  const reprocessQueue = new InMemoryQueue();
  /** Fila falsa (exportações, reaplicação de taxa e importações): guarda os jobs e falha sob comando. */
  const fakeQueue = {
    async enqueue(queue: string, payload: Readonly<Record<string, unknown>>) {
      if (exportsKit.failNext) {
        exportsKit.failNext = false;
        throw new Error("fila fora do ar");
      }
      exportsKit.jobs.push({ queue, payload: { ...payload } });
      return { jobId: "job" };
    },
  };
  const checkSession = createCheckSession({ gateway, access: store, clock });
  const checkEntry = createCheckEntry({ gateway, access: store, clock });
  const panel = {
    checkSession,
    checkEntry,
    access: createPanelAccessStore(createDatabase(authPool), createDatabase(appPool)),
    appDb: createDatabase(appPool),
    secure: true,
  };
  const app = buildApp(
    { LOG_LEVEL: "debug", APP_URL: ORIGIN },
    {
      auth: {
        gateway,
        checkSession,
        secure: true,
      },
      recovery: {
        recover: createRecoverPassword({
          store,
          gateway,
          email,
          background: tasks,
          clock,
          internalStaff,
        }),
        requestLink: createRequestRecoveryLink({ gateway }),
      },
      profile: {
        checkSession,
        service: createProfileService({
          store,
          accountantProfiles: createAccountantProfileRepo(createDatabase(authPool)),
          gateway,
          email,
          background: tasks,
          clock,
        }),
      },
      panel: { ...panel, gateway, internalStaff },
      internal: {
        gateway,
        internalStaff,
        clock,
        reader: createInternalReader(createDatabase(db.internal), { now: () => clock.now() }),
        audit: createInternalAuditStore(createDatabase(db.internal)),
        limits: createTenantLimitsAdmin(createDatabase(db.internal)),
        trial: createTenantTrialAdmin(createDatabase(db.internal)),
        referralCodes: createReferralCodeAdmin(createDatabase(db.internal)),
        supportEntries: createSupportEntriesReader(createDatabase(db.internal), {
          log: {
            warn: (fields, message) => logLines.push(JSON.stringify({ ...fields, msg: message })),
          },
        }),
        reprocess: createReprocessMessage({
          admin: createMessageReprocessAdmin({
            internal: createDatabase(db.internal),
            ingest: createDatabase(db.ingest),
            app: createDatabase(appPool),
          }),
          queue: reprocessQueue,
        }),
        ownerEmail: createOwnerEmailChange({
          store: createOwnerEmailChangeStore({
            internal: createDatabase(db.internal),
            auth: createDatabase(authPool),
          }),
          email,
          hasher: createOwnerEmailCodeHasher(SECRET),
          clock,
          internalStaff,
          // Vai para o mesmo fluxo de log do app (a prova de que nada sensível sai por ele).
          log: {
            error: (fields, message) => logLines.push(JSON.stringify({ ...fields, msg: message })),
          },
        }),
      },
      entries: { ...panel, clock, store: createEntryStore(panel.appDb), newId: uuidv7 },
      reports: { ...panel, taxRepo: createTaxRepo(panel.appDb) },
      settings: {
        ...panel,
        unitSettings: createUnitSettingsRepo(panel.appDb),
        catalogSettings: createCatalogSettingsRepo(panel.appDb),
        categorySettings: createCategoriesSettingsRepo(panel.appDb),
        supplierSettings: createSuppliersSettingsRepo(panel.appDb),
        get mergeLimit() {
          return limits.mergeLimit;
        },
        feeReapply: createFeeReapplyRepo(panel.appDb),
        queue: fakeQueue,
        clock,
        newId: uuidv7,
        members: createMembersRepo(panel.appDb),
        accountants: createAccessRepo(panel.appDb),
        taxRepo: createTaxRepo(panel.appDb),
        supportAccess: createSupportAccessStore(panel.appDb),
        directory: createMemberDirectory(createDatabase(authPool)),
        productPhoneE164: PRODUCT_PHONE,
        email,
        loginUrl: `${ORIGIN}/login`,
        deleteSessionsExcept: (userId, keep) => store.deleteSessionsExcept(userId, keep),
      },
      restricted: {
        checkEntry,
        ownedUnits: createOwnedUnitsStore(createDatabase(authPool)),
        unitSettings: createUnitSettingsRepo(panel.appDb),
      },
      exports: {
        ...panel,
        clock,
        store: exportsKit.store,
        linkSigner: exportsKit.signer,
        queue: fakeQueue,
        newId: uuidv7,
      },
      imports: {
        ...panel,
        clock,
        imports: createImportRepo(panel.appDb),
        media,
        queue: fakeQueue,
        store: createEntryStore(panel.appDb),
        // Sem categorizador: os itens vão para "Outras despesas".
        itemCategorizer: null,
        newId: uuidv7,
      },
      usage: {
        ...panel,
        clock,
        queries: createWhatsappQueryStore(panel.appDb),
        quotaFor: createQueriesQuotaFor(createTenantLimitsStore(panel.appDb)),
      },
      logStream: { write: (line) => logLines.push(line) },
    },
  );

  let ipCounter = 0;
  let userCounter = 0;

  const currentIp = () => `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;

  const post = (url: string, body: unknown, cookie?: string, ip = currentIp()) =>
    app.inject({
      method: "POST",
      url,
      remoteAddress: ip,
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "user-agent": "vitest",
        ...(cookie ? { cookie } : {}),
      },
      payload: JSON.stringify(body),
    });

  const requestCodeOnly = (address: string, ip?: string) =>
    post(
      "/api/auth/email-otp/send-verification-otp",
      { email: address, type: "sign-in" },
      undefined,
      ip,
    );

  /** Pede o código e espera o envio, que roda fora da requisição (tempo igual para todos). */
  const requestCode = async (address: string, ip?: string) => {
    const response = await requestCodeOnly(address, ip);
    await tasks.drain();
    return response;
  };

  const signInCode = (address: string, otp: string, rememberMe?: boolean) =>
    post("/api/auth/sign-in/email-otp", { email: address, otp, rememberMe });

  const signInPassword = (address: string, password: string, rememberMe?: boolean) =>
    post("/api/auth/sign-in/email", { email: address, password, rememberMe });

  const lastCode = (): string => {
    const last = email.sent.at(-1);
    if (!last || !("code" in last)) throw new Error("nenhum código enviado");
    return last.code;
  };

  /** `nome=valor` do cookie de sessão, pronto para o cabeçalho `cookie`. */
  const sessionCookie = (response: LightMyRequestResponse): string => {
    const found = setCookies(response).find((c) => c.startsWith(SESSION_COOKIE));
    if (!found) throw new Error("sem cookie de sessão");
    return found.split(";")[0] as string;
  };

  const me = (cookie?: string) =>
    app.inject({
      method: "GET",
      url: "/api/me",
      headers: cookie ? { cookie } : {},
    });

  const loginWithCode = async (address: string, rememberMe?: boolean) => {
    expect((await requestCode(address)).statusCode).toBe(200);
    const response = await signInCode(address, lastCode(), rememberMe);
    expect(response.statusCode).toBe(200);
    return sessionCookie(response);
  };

  /** Usuário com e-mail verificado e vínculo (dono) num tenant novo, criado pelo admin. */
  const createUser = async (
    options: {
      password?: string;
      membership?: "active" | "deactivated";
      role?: "owner" | "manager" | "accountant";
      withUnit?: boolean;
      email?: string;
    } = {},
  ) => {
    userCounter += 1;
    const address = options.email ?? `pessoa${userCounter}.${uuidv7().slice(-6)}@ex.com`;
    const userId = uuidv7();
    const tenantId = uuidv7();
    await db.admin.query("insert into tenants (id, name) values ($1, 'Restaurante')", [tenantId]);
    // O painel exige ao menos uma unidade ativa (DD-31): sem ela o vínculo não abre o login.
    if (options.withUnit !== false) {
      await db.admin.query("insert into units (id, tenant_id, name) values ($1, $2, 'Matriz')", [
        uuidv7(),
        tenantId,
      ]);
    }
    await db.admin.query(
      "insert into users (id, name, email, email_verified) values ($1, 'Pessoa', $2, true)",
      [userId, address],
    );
    const status = options.membership ?? "active";
    await db.admin.query(
      `insert into memberships (id, tenant_id, user_id, role, all_units, status, deactivated_at)
     values ($1, $2, $3, $6, true, $4, $5)`,
      [
        uuidv7(),
        tenantId,
        userId,
        status,
        status === "deactivated" ? new Date() : null,
        options.role ?? "owner",
      ],
    );
    if (options.password !== undefined) {
      await db.admin.query(
        `insert into accounts (id, account_id, provider_id, user_id, password)
       values ($1, $2::text, 'credential', $2::uuid, $3)`,
        [uuidv7(), userId, await hashPassword(options.password)],
      );
    }
    return { userId, email: address };
  };

  return {
    exports: exportsKit,
    media,
    reprocessQueue,
    internalStaff,
    setMergeLimit: (limit) => {
      limits.mergeLimit = limit;
    },
    db,
    authPool,
    appPool,
    app,
    gateway,
    email,
    tasks,
    logLines,
    origin: ORIGIN,
    clock: {
      advance(ms: number) {
        vi.setSystemTime(new Date(Date.now() + ms));
      },
      reset() {
        vi.setSystemTime(START);
      },
    },
    async reset() {
      vi.setSystemTime(START);
      await db.admin.query("truncate auth_audit, verifications, sessions");
      (email.sent as unknown[]).length = 0;
      (email.sentLinks as unknown[]).length = 0;
      (email.sentNotices as unknown[]).length = 0;
      (email.sentInvites as unknown[]).length = 0;
      (email.sentAccountantInvites as unknown[]).length = 0;
      ipCounter += 1;
    },
    async stop() {
      vi.useRealTimers();
      await app?.close();
      await authPool?.end();
      await appPool?.end();
      await db?.stop();
    },
    createUser,
    post,
    requestCode,
    requestCodeOnly,
    signInCode,
    signInPassword,
    lastCode,
    sessionCookie,
    me,
    loginWithCode,
    async seedDev() {
      await seedDevData(createDatabase(db.admin), "development");
    },
  };
}
