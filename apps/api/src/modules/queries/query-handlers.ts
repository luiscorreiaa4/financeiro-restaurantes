import {
  type AiUsageRecord,
  accessibleUnitIds,
  type CatalogSnapshot,
  type Clock,
  type EntryScope,
  type EntryStore,
  entryScopeFor,
  MAX_QUERY_RANGE_MONTHS,
  MY_ENTRIES_MAX_LINES,
  myEntriesText,
  NO_REPORT_ACCESS_TEXT,
  type PendingQuestionRecord,
  type QueryDelivery,
  type QueryInterpreter,
  quotaExceededText,
  resolveEvolutionWindow,
  resolvePriceWindow,
  resolveQueryPeriod,
  resolveQueryUnits,
  senderToActor,
  summaryText,
  UNIT_NOT_FOUND_TEXT,
  type WhatsappQuery,
  type WhatsappQueryStore,
  whatsappQueryAccess,
} from "@app/core";
import { entryListQuerySchema, type Period } from "@app/core/contracts";
import type { JobLogger } from "../../infra/logger";
import { EXTRACTION_FAILED_TEXT, OPEN_QUESTION_HINT } from "../entries/messages";
import type { RouteContext } from "../inbound/route-inbound";
import {
  type BranchResult,
  type BranchScope,
  dimensionBranch,
  entriesLink,
  evolutionBranch,
  itemPriceBranch,
} from "./query-branches";
import { currentQuotaMonth } from "./quota-month";

/** A pergunta de volta vale por 24 horas (RF15.R3), como a dos lançamentos. */
const QUESTION_TTL_MS = 24 * 60 * 60 * 1000;

/** `[PROVISÓRIO – P08]` */
const FUTURE_PERIOD_QUESTION = "Esse período ainda não aconteceu. De qual período você quer ver?";
/** `[PROVISÓRIO – P08]` */
const TOO_LONG_PERIOD_QUESTION = `Peça um período de até ${MAX_QUERY_RANGE_MONTHS} meses.`;
/**
 * Consulta que precisa de pergunta de volta enquanto um lançamento espera resposta: só uma
 * pergunta fica aberta por pessoa (RF15.R8), e a do lançamento continua valendo.
 * `[PROVISÓRIO – P08]`
 */
export const PENDING_ENTRY_STILL_OPEN_HINT =
  "Mande a pergunta de novo com essa informação. A pergunta sobre o lançamento continua aberta.";

/** Retentativa de um aviso que já não vale como foi calculado. `[PROVISÓRIO – P08]` */
export const QUERY_RESEND_TEXT = "Não consegui responder antes. Mande a pergunta de novo.";
/** Retentativa de um pedido de complemento que não abriu pergunta. `[PROVISÓRIO – P08]` */
export const QUERY_FOLLOW_UP_TEXT =
  "Preciso de mais uma informação para responder. Mande a pergunta de novo, completa. O que já estava em aberto continua aberto.";

/** Rascunho da pergunta de volta de uma consulta (RF20.Obs3): guarda o texto original. */
export interface QueryPendingDraft {
  readonly kind: "query";
  readonly originalText: string;
  /** Unidades de acesso quando o texto da pergunta foi montado; ele pode citar o nome delas. */
  readonly unitIds?: readonly string[];
}

export function isQueryDraft(draft: unknown): draft is QueryPendingDraft {
  return (
    typeof draft === "object" &&
    draft !== null &&
    (draft as { kind?: unknown }).kind === "query" &&
    typeof (draft as { originalText?: unknown }).originalText === "string"
  );
}

export interface QueryHandlerDeps {
  readonly store: EntryStore;
  readonly queries: WhatsappQueryStore;
  readonly interpreter: QueryInterpreter;
  readonly clock: Clock;
  /** UUID v7. */
  readonly newId: () => string;
  /** Endereço do painel, sem barra no fim. */
  readonly appUrl: string;
  readonly logger: JobLogger;
  /**
   * Cota mensal de consultas que vale para a empresa: a própria ou, sem ela, a padrão (C11). Só
   * evita gastar IA à toa e escolhe o aviso; quem admite é `WhatsappQueryStore.record`.
   */
  readonly quotaFor: (tenantId: string) => Promise<number>;
}

export interface QueryHandlers {
  shortcut(
    context: RouteContext,
    input: { period: "today" | "this_week" | "this_month"; all: boolean },
  ): Promise<void>;
  /**
   * Pergunta livre. `text` vai ao interpretador: é o texto da pessoa, nunca o prompt da extração.
   * `pending` é a pergunta aberta; só a de consulta é fechada aqui.
   */
  freeForm(
    context: RouteContext,
    input: { text: string; usage: AiUsageRecord[]; pending?: PendingQuestionRecord },
  ): Promise<void>;
  /** Retentativa do envio de uma resposta que já tem resultado. */
  resume(context: RouteContext, delivery: QueryDelivery): Promise<void>;
}

async function summaryBranch(
  scope: BranchScope,
  resolved: { period: Period; comparison: Period },
): Promise<BranchResult> {
  const { period, comparison } = resolved;
  const excludeSensitive = !scope.canSeePayroll;
  const [current, previous] = await Promise.all([
    scope.queries.periodSums(scope.tenantId, { unitIds: scope.unitIds, period, excludeSensitive }),
    scope.queries.periodSums(scope.tenantId, {
      unitIds: scope.unitIds,
      period: comparison,
      excludeSensitive,
    }),
  ]);
  return {
    kind: "report",
    text: summaryText({
      period,
      comparison,
      unitLabel: scope.unitLabel,
      current,
      previous,
      restricted: excludeSensitive,
    }),
  };
}

async function myEntriesBranch(
  scope: BranchScope,
  entryScope: EntryScope,
  userId: string,
  period: Period,
): Promise<BranchResult> {
  const listQuery = entryListQuerySchema.parse({
    from: period.from,
    to: period.to,
    sort: "occurred_on",
    dir: "desc",
    limit: MY_ENTRIES_MAX_LINES,
    // Quem só vê o que lançou é filtrado pelo recorte; quem vê tudo pede os próprios aqui.
    ...(entryScope.ownerUserId === null ? { createdBy: userId } : {}),
  });
  const mine = await scope.queries.myEntries(scope.tenantId, entryScope, listQuery);
  return {
    kind: "report",
    text: myEntriesText({
      period,
      unitLabel: scope.unitLabel,
      lines: mine.rows,
      totals: mine.totals,
      panelLink: entriesLink(scope.appUrl, period, scope.unitIds),
    }),
  };
}

export function createQueryHandlers(deps: QueryHandlerDeps): QueryHandlers {
  const { store, queries, clock, logger } = deps;

  async function run(
    context: RouteContext,
    input: {
      text: string;
      usage: AiUsageRecord[];
      pending?: PendingQuestionRecord;
      /** Sem interpretador: o atalho já traz a consulta pronta. */
      fixed?: WhatsappQuery;
      /** Já calculada e contada: só lê de novo e entrega, sem gravar nem perguntar. */
      resume?: Extract<QueryDelivery, { outcome: "report" }>;
    },
  ): Promise<void> {
    const { tenantId, userId } = context.sender;
    const messageId = context.message.id;
    const usage = input.usage;

    /** O custo que já aconteceu, quando a resposta não vai ser gravada. */
    const recordUsage = async () => {
      if (usage.length) await store.recordAiUsage({ tenantId, inboundMessageId: messageId, usage });
    };

    // Saiu e a queda veio antes da cobrança: a retomada só cobra, mantendo uso fresco desta execução.
    if (await store.hasOutbound(tenantId, messageId, "report")) {
      await recordUsage();
      return queries.charge(tenantId, messageId);
    }

    // Só a pergunta de uma consulta é respondida aqui. A de um lançamento continua aberta: a
    // consulta é respondida sem descartar o lançamento que espera um dado.
    const answered = input.pending && isQueryDraft(input.pending.draft) ? input.pending : undefined;
    const entryQuestionOpen = input.pending !== undefined && answered === undefined;

    /**
     * Protege a invocação e a espera de uma leitura vulnerável com uso pendente: em falha
     * síncrona ou assíncrona, aguarda uma tentativa de medição e relança o erro original.
     */
    const measuredRead = async <T>(read: () => Promise<T>): Promise<T> => {
      try {
        return await read();
      } catch (error) {
        try {
          await recordUsage();
        } catch {
          // Falha secundária na medição não esconde o erro original da leitura.
        }
        throw error;
      }
    };
    /** A gravação leva o uso junto. Se cair, ele é medido à parte, sem esconder o erro original. */
    const measuredWrite = async <T>(write: Promise<T>): Promise<T> => {
      try {
        return await write;
      } catch (error) {
        await recordUsage().catch(() => undefined);
        throw error;
      }
    };
    const stillReads = async () => {
      // Sem resposta não há recusa nem aviso, mas a IA já paga é medida (RNF08.R1).
      if (await measuredRead(() => context.revalidateRead())) return true;
      await recordUsage();
      await context.refuse();
      return false;
    };
    /**
     * Fecha a resposta antes do envio, numa transação: custo, pergunta respondida e o resultado
     * a entregar. Se o envio falhar, a mensagem não volta a ser lida como lançamento.
     */
    const settle = async (delivery: QueryDelivery, open?: { question: string }) => {
      if (input.resume) return true;
      if (!(await stillReads())) return false;
      await measuredWrite(
        store.register({
          tenantId,
          userId,
          inboundMessageId: messageId,
          entries: [],
          newSuppliers: [],
          usage,
          queryDelivery: { id: deps.newId(), ...delivery },
          ...(answered
            ? { closePendingQuestion: { id: answered.id, status: "answered" as const } }
            : {}),
          ...(open
            ? {
                openPendingQuestion: {
                  id: deps.newId(),
                  draft: {
                    kind: "query",
                    originalText: input.text,
                    unitIds: accessibleUnitIds(context.sender),
                  } satisfies QueryPendingDraft,
                  question: open.question,
                  expiresAt: new Date(clock.now().getTime() + QUESTION_TTL_MS),
                },
              }
            : {}),
        }),
      );
      return true;
    };
    const ask = async (question: string) => {
      // Na retomada a mensagem já gastou a sua pergunta: o que mudou desde então vira aviso.
      if (input.resume) {
        await context.reply(question, "notice");
        return;
      }
      const pending = answered
        ? null
        : await measuredRead(() =>
            store.findOpenPendingQuestion({ tenantId, userId, now: clock.now() }),
          );
      // Só a pergunta de consulta que nunca saiu dá lugar à nova; a lista continua valendo (DE-26).
      // A de um lançamento também fica, entregue ou não, enquanto ainda puder sair.
      if (
        entryQuestionOpen ||
        (pending &&
          !pending.abandoned &&
          (pending.delivered || pending.kind === "choice" || !isQueryDraft(pending.draft)))
      ) {
        // Uma pergunta aberta por pessoa (RF15.R8): a do lançamento fica e esta vai como aviso.
        if (!(await settle({ outcome: "follow_up" }))) return;
        const hint =
          pending?.kind === "choice"
            ? "A lista de escolha continua aberta."
            : PENDING_ENTRY_STILL_OPEN_HINT;
        await context.reply(`${question}\n\n${hint}`, "notice");
        return;
      }
      const text = `${question}\n\n${OPEN_QUESTION_HINT}`;
      if (!(await settle({ outcome: "question" }, { question: text }))) return;
      await context.reply(text, "question");
    };
    const notice = async (text: string, delivery: QueryDelivery) => {
      if (!(await settle(delivery))) return;
      await context.reply(text, "notice");
    };

    const catalog: CatalogSnapshot = await store.loadCatalog(tenantId);
    const currentUnit = catalog.units.find((unit) => unit.id === context.defaultUnitId);
    const today = input.resume?.today ?? clock.today(currentUnit?.timezone);

    const quotaNotice = async () => {
      const month = resolveQueryPeriod({ kind: "this_month" }, today);
      const link = "kind" in month ? deps.appUrl : entriesLink(deps.appUrl, month.period);
      logger.info({ inboundMessageId: messageId }, "cota de consultas esgotada");
      await notice(quotaExceededText(link), { outcome: "quota" });
    };
    // Antes de gastar IA. Na retomada a vaga é conferida na admissão, adiante.
    const used = input.resume
      ? 0
      : await measuredRead(() => queries.countOccupied(tenantId, currentQuotaMonth(clock)));
    if (!input.resume && used >= (await deps.quotaFor(tenantId))) return quotaNotice();

    let query = input.resume?.query ?? input.fixed;
    if (!query) {
      const accessible = accessibleUnitIds(context.sender);
      const request: Parameters<QueryInterpreter["interpret"]>[0] = {
        text: input.text,
        units: catalog.units.filter((unit) => accessible.includes(unit.id)).map((u) => u.name),
        today,
        onUsage: (record) => usage.push(record),
        mayCallAgain: () => context.aiAllowed(recordUsage),
      };
      // A pergunta pode ter vindo de áudio ou de legenda.
      if (!(await context.aiAllowed(recordUsage))) return;
      const interpreted = await deps.interpreter.interpret(request);
      if (!interpreted.ok) {
        // Já medida e avisada por `aiAllowed`.
        if (interpreted.error.code === "ai_call_denied") return;
        logger.warn(
          { inboundMessageId: messageId, code: interpreted.error.code },
          "interpretação da consulta falhou",
        );
        await notice(EXTRACTION_FAILED_TEXT, { outcome: "interpret_failed" });
        return;
      }
      if (interpreted.value.kind === "ask") {
        await ask(interpreted.value.question);
        return;
      }
      query = interpreted.value.query;
    }

    const accessibleIds = accessibleUnitIds(context.sender);
    const units = resolveQueryUnits({
      ref: query.unit,
      catalog,
      currentUnitId: context.defaultUnitId,
      accessibleIds,
    });
    if (units.kind === "not_found") {
      // Só as unidades de acesso aparecem: uma de fora nunca é revelada.
      const names = catalog.units
        .filter((unit) => accessibleIds.includes(unit.id))
        .map((unit) => `- ${unit.name}`);
      if (names.length === 0) await notice(UNIT_NOT_FOUND_TEXT, { outcome: "unit_not_found" });
      else await ask(`${UNIT_NOT_FOUND_TEXT}\n${names.join("\n")}`);
      return;
    }
    if (units.kind === "ambiguous") {
      await ask(
        `Qual unidade você quer ver?\n${units.options.map((name) => `- ${name}`).join("\n")}`,
      );
      return;
    }

    const actor = senderToActor(context.sender);
    const access = whatsappQueryAccess(actor, query.query, units.unitIds);
    const denied: QueryDelivery = { outcome: "denied", query, today };
    if (access.kind === "denied") {
      await notice(NO_REPORT_ACCESS_TEXT, denied);
      return;
    }

    const scope: BranchScope = {
      tenantId,
      unitIds: units.unitIds,
      unitLabel: units.label,
      canSeePayroll: access.canSeePayroll,
      catalog,
      appUrl: deps.appUrl,
      queries,
    };
    const askPeriod = (kind: "future" | "too_long") =>
      ask(kind === "too_long" ? TOO_LONG_PERIOD_QUESTION : FUTURE_PERIOD_QUESTION);

    const commonPeriod = async () => {
      const resolved = resolveQueryPeriod(query.period, today);
      if (!("kind" in resolved)) return resolved;
      await askPeriod(resolved.kind);
      return null;
    };

    // Um ramo por tipo, sem padrão: um tipo novo não cai em "meus lançamentos".
    let result: BranchResult;
    switch (query.query) {
      case "summary": {
        const resolved = await commonPeriod();
        if (!resolved) return;
        result = await summaryBranch(scope, resolved);
        break;
      }
      case "my_entries": {
        const resolved = await commonPeriod();
        if (!resolved) return;
        const scoped = entryScopeFor({
          actor,
          userId,
          activeUnitId: context.defaultUnitId ?? "all",
          requestedUnitIds: units.unitIds,
        });
        if (!scoped.ok) {
          await notice(NO_REPORT_ACCESS_TEXT, denied);
          return;
        }
        result = await myEntriesBranch(scope, scoped.value, userId, resolved.period);
        break;
      }
      case "by_category":
      case "by_supplier":
      case "by_payment_method":
      case "by_sales_channel": {
        const resolved = await commonPeriod();
        if (!resolved) return;
        result = await dimensionBranch(scope, query, resolved);
        break;
      }
      case "evolution": {
        const window = resolveEvolutionWindow(query.period, today);
        if ("kind" in window) {
          await askPeriod(window.kind);
          return;
        }
        result = await evolutionBranch(scope, window, today);
        break;
      }
      case "item_price": {
        const window = resolvePriceWindow(query.period, today);
        if ("kind" in window) {
          await askPeriod(window.kind);
          return;
        }
        result = await itemPriceBranch(scope, query.item, window.period);
        break;
      }
      default: {
        const unknown: never = query;
        throw new Error(`tipo de consulta sem ramo: ${(unknown as WhatsappQuery).query}`);
      }
    }
    if (result.kind === "ask") {
      // Pergunta de volta não conta na cota: sem record.
      await ask(result.question);
      return;
    }
    if (!input.resume && !(await stillReads())) return;
    // Vaga e entrega pendente nascem juntas, antes do envio que pode falhar. Na retomada a vaga é
    // conferida de novo: pode ter sido solta e ocupada por outra consulta.
    const admitted = await measuredWrite(
      queries.record({
        id: deps.newId(),
        tenantId,
        userId,
        inboundMessageId: messageId,
        usage,
        ...(answered ? { closePendingQuestionId: answered.id } : {}),
        delivery: { id: deps.newId(), outcome: "report", query, today },
        clock,
      }),
    );
    if (!admitted) return quotaNotice();
    if ((await context.reply(result.text, "report")) !== null) {
      await queries.charge(tenantId, messageId);
    }
  }

  /** Texto de um aviso, recalculado sob o acesso e a cota de agora. */
  async function noticeNow(
    context: RouteContext,
    delivery: Exclude<QueryDelivery, { outcome: "report" | "question" }>,
  ): Promise<string> {
    const { tenantId, userId } = context.sender;
    switch (delivery.outcome) {
      case "interpret_failed":
        return EXTRACTION_FAILED_TEXT;
      case "unit_not_found":
        return UNIT_NOT_FOUND_TEXT;
      case "follow_up":
        return QUERY_FOLLOW_UP_TEXT;
      case "quota": {
        const used = await queries.countOccupied(tenantId, currentQuotaMonth(clock));
        if (used < (await deps.quotaFor(tenantId))) return QUERY_RESEND_TEXT;
        const month = resolveQueryPeriod({ kind: "this_month" }, clock.today());
        return quotaExceededText(
          "kind" in month ? deps.appUrl : entriesLink(deps.appUrl, month.period),
        );
      }
      case "denied": {
        const actor = senderToActor(context.sender);
        const units = resolveQueryUnits({
          ref: delivery.query.unit,
          catalog: await store.loadCatalog(tenantId),
          currentUnitId: context.defaultUnitId,
          accessibleIds: accessibleUnitIds(context.sender),
        });
        const allowed =
          units.kind === "ok" &&
          whatsappQueryAccess(actor, delivery.query.query, units.unitIds).kind === "allowed" &&
          (delivery.query.query !== "my_entries" ||
            entryScopeFor({
              actor,
              userId,
              activeUnitId: context.defaultUnitId ?? "all",
              requestedUnitIds: units.unitIds,
            }).ok);
        return allowed ? QUERY_RESEND_TEXT : NO_REPORT_ACCESS_TEXT;
      }
    }
  }

  async function resume(context: RouteContext, delivery: QueryDelivery): Promise<void> {
    if (!(await context.revalidateRead())) return context.discardUnsentQuestion();
    const { tenantId, userId } = context.sender;
    const messageId = context.message.id;
    if (await store.hasOutbound(tenantId, messageId, "report")) {
      return queries.charge(tenantId, messageId);
    }
    for (const purpose of ["notice", "question"] as const) {
      if (await store.hasOutbound(tenantId, messageId, purpose)) return;
    }
    if (delivery.outcome === "report") {
      return run(context, { text: "", usage: [], resume: delivery });
    }
    if (delivery.outcome !== "question") {
      await context.reply(await noticeNow(context, delivery), "notice");
      return;
    }
    // A pergunta desta mensagem pode ter vencido ou sido cancelada até a retentativa.
    const open = await store.findOpenPendingQuestion({ tenantId, userId, now: clock.now() });
    if (open?.inboundMessageId === messageId) {
      const accessible = accessibleUnitIds(context.sender);
      const bound = isQueryDraft(open.draft) ? open.draft.unitIds : undefined;
      // Sem vínculo conferível o texto não sai: falha fechado.
      if (bound?.every((id) => accessible.includes(id))) {
        await context.reply(open.question, "question");
        return;
      }
      // A pergunta nunca chegou: sai de aberta para a próxima mensagem não virar resposta dela.
      await store.closePendingQuestion(tenantId, open.id, "cancelled");
    }
    await context.reply(QUERY_RESEND_TEXT, "notice");
  }

  return {
    shortcut: (context, input) =>
      run(context, {
        text: "",
        usage: [],
        fixed: {
          query: "summary",
          period: { kind: input.period },
          unit: input.all ? { kind: "all" } : { kind: "current" },
        },
      }),
    freeForm: (context, input) => run(context, input),
    resume,
  };
}
