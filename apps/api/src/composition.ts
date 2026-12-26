import {
  createAnthropicLlmClient,
  createClaudeColumnMapper,
  createClaudeCorrectionExtractor,
  createClaudeEntryExtractor,
  createClaudeItemCategorizer,
  createClaudeQueryInterpreter,
  createOpenAiTranscriber,
} from "@app/ai";
import type { Env } from "@app/config/env";
import {
  DEFAULT_USAGE_LIMITS,
  type EmailSender,
  type ExportFileStore,
  fail,
  type JobQueue,
  type MediaDownloader,
  type MessageSender,
  normalizeBrazilianPhone,
  PLAN_CATALOG,
  parseStaffEmails,
  type TenantFileArea,
  type Transcriber,
} from "@app/core";
import {
  createAccessRepo,
  createAccountantProfileRepo,
  createAuthStore,
  createCatalogSettingsRepo,
  createCategoriesSettingsRepo,
  createChoiceStore,
  createDatabase,
  createDeliveredNoticeCheck,
  createEntryStore,
  createFeeReapplyRepo,
  createFileGate,
  createImportRepo,
  createInboundIngestRepo,
  createInboundMediaRepo,
  createInboundProcessingRepo,
  createInboundSenderRepo,
  createInternalAlertStore,
  createInternalAuditStore,
  createInternalReader,
  createMemberDirectory,
  createMembersRepo,
  createMessageReprocessAdmin,
  createMonthCostStore,
  createOutboundMessageRepo,
  createOwnedUnitsStore,
  createOwnerEmailChangeStore,
  createPanelAccessStore,
  createPool,
  createReferralCodeAdmin,
  createSavedEffectCheck,
  createSenderDirectory,
  createSignupRepo,
  createSignupStore,
  createSuppliersSettingsRepo,
  createSupportAccessStore,
  createSupportEntriesReader,
  createTaxRepo,
  createTenantConversationRepo,
  createTenantLimitsAdmin,
  createTenantLimitsStore,
  createTenantTrialAdmin,
  createUnitSettingsRepo,
  createUsageGuardStore,
  createWhatsappQueryStore,
  type Database,
  uuidv7,
} from "@app/db";
import type { AppDeps } from "./app";
import { appOriginOf } from "./http/origin-guard";
import type { PanelDeps } from "./http/panel/panel-context";
import { createBackgroundTasks } from "./infra/auth/background-tasks";
import { createAuth, createAuthGateway } from "./infra/auth/create-auth";
import { createSystemClock } from "./infra/clock";
import { createDevMessageSender } from "./infra/dev-message-sender";
import { createFileEmailSender } from "./infra/email/file-email-sender";
import { createExportLinkSigner } from "./infra/exports/export-link";
import { createGatedExportStore, createLocalExportStore } from "./infra/exports/local-export-store";
import { type ExportWorker, startExportWorker } from "./infra/exports-worker";
import { createFakeBillingGateway } from "./infra/fake-billing-gateway";
import { type FeeReapplyWorker, startFeeReapplyWorker } from "./infra/fee-reapply-worker";
import { type ImportsWorker, startImportsWorker } from "./infra/imports-worker";
import { createLogger, type JobLogger } from "./infra/logger";
import { createDevFileMediaDownloader } from "./infra/media/dev-file-media-downloader";
import { createFfmpegAudioConverter } from "./infra/media/ffmpeg-audio-converter";
import { createGatedMediaStore, createLocalMediaStore } from "./infra/media/local-media-store";
import { createQrReader } from "./infra/media/qr-reader";
import { createPgBossQueue } from "./infra/pg-boss-queue";
import { type ProcessInboundWorker, startProcessInboundWorker } from "./infra/pg-boss-worker";
import { type SubscriptionWorker, startSubscriptionWorker } from "./infra/subscription-worker";
import { createCheckEntry, createCheckSession } from "./modules/auth/check-session";
import { createEntryHandlers } from "./modules/entries/entry-handlers";
import { createDeleteExportFile } from "./modules/exports/delete-export-file";
import { createFailStuckExport } from "./modules/exports/fail-stuck-export";
import { createGenerateExport } from "./modules/exports/generate-export";
import {
  createFailStuckFeeReapply,
  createRunFeeReapply,
} from "./modules/fee-reapply/run-fee-reapply";
import { createAnalyzeImport } from "./modules/imports/analyze-import";
import { createApplyImport } from "./modules/imports/apply-import";
import { createFailStuckImport } from "./modules/imports/fail-stuck-import";
import { onlyDiscardNotice } from "./modules/inbound/discard-notice";
import { createIngestWebhook } from "./modules/inbound/ingest-webhook";
import { createFailureNotifier } from "./modules/inbound/notify-failure";
import { createProcessInbound } from "./modules/inbound/process-inbound";
import { createRouteInbound, defaultHandlers } from "./modules/inbound/route-inbound";
import { createPendingAnswerRouter, createSwitchHandlers } from "./modules/inbound/switch-handlers";
import {
  createCheckCostAlerts,
  createCostAlertHook,
  createTenantName,
} from "./modules/internal/check-cost-alerts";
import { createLimitsFor, createQueriesQuotaFor } from "./modules/internal/effective-limits-for";
import {
  createOwnerEmailChange,
  createOwnerEmailCodeHasher,
} from "./modules/internal/owner-email-change";
import { createReprocessMessage } from "./modules/internal/reprocess-message";
import { createProfileService } from "./modules/profile/profile-service";
import { createQueryHandlers } from "./modules/queries/query-handlers";
import {
  createRecoverPassword,
  createRequestRecoveryLink,
} from "./modules/recovery/recover-password";
import { createCreateAccount } from "./modules/signup/create-account";
import { createCreateCompany } from "./modules/signup/create-company";
import { createRequestSignupCode } from "./modules/signup/request-signup-code";
import { createVerifySignupCode } from "./modules/signup/verify-signup-code";
import { createCloseAccount } from "./modules/subscription/close-account";
import { createFullExport, createProcessAccount } from "./modules/subscription/full-export";
import { createPurgeFiles } from "./modules/subscription/purge-files";
import { createWakeBilling } from "./modules/subscription/queues";
import { createBillingService } from "./modules/subscription/reconcile";

/** Sem provedor selecionado, nenhuma venda ou comunicação externa em produção. */
const runsSubscriptionWorker = (env: Pick<Env, "NODE_ENV">) => env.NODE_ENV !== "production";

export interface Composition {
  readonly deps: AppDeps;
  close(): Promise<void>;
}

/** Única raiz de composição: é aqui que portas e adaptadores se encontram. */
export async function compose(
  env: Env,
  onQueueError: (error: Error) => void,
): Promise<Composition> {
  if (env.DATABASE_INGEST_URL === undefined) {
    throw new Error("DATABASE_INGEST_URL é obrigatória para o webhook do WhatsApp");
  }
  const ingestPool = createPool(env.DATABASE_INGEST_URL);
  const queue = await createPgBossQueue(env.DATABASE_ADMIN_URL, onQueueError);
  const repo = createInboundIngestRepo(createDatabase(ingestPool));
  const auth = composeAuth(env, queue, createDatabase(ingestPool));

  return {
    deps: {
      whatsapp: {
        appSecret: env.WHATSAPP_APP_SECRET,
        verifyToken: env.WHATSAPP_VERIFY_TOKEN,
        ingest: createIngestWebhook({ repo, queue }),
      },
      auth: auth.deps,
      signup: auth.signup,
      recovery: auth.recovery,
      profile: auth.profile,
      panel: auth.panel,
      entries: auth.entries,
      reports: auth.reports,
      exports: auth.exports,
      imports: auth.imports,
      settings: auth.settings,
      restricted: auth.restricted,
      usage: auth.usage,
      subscription: auth.subscription,
      fullExport: auth.fullExport,
      restrictedSubscription: auth.restrictedSubscription,
      ...(auth.internal ? { internal: auth.internal } : {}),
    },
    async close() {
      await queue.stop();
      await Promise.all([ingestPool.end(), auth.close()]);
    },
  };
}

/**
 * Acesso ao painel (F1a): Better Auth sobre o papel `app_auth`. O autocadastro (F1b) usa a
 * mesma conexão, o mesmo envio de e-mail e a mesma fila em segundo plano.
 */
function composeAuth(
  env: Env,
  queue: JobQueue,
  /** Papel do worker (`app_ingest`): reprocessar mensagem com falha escreve o estado dela. */
  ingestDb: Database,
): {
  deps: NonNullable<AppDeps["auth"]>;
  signup: NonNullable<AppDeps["signup"]>;
  recovery: NonNullable<AppDeps["recovery"]>;
  profile: NonNullable<AppDeps["profile"]>;
  panel: NonNullable<AppDeps["panel"]>;
  entries: NonNullable<AppDeps["entries"]>;
  reports: NonNullable<AppDeps["reports"]>;
  exports: NonNullable<AppDeps["exports"]>;
  imports: NonNullable<AppDeps["imports"]>;
  settings: NonNullable<AppDeps["settings"]>;
  restricted: NonNullable<AppDeps["restricted"]>;
  usage: NonNullable<AppDeps["usage"]>;
  subscription: NonNullable<AppDeps["subscription"]>;
  fullExport: NonNullable<AppDeps["fullExport"]>;
  restrictedSubscription: NonNullable<AppDeps["restrictedSubscription"]>;
  /** Painel interno; ausente sem `DATABASE_INTERNAL_URL`. */
  internal: AppDeps["internal"];
  close(): Promise<void>;
} {
  if (env.DATABASE_AUTH_URL === undefined) {
    throw new Error("DATABASE_AUTH_URL é obrigatória para o login do painel (papel app_auth)");
  }
  if (env.AUTH_SECRET === undefined) {
    throw new Error("AUTH_SECRET é obrigatória para assinar o cookie de sessão do painel");
  }
  const email = createAuthEmailSender(env);
  const pool = createPool(env.DATABASE_AUTH_URL);
  const clock = createSystemClock();
  const authDb = createDatabase(pool);
  // Painel (F2): dado de tenant pelo papel `app`, sob RLS; os vínculos pelo `app_auth`.
  const appPool = createPool(env.DATABASE_URL);
  const appDb = createDatabase(appPool);
  // Dreno do encerramento (RF37.R6): uploads e downloads seguram a conta aberta enquanto duram.
  const gate = createFileGate({ connectionString: env.DATABASE_URL, appDb });
  // Painel interno (RF38): pool próprio do papel `app_internal`. Obrigatória em produção; em
  // desenvolvimento, sem a variável o painel interno fica desligado.
  const internalPool =
    env.DATABASE_INTERNAL_URL === undefined ? null : createPool(env.DATABASE_INTERNAL_URL);
  const panelAccess = createPanelAccessStore(authDb, appDb);
  const store = createAuthStore(authDb, clock);
  const signupStore = createSignupStore(authDb, clock);
  // Só o texto fixo das mensagens do Better Auth chega ao log (regra 9).
  const logger = createLogger(env.LOG_LEVEL);
  // Auditoria que falha depois da troca já feita (DD-30): só o evento e o tipo do erro, sem
  // mensagem (o Drizzle põe os parâmetros do SQL nela).
  const onAuditFailure = (event: string, error: unknown) =>
    logger.error(
      { event, errorName: error instanceof Error ? error.name : "unknown" },
      "auditoria falhou depois da troca",
    );
  // Erro no envio do código: só o tipo do erro, sem mensagem (pode ter e-mail).
  // Fila cheia: só a contagem de pendentes, nada da tarefa.
  const background = createBackgroundTasks({
    onError: (error) =>
      logger.error(
        { errorName: error instanceof Error ? error.name : typeof error },
        "falha no envio do código",
      ),
    onDrop: (pending) => logger.warn({ pending }, "envio de código descartado: fila cheia"),
  });
  // Equipe do produto (RF38.Obs1); vazia = ninguém ativa o segundo fator.
  const internalStaff = parseStaffEmails(env.INTERNAL_STAFF_EMAILS);
  const auth = createAuth({
    pool,
    store,
    email,
    clock,
    secret: env.AUTH_SECRET,
    baseUrl: env.APP_URL,
    trustedOrigins: [appOriginOf(env.APP_URL)],
    secureCookies: env.NODE_ENV !== "development",
    background,
    internalStaff,
    log: (level, message) => logger[level]({ component: "better-auth" }, message),
  });
  const gateway = createAuthGateway(auth, { store, clock, background, internalStaff });
  const checkSession = createCheckSession({ gateway, access: store, clock });
  const checkEntry = createCheckEntry({ gateway, access: store, clock });
  const signupRepo = createSignupRepo(authDb);
  const panel: PanelDeps = {
    checkSession,
    checkEntry,
    access: panelAccess,
    appDb,
    secure: env.NODE_ENV !== "development",
  };
  const internalDb = internalPool === null ? null : createDatabase(internalPool);
  const exportStore = createExportFileStore(env);
  const ownedUnits = createOwnedUnitsStore(authDb);
  // Assinatura (F9, RF37): a rota só registra o comando; quem fala com o adaptador é o worker.
  const subscription = {
    appDb,
    clock,
    registerCommandIn: createBillingService({
      appDb,
      clock,
      catalog: PLAN_CATALOG,
      logger,
      gateway: {
        submit: async () => {
          throw new Error("cobrança só é enviada pelo worker");
        },
        reconcile: async () => [],
      },
      notify: async () => undefined,
    }).registerCommandIn,
    wakeBilling: createWakeBilling({ queue, logger }),
    queries: createWhatsappQueryStore(appDb),
    quotaFor: createQueriesQuotaFor(createTenantLimitsStore(appDb)),
    newId: uuidv7,
  };
  // Pacote integral (F9, RF37.R6): a rota só grava o pedido e serve as cópias; o worker gera.
  const fullExport = {
    requestFullExport: createFullExport({
      appDb,
      store: exportStore,
      queue,
      clock,
      logger,
      notify: async () => {
        throw new Error("aviso de entrega só é enviado pelo worker");
      },
    }).requestFullExport,
    generationAvailable: runsSubscriptionWorker(env),
    store: exportStore,
    gate,
  };
  return {
    deps: {
      gateway,
      checkSession,
      secure: env.NODE_ENV !== "development",
    },
    signup: {
      secure: env.NODE_ENV !== "development",
      requestCode: createRequestSignupCode({
        store: signupStore,
        users: store,
        audit: store,
        email,
        clock,
        background,
        // Link do aviso de conta existente: da configuração, nunca da requisição.
        loginUrl: new URL("/login", env.APP_URL).toString(),
      }),
      verifyCode: createVerifySignupCode({ store: signupStore, audit: store, clock }),
      createAccount: createCreateAccount({
        repo: signupRepo,
        receipts: signupStore,
        gateway,
        clock,
        newId: uuidv7,
        // Só o tipo do erro (regra 9); a conta já existe e o painel leva ao login.
        onSessionError: (error) =>
          logger.error(
            { errorName: error instanceof Error ? error.name : typeof error },
            "falha ao abrir a sessão do cadastro",
          ),
      }),
      companies: {
        checkEntry,
        createCompany: createCreateCompany({
          repo: signupRepo,
          users: store,
          clock,
          newId: uuidv7,
        }),
      },
    },
    recovery: {
      recover: createRecoverPassword({
        store,
        gateway,
        email,
        background,
        clock,
        internalStaff,
        onAuditFailure,
      }),
      requestLink: createRequestRecoveryLink({ gateway }),
    },
    profile: {
      checkSession,
      service: createProfileService({
        store,
        accountantProfiles: createAccountantProfileRepo(authDb),
        gateway,
        email,
        background,
        clock,
        onAuditFailure,
      }),
    },
    panel: { ...panel, gateway, internalStaff },
    // Lançamentos (F3a, F3b): os mesmos guards e o mesmo banco do painel, mais o relógio, o
    // cadastro e a gravação da edição (o mesmo `EntryStore` do canal, pelo papel `app`).
    entries: { ...panel, clock, newId: uuidv7 },
    // Relatórios (F4, F12): os mesmos guards do painel, mais o imposto estimado (RF39).
    reports: { ...panel, taxRepo: createTaxRepo(appDb) },
    // Importações (E14b): a mesma pasta de arquivos do worker; o XML é registrado na requisição.
    imports: {
      ...panel,
      clock,
      imports: createImportRepo(appDb),
      // Só depende de NODE_ENV: o servidor não passa a cair com `CHANNEL_MODE=whatsapp` (webhook).
      media: createGatedMediaStore(
        createLocalMediaStore({ directory: env.DEV_MEDIA_DIR, nodeEnv: env.NODE_ENV }),
        gate,
      ),
      queue,
      store: createEntryStore(appDb),
      // Sem a chave da IA, os itens da nota vão para "Outras despesas".
      itemCategorizer:
        env.ANTHROPIC_API_KEY === undefined
          ? null
          : createClaudeItemCategorizer({
              llm: createAnthropicLlmClient(env.ANTHROPIC_API_KEY),
              model: env.AI_MODEL_DEFAULT,
            }),
      newId: uuidv7,
    },
    // Configurações (F6a): os mesmos guards e o banco do papel `app`.
    settings: {
      ...panel,
      unitSettings: createUnitSettingsRepo(appDb),
      catalogSettings: createCatalogSettingsRepo(appDb),
      categorySettings: createCategoriesSettingsRepo(appDb),
      supplierSettings: createSuppliersSettingsRepo(appDb),
      // Reaplicação de taxa: a linha é gravada aqui e o job `fee-reapply` enfileirado depois do commit.
      feeReapply: createFeeReapplyRepo(appDb),
      queue,
      clock,
      newId: uuidv7,
      // Colaboradores (F6b): usuários globais pelo `app_auth`, vínculos pelo `app` sob RLS.
      members: createMembersRepo(appDb),
      directory: createMemberDirectory(authDb),
      // Contador (F13a): vínculos pelo `app` sob RLS.
      accountants: createAccessRepo(appDb),
      // Imposto estimado (F12, RF39): configuração só do dono, gravada com auditoria.
      taxRepo: createTaxRepo(appDb),
      // Autorização do suporte (F10b, RF38.R3): só o dono, pelo papel `app` sob RLS.
      supportAccess: createSupportAccessStore(appDb),
      productPhoneE164: productPhoneOf(env.PRODUCT_WHATSAPP_NUMBER),
      email,
      loginUrl: new URL("/login", env.APP_URL).toString(),
    },
    // Reativar unidade no acesso restrito (F6a): lê pelo `app_auth`, grava pelo `app`.
    restricted: {
      appDb,
      clock,
      checkEntry,
      ownedUnits,
      unitSettings: createUnitSettingsRepo(appDb),
    },
    // Exportação (F5): a mesma pasta de arquivos do worker; o link é assinado com o AUTH_SECRET.
    exports: {
      ...panel,
      clock,
      store: exportStore,
      gate,
      queue,
      linkSigner: createExportLinkSigner(env.AUTH_SECRET, clock),
      newId: uuidv7,
    },
    // Cota de consultas do dono (F10c, RF21.Obs1): o consumo cobrado e a mesma cota do canal.
    usage: {
      ...panel,
      clock,
      queries: createWhatsappQueryStore(appDb),
      quotaFor: createQueriesQuotaFor(createTenantLimitsStore(appDb)),
    },
    subscription: { ...panel, ...subscription },
    fullExport: { ...panel, clock, ...fullExport },
    // Dono sem unidade ativa (DD-55): o mesmo serviço, com a empresa saindo do vínculo.
    restrictedSubscription: { ...subscription, ...fullExport, checkEntry, ownedUnits },
    // Painel interno (F10a, RF38): as mesmas sessões, dados pelo papel `app_internal`.
    internal:
      internalDb === null
        ? undefined
        : {
            gateway,
            internalStaff,
            clock,
            reader: createInternalReader(internalDb, { now: () => clock.now() }),
            audit: createInternalAuditStore(internalDb),
            limits: createTenantLimitsAdmin(internalDb),
            trial: createTenantTrialAdmin(internalDb),
            referralCodes: createReferralCodeAdmin(internalDb),
            supportEntries: createSupportEntriesReader(internalDb, { log: logger }),
            reprocess: createReprocessMessage({
              admin: createMessageReprocessAdmin({
                internal: internalDb,
                ingest: ingestDb,
                app: appDb,
              }),
              queue,
            }),
            ownerEmail: createOwnerEmailChange({
              store: createOwnerEmailChangeStore({ internal: internalDb, auth: authDb }),
              email,
              // Chave derivada do segredo de autenticação: sem variável nova (RF03.Obs3).
              hasher: createOwnerEmailCodeHasher(env.AUTH_SECRET),
              clock,
              internalStaff,
              log: logger,
            }),
          },
    async close() {
      await background.drain();
      await Promise.all([gate.close(), pool.end(), appPool.end(), internalPool?.end()]);
    },
  };
}

/** Número do produto em E.164 canônico; ausente (ou ilegível) = checagem pulada (RF05.R2). */
function productPhoneOf(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const phone = normalizeBrazilianPhone(raw);
  return phone.ok ? phone.value.e164 : null;
}

/** E-mail do código de acesso e dos alertas à equipe. O envio real (domínio, SPF, DKIM) chega na F8. */
export function createAuthEmailSender(env: Pick<Env, "NODE_ENV" | "DEV_MAIL_DIR">): EmailSender {
  if (env.NODE_ENV === "production") {
    throw new Error(
      "sem serviço de e-mail configurado (F8): o envio para arquivo é só de desenvolvimento",
    );
  }
  return createFileEmailSender(env.DEV_MAIL_DIR);
}

/**
 * Composição do worker (`worker.ts`). Dois papéis de banco: `app_ingest` identifica o remetente
 * (a mensagem ainda não tem tenant) e `app` trabalha por tenant com `withTenant`.
 */
export async function composeWorker(
  env: Env,
  logger: JobLogger,
  onQueueError: (error: Error) => void,
): Promise<{
  worker: ProcessInboundWorker;
  exportWorker: ExportWorker;
  feeReapplyWorker: FeeReapplyWorker;
  importsWorker: ImportsWorker;
  subscriptionWorker: SubscriptionWorker | null;
  close(): Promise<void>;
}> {
  if (env.DATABASE_INGEST_URL === undefined) {
    throw new Error("DATABASE_INGEST_URL é obrigatória para o worker do WhatsApp");
  }
  const ingestPool = createPool(env.DATABASE_INGEST_URL);
  const appPool = createPool(env.DATABASE_URL);
  const ingestDb = createDatabase(ingestPool);
  const appDb = createDatabase(appPool);
  // Dreno do encerramento (RF37.R6): toda gravação de arquivo do worker passa por ele.
  const gate = createFileGate({ connectionString: env.DATABASE_URL, appDb });
  const mediaStore = createMediaStore(env);
  if (env.DATABASE_AUTH_URL === undefined) {
    throw new Error("DATABASE_AUTH_URL é obrigatória para o worker de exportação (papel app_auth)");
  }
  // Vínculos do usuário (papel `app_auth`): o worker recalcula o ator ao gerar a exportação.
  const authPool = createPool(env.DATABASE_AUTH_URL);
  if (env.ANTHROPIC_API_KEY === undefined) {
    throw new Error("ANTHROPIC_API_KEY é obrigatória para o worker interpretar as mensagens");
  }

  const clock = createSystemClock();
  const llm = createAnthropicLlmClient(env.ANTHROPIC_API_KEY);
  const models = { default: env.AI_MODEL_DEFAULT, advanced: env.AI_MODEL_ADVANCED };
  const sender = createMessageSender(
    env,
    createOutboundMessageRepo({ ingest: ingestDb, app: appDb }),
  );
  const entryStore = createEntryStore(appDb);
  // Quem enfileira no worker (exportação e planilha recebida pelo WhatsApp).
  const queue = await createPgBossQueue(env.DATABASE_ADMIN_URL, onQueueError);
  const imports = createImportRepo(appDb);
  // Limites próprios da empresa (RF21, C11): lidos pelo papel `app`, sob RLS.
  const tenantLimits = createTenantLimitsStore(appDb);
  // Consultas pelo WhatsApp (E12a): o atalho `resumo` e a pergunta livre.
  const queryHandlers = createQueryHandlers({
    store: entryStore,
    queries: createWhatsappQueryStore(appDb),
    interpreter: createClaudeQueryInterpreter({ llm, model: env.AI_MODEL_DEFAULT }),
    clock,
    newId: uuidv7,
    appUrl: env.APP_URL.replace(/\/+$/, ""),
    logger,
    quotaFor: createQueriesQuotaFor(tenantLimits),
  });
  const entryHandlers = createEntryHandlers({
    store: entryStore,
    extractor: createClaudeEntryExtractor({ llm, models }),
    correctionExtractor: createClaudeCorrectionExtractor({ llm, models }),
    // Itens do XML de NF-e (E14a): Haiku, só descrição e NCM; falha = "Outras despesas".
    itemCategorizer: createClaudeItemCategorizer({ llm, model: env.AI_MODEL_DEFAULT }),
    clock,
    media: {
      downloader: createMediaDownloader(env),
      store: createGatedMediaStore(mediaStore, gate),
      inbound: createInboundMediaRepo(ingestDb),
      audioConverter: createFfmpegAudioConverter(),
      transcriber: createTranscriber(env),
      qrReader: createQrReader(),
      limits: DEFAULT_USAGE_LIMITS,
    },
    // Planilha (E14b): o lote nasce aqui e a análise segue pela fila `analyze-import`.
    imports: { repo: imports, queue, appUrl: env.APP_URL.replace(/\/+$/, "") },
    queries: queryHandlers,
    newId: uuidv7,
    logger,
  });
  // `trocar unidade` e `trocar empresa` (RF19, DE-25): a lista numerada é respondida sem IA.
  const switchHandlers = createSwitchHandlers({
    choices: createChoiceStore(appDb),
    store: entryStore,
    clock,
    newId: uuidv7,
  });
  const handlers = {
    ...defaultHandlers(logger),
    ...entryHandlers,
    summaryShortcut: queryHandlers.shortcut,
    resumeQuery: queryHandlers.resume,
    switchUnit: switchHandlers.switchUnit,
    switchTenant: switchHandlers.switchTenant,
    pendingAnswer: createPendingAnswerRouter({
      store: entryStore,
      clock,
      answerChoice: switchHandlers.answerChoice,
      fallback: entryHandlers.pendingAnswer,
      extract: entryHandlers.extract,
    }),
  };

  const route = createRouteInbound({
    directory: createSenderDirectory(ingestDb),
    senderRepo: createInboundSenderRepo(ingestDb),
    conversation: createTenantConversationRepo(appDb),
    sender,
    clock,
    handlers,
    supportContact: env.SUPPORT_CONTACT,
    logger,
    usageGuard: { store: createUsageGuardStore(appDb), limits: DEFAULT_USAGE_LIMITS },
  });
  // Alerta de custo de IA para a equipe (RF21.R4): depois de cada mensagem processada.
  const checkCostAlerts = createCheckCostAlerts({
    monthCost: createMonthCostStore(appDb),
    alerts: createInternalAlertStore(appDb),
    email: createAuthEmailSender(env),
    staffEmails: parseStaffEmails(env.INTERNAL_STAFF_EMAILS),
    tenantName: createTenantName(appDb),
    limitsFor: createLimitsFor(tenantLimits),
    now: () => clock.now(),
  });
  const deliveredNotice = createDeliveredNoticeCheck(ingestDb, appDb);
  const processInbound = createProcessInbound({
    repo: createInboundProcessingRepo(ingestDb),
    route,
    logger,
    onlyDiscardNotice: async (id) => {
      const delivered = await deliveredNotice(id);
      return delivered !== null && onlyDiscardNotice(delivered);
    },
    onFinalFailure: createFailureNotifier({
      sender,
      senderRepo: createInboundSenderRepo(ingestDb),
      clock,
      savedEffect: createSavedEffectCheck(ingestDb, appDb),
      supportContact: env.SUPPORT_CONTACT,
      logger,
    }),
    afterProcessed: createCostAlertHook({ ingestDb, check: checkCostAlerts }),
  });

  const worker = await startProcessInboundWorker({
    connectionString: env.DATABASE_ADMIN_URL,
    processInbound,
    logger,
    onError: onQueueError,
  });

  const localExports = createExportFileStore(env);
  const exportStore = createGatedExportStore(localExports, gate);
  const exportWorker = await startExportWorker({
    connectionString: env.DATABASE_ADMIN_URL,
    generateExport: createGenerateExport({
      appDb,
      access: createPanelAccessStore(createDatabase(authPool), appDb),
      store: exportStore,
      queue,
      clock,
      logger,
    }),
    deleteExportFile: createDeleteExportFile({ appDb, store: exportStore, logger }),
    failStuckExport: createFailStuckExport({ appDb, store: exportStore, logger }),
    logger,
    onError: onQueueError,
  });

  const feeReapplyRepo = createFeeReapplyRepo(appDb);
  const feeReapplyWorker = await startFeeReapplyWorker({
    connectionString: env.DATABASE_ADMIN_URL,
    runFeeReapply: createRunFeeReapply({
      repo: feeReapplyRepo,
      store: createEntryStore(appDb),
      access: createPanelAccessStore(createDatabase(authPool), appDb),
      clock,
      logger,
    }),
    failStuck: createFailStuckFeeReapply({ repo: feeReapplyRepo, logger }),
    logger,
    onError: onQueueError,
  });

  // Importações (E14b): análise (IA só mapeia colunas e classifica) e gravação confirmada.
  const importDeps = {
    imports,
    store: entryStore,
    access: createPanelAccessStore(createDatabase(authPool), appDb),
    clock,
    newId: uuidv7,
    logger,
  };
  const importsWorker = await startImportsWorker({
    connectionString: env.DATABASE_ADMIN_URL,
    analyzeImport: createAnalyzeImport({
      ...importDeps,
      media: mediaStore,
      columnMapper: createClaudeColumnMapper({ llm, model: env.AI_MODEL_DEFAULT }),
      itemCategorizer: createClaudeItemCategorizer({ llm, model: env.AI_MODEL_DEFAULT }),
    }),
    applyImport: createApplyImport(importDeps),
    failStuckAnalysis: createFailStuckImport({ imports, from: "analyzing", logger }),
    failStuckApply: createFailStuckImport({ imports, from: "importing", logger }),
    logger,
    onError: onQueueError,
  });

  let subscriptionWorker: SubscriptionWorker | null = null;
  // Só o encerramento usa a conexão administrativa para dados: `app` não apaga histórico.
  const adminPool = createPool(env.DATABASE_ADMIN_URL);
  if (runsSubscriptionWorker(env)) {
    const gateway = createFakeBillingGateway({ appDb, nodeEnv: env.NODE_ENV, clock });
    const billing = createBillingService({
      appDb,
      clock,
      catalog: PLAN_CATALOG,
      logger,
      gateway,
      notify: gateway.notify,
    });
    const fullExport = createFullExport({
      appDb,
      store: exportStore,
      queue,
      clock,
      logger,
      notify: gateway.notify,
    });
    const adminDb = createDatabase(adminPool);
    const closing = createCloseAccount({
      adminDb,
      appDb,
      queue,
      clock,
      logger,
      staffEmails: parseStaffEmails(env.INTERNAL_STAFF_EMAILS),
    });
    const purge = createPurgeFiles({
      adminDb,
      stores: { media: mediaStore, exports: localExports },
      clock,
      logger,
    });
    subscriptionWorker = await startSubscriptionWorker({
      connectionString: env.DATABASE_ADMIN_URL,
      clock,
      logger,
      onError: onQueueError,
      processAccount: createProcessAccount({
        async billing(tenantId) {
          await billing.reconcileAccount(tenantId);
          await billing.dispatchEffects(tenantId);
        },
        deliveries: fullExport.scheduleDeliveries,
        closure: closing.closeDue,
      }),
      processPackage: fullExport.processPackage,
      failStuckPackage: fullExport.failStuckPackage,
      processPurge: purge.processPurge,
      failStuckPurge: purge.failStuckPurge,
    });
  }
  return {
    worker,
    exportWorker,
    feeReapplyWorker,
    importsWorker,
    subscriptionWorker,
    async close() {
      await Promise.all([
        worker.stop(),
        exportWorker.stop(),
        feeReapplyWorker.stop(),
        importsWorker.stop(),
        subscriptionWorker?.stop(),
      ]);
      await queue.stop();
      await gate.close();
      await Promise.all([ingestPool.end(), appPool.end(), authPool.end(), adminPool.end()]);
    },
  };
}

/**
 * Arquivos das exportações (RF29). Em desenvolvimento, uma pasta local; o S3 chega na E10 e,
 * até lá, a composição de produção recusa subir.
 */
export const DEV_EXPORTS_DIR = ".dev-exports";

function createExportFileStore(env: Pick<Env, "NODE_ENV">): ExportFileStore & TenantFileArea {
  if (env.NODE_ENV === "production") {
    throw new Error("sem S3 para as exportações (E10): o store local é só de desenvolvimento");
  }
  return createLocalExportStore(DEV_EXPORTS_DIR, env.NODE_ENV);
}

/** `CHANNEL_MODE` escolhe o adaptador de envio; o resto do código não sabe a diferença. */
function createMessageSender(
  env: Env,
  outbound: ReturnType<typeof createOutboundMessageRepo>,
): MessageSender {
  if (env.CHANNEL_MODE === "whatsapp") {
    throw new Error("CHANNEL_MODE=whatsapp depende do CloudMessageSender, que chega na E10");
  }
  return createDevMessageSender({ repo: outbound, nodeEnv: env.NODE_ENV });
}

/** Mídia recebida: em desenvolvimento lê o arquivo que o chat guardou; no real, baixa da Meta. */
function createMediaDownloader(env: Env): MediaDownloader {
  if (env.CHANNEL_MODE === "whatsapp") {
    throw new Error("CHANNEL_MODE=whatsapp depende do MetaMediaDownloader, ligado na E10");
  }
  return createDevFileMediaDownloader({ directory: env.DEV_MEDIA_DIR, nodeEnv: env.NODE_ENV });
}

/** Guarda a mídia. O S3 (com a regra de ciclo de vida de 90 dias do áudio) chega na E10. */
function createMediaStore(env: Env) {
  if (env.CHANNEL_MODE === "whatsapp") {
    throw new Error("CHANNEL_MODE=whatsapp depende do S3MediaStore, que chega na E10");
  }
  return createLocalMediaStore({ directory: env.DEV_MEDIA_DIR, nodeEnv: env.NODE_ENV });
}

/** Sem chave da OpenAI o áudio falha com erro claro (o job é retentado e depois avisa o usuário). */
function createTranscriber(env: Env): Transcriber {
  if (env.OPENAI_API_KEY === undefined) {
    return { transcribe: async () => fail("MediaUnavailable", { detail: "sem_chave_openai" }) };
  }
  return createOpenAiTranscriber({ apiKey: env.OPENAI_API_KEY, model: env.TRANSCRIPTION_MODEL });
}
