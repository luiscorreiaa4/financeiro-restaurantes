import {
  type AiUsageRecord,
  accessibleUnitIds,
  type BusinessDate,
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
  type QueryInterpreter,
  quotaExceededText,
  resolveEvolutionWindow,
  resolvePriceWindow,
  resolveQueryPeriod,
  resolveQueryUnits,
  senderToActor,
  summaryText,
  UNIT_NOT_FOUND_TEXT,
  WHATSAPP_QUERIES_PER_MONTH,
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

/** A pergunta de volta vale por 24 horas (RF15.R3), como a dos lançamentos. */
const QUESTION_TTL_MS = 24 * 60 * 60 * 1000;
const QUOTA_TIME_ZONE = "America/Sao_Paulo";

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

/** Rascunho da pergunta de volta de uma consulta (RF20.Obs3): guarda o texto original. */
export interface QueryPendingDraft {
  readonly kind: "query";
  readonly originalText: string;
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
}

/** Diferença entre o relógio do fuso e o UTC no instante dado, em milissegundos. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** Instante UTC em que o mês de `today` começa no fuso (a cota conta daí em diante). */
export function monthStartInstant(today: BusinessDate, timeZone = QUOTA_TIME_ZONE): Date {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const guess = Date.UTC(year, month - 1, 1);
  const first = guess - zoneOffsetMs(guess, timeZone);
  // Reconfere com o deslocamento do próprio instante achado (mudança de horário no meio).
  return new Date(guess - zoneOffsetMs(first, timeZone));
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
    },
  ): Promise<void> {
    const { tenantId, userId } = context.sender;
    const messageId = context.message.id;
    const usage = input.usage;

    if (await store.hasOutbound(tenantId, messageId, "report")) return;

    // Só a pergunta de uma consulta é respondida aqui. A de um lançamento continua aberta: a
    // consulta é respondida sem descartar o lançamento que espera um dado.
    const answered = input.pending && isQueryDraft(input.pending.draft) ? input.pending : undefined;
    const entryQuestionOpen = input.pending !== undefined && answered === undefined;

    const settle = async (open?: { question: string }) => {
      const base = {
        tenantId,
        userId,
        inboundMessageId: messageId,
        entries: [],
        newSuppliers: [],
        usage,
        ...(answered
          ? { closePendingQuestion: { id: answered.id, status: "answered" as const } }
          : {}),
      };
      if (open) {
        await store.register({
          ...base,
          openPendingQuestion: {
            id: deps.newId(),
            draft: { kind: "query", originalText: input.text } satisfies QueryPendingDraft,
            question: open.question,
            expiresAt: new Date(clock.now().getTime() + QUESTION_TTL_MS),
          },
        });
      } else if (answered) {
        await store.register(base);
      } else if (usage.length > 0) {
        await store.recordAiUsage({ tenantId, inboundMessageId: messageId, usage });
      }
    };
    const ask = async (question: string) => {
      if (entryQuestionOpen) {
        // Uma pergunta aberta por pessoa (RF15.R8): a do lançamento fica e esta vai como aviso.
        await settle();
        await context.reply(`${question}\n\n${PENDING_ENTRY_STILL_OPEN_HINT}`, "notice");
        return;
      }
      const text = `${question}\n\n${OPEN_QUESTION_HINT}`;
      await settle({ question: text });
      await context.reply(text, "question");
    };
    const notice = async (text: string) => {
      await settle();
      await context.reply(text, "notice");
    };

    const catalog: CatalogSnapshot = await store.loadCatalog(tenantId);
    const currentUnit = catalog.units.find((unit) => unit.id === context.defaultUnitId);
    const today = clock.today(currentUnit?.timezone);

    const used = await queries.countSince(
      tenantId,
      monthStartInstant(clock.today(QUOTA_TIME_ZONE)),
    );
    if (used >= WHATSAPP_QUERIES_PER_MONTH) {
      const month = resolveQueryPeriod({ kind: "this_month" }, today);
      const link = "kind" in month ? deps.appUrl : entriesLink(deps.appUrl, month.period);
      logger.info({ inboundMessageId: messageId }, "cota de consultas esgotada");
      await notice(quotaExceededText(link));
      return;
    }

    let query = input.fixed;
    if (!query) {
      const accessible = accessibleUnitIds(context.sender);
      const interpreted = await deps.interpreter.interpret({
        text: input.text,
        units: catalog.units.filter((unit) => accessible.includes(unit.id)).map((u) => u.name),
        today,
        onUsage: (record) => usage.push(record),
      });
      if (!interpreted.ok) {
        logger.warn(
          { inboundMessageId: messageId, code: interpreted.error.code },
          "interpretação da consulta falhou",
        );
        await notice(EXTRACTION_FAILED_TEXT);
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
      if (names.length === 0) await notice(UNIT_NOT_FOUND_TEXT);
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
    if (access.kind === "denied") {
      await notice(NO_REPORT_ACCESS_TEXT);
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
          await notice(NO_REPORT_ACCESS_TEXT);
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
    await settle();
    await queries.record({
      id: deps.newId(),
      tenantId,
      userId,
      inboundMessageId: messageId,
      queryKind: query.query,
    });
    await context.reply(result.text, "report");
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
  };
}
