"use client";

import type { DreDetail } from "@app/core/contracts";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useMemo } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { BlockBoundary } from "@/features/dashboard/block-boundary";
import { browserApi } from "@/lib/api/browser-client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { useIsClient } from "@/lib/use-is-client";
import { type DreApi, dreApi } from "./dre-api";
import { type DreParams, parseDreParams, serializeDreParams } from "./dre-params";
import { DreTable } from "./dre-table";
import { useDre } from "./use-dre";

const MONTH_NAMES = [
  "Janeiro",
  "Fevereiro",
  "Março",
  "Abril",
  "Maio",
  "Junho",
  "Julho",
  "Agosto",
  "Setembro",
  "Outubro",
  "Novembro",
  "Dezembro",
] as const;

/** "2026-11" → "Novembro/2026". */
export function monthTitle(month: string): string {
  const name = MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? month;
  return `${name}/${month.slice(0, 4)}`;
}

const DETAIL_LABELS: Record<DreDetail, string> = { groups: "Grupos", categories: "Categorias" };
const DETAIL_ORDER: readonly DreDetail[] = ["groups", "categories"];

type DreCtx = { tenantId: string; unitId: string };

function Body({ ctx, api, params }: { ctx: DreCtx; api: DreApi; params: DreParams }) {
  const { data: report } = useDre(ctx, api, params);
  return (
    <>
      {report.isEmpty ? (
        <p className="rounded-lg border p-4 text-sm">
          Nenhum lançamento em {monthTitle(report.month)}. Lance receitas e despesas pelo WhatsApp
          ou pelo painel para ver a DRE.
        </p>
      ) : null}
      <DreTable report={report} />
      {report.recurringMissing.length > 0 ? (
        <section className="rounded-lg border p-3 text-sm">
          <h2 className="font-medium">Sem lançamento este mês</h2>
          <p className="text-xs text-muted-foreground">
            Despesas que apareceram nos três meses anteriores. Informativo.
          </p>
          <ul className="mt-2 list-disc pl-5">
            {report.recurringMissing.map((item) => (
              <li key={item.label}>{item.label}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/** Corpo da tela, sem a sessão: recebe a empresa/unidade ativas e o cliente da API. */
export function DreView({ ctx, api, today }: { ctx: DreCtx; api: DreApi; today: string }) {
  const isClient = useIsClient();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const text = search.toString();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `text` é o texto de `search`; o objeto muda a cada render.
  const params = useMemo(() => parseDreParams(search, today), [text, today]);
  const go = (next: DreParams) => router.push(`${pathname}?${serializeDreParams(next)}`);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">DRE gerencial: {monthTitle(params.month)}</h1>
        <p className="text-sm text-muted-foreground">Relatório gerencial, sem valor fiscal.</p>
      </div>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="dre-month" className="text-xs font-medium text-muted-foreground">
            Mês
          </label>
          <input
            id="dre-month"
            type="month"
            value={params.month}
            min="1900-01"
            max="2099-12"
            onChange={(event) => {
              // `parseDreParams` descarta valor inválido (campo apagado) e volta ao mês corrente.
              go(parseDreParams(new URLSearchParams({ month: event.target.value }), today));
            }}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
          />
        </div>
        <fieldset aria-label="Detalhamento" className="m-0 flex gap-1 border-0 p-0">
          {DETAIL_ORDER.map((detail) => (
            <button
              key={detail}
              type="button"
              aria-pressed={params.detail === detail}
              onClick={() => go({ ...params, detail })}
              className="h-9 rounded-md border px-3 text-sm aria-pressed:bg-primary aria-pressed:text-primary-foreground pointer-coarse:min-h-11"
            >
              {DETAIL_LABELS[detail]}
            </button>
          ))}
        </fieldset>
      </div>
      {isClient ? (
        <BlockBoundary title="DRE">
          <Body ctx={ctx} api={api} params={params} />
        </BlockBoundary>
      ) : (
        // Os dados do tenant vêm da API pelo navegador: sem consulta no servidor.
        <Skeleton className="h-64 w-full" />
      )}
    </section>
  );
}

/** DRE gerencial na tela (RF28). O estado mora na URL e a tela só formata o que o servidor montou. */
export function DreScreen({ me, today }: { me: FullMe; today: string }) {
  const api = useMemo(() => dreApi(browserApi(() => contextHeaderOf(me))), [me]);
  const ctx = { tenantId: me.context.tenantId, unitId: me.context.unitId };
  return (
    // `useSearchParams` exige um limite de Suspense na página.
    <Suspense fallback={null}>
      <DreView ctx={ctx} api={api} today={today} />
    </Suspense>
  );
}
