import {
  type AiUsageRecord,
  accessibleUnitIds,
  type BusinessDate,
  type CatalogSnapshot,
  type Clock,
  type EntryStore,
  entryScopeFor,
  MY_ENTRIES_MAX_LINES,
  myEntriesText,
  NO_REPORT_ACCESS_TEXT,
  type PendingQuestionRecord,
  type QueryInterpreter,
  quotaExceededText,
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

/** A pergunta de volta vale por 24 horas (RF15.R3), como a dos lançamentos. */
const QUESTION_TTL_MS = 24 * 60 * 60 * 1000;
const QUOTA_TIME_ZONE = "America/Sao_Paulo";

/** `[PROVISÓRIO – P08]` */
const FUTURE_PERIOD_QUESTION = "Esse período ainda não aconteceu. De qual período você quer ver?";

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

function panelLink(appUrl: string, period: Period): string {
  return `${appUrl}/lancamentos?from=${period.from}&to=${period.to}`;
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

    const settle = async (open?: { question: string }) => {
      const base = {
        tenantId,
        userId,
        inboundMessageId: messageId,
        entries: [],
        newSuppliers: [],
        usage,
        ...(input.pending
          ? { closePendingQuestion: { id: input.pending.id, status: "answered" as const } }
          : {}),
      };
      if (open) {
        await store.register({
          ...base,
          openPendingQuestion: {
            id: deps.newId(),
            draft: { originalText: input.text },
            question: open.question,
            expiresAt: new Date(clock.now().getTime() + QUESTION_TTL_MS),
          },
        });
      } else if (input.pending) {
        await store.register(base);
      } else if (usage.length > 0) {
        await store.recordAiUsage({ tenantId, inboundMessageId: messageId, usage });
      }
    };
    const ask = async (question: string) => {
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
      const link = "kind" in month ? deps.appUrl : panelLink(deps.appUrl, month.period);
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

    const units = resolveQueryUnits({
      ref: query.unit,
      catalog,
      currentUnitId: context.defaultUnitId,
      accessibleIds: accessibleUnitIds(context.sender),
    });
    if (units.kind === "not_found") {
      await notice(UNIT_NOT_FOUND_TEXT);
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

    const resolved = resolveQueryPeriod(query.period, today);
    if ("kind" in resolved) {
      await ask(FUTURE_PERIOD_QUESTION);
      return;
    }
    const { period, comparison } = resolved;
    const link = panelLink(deps.appUrl, period);

    let text: string;
    if (query.query === "summary") {
      const excludeSensitive = !access.canSeePayroll;
      const [current, previous] = await Promise.all([
        queries.periodSums(tenantId, { unitIds: units.unitIds, period, excludeSensitive }),
        queries.periodSums(tenantId, {
          unitIds: units.unitIds,
          period: comparison,
          excludeSensitive,
        }),
      ]);
      text = summaryText({
        period,
        comparison,
        unitLabel: units.label,
        current,
        previous,
        restricted: excludeSensitive,
      });
    } else {
      const scope = entryScopeFor({
        actor,
        userId,
        activeUnitId: context.defaultUnitId ?? "all",
        requestedUnitIds: units.unitIds,
      });
      if (!scope.ok) {
        await notice(NO_REPORT_ACCESS_TEXT);
        return;
      }
      const listQuery = entryListQuerySchema.parse({
        from: period.from,
        to: period.to,
        sort: "occurred_on",
        dir: "desc",
        limit: MY_ENTRIES_MAX_LINES,
        // Quem só vê o que lançou é filtrado pelo recorte; quem vê tudo pede os próprios aqui.
        ...(scope.value.ownerUserId === null ? { createdBy: userId } : {}),
      });
      const mine = await queries.myEntries(tenantId, scope.value, listQuery);
      text = myEntriesText({
        period,
        unitLabel: units.label,
        lines: mine.rows,
        totals: mine.totals,
        panelLink: link,
      });
    }

    await settle();
    await queries.record({
      id: deps.newId(),
      tenantId,
      userId,
      inboundMessageId: messageId,
      queryKind: query.query,
    });
    await context.reply(text, "report");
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
