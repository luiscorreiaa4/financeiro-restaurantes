"use client";

import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export type InvoiceBadgeVariant = "default" | "secondary" | "destructive" | "outline";

export interface InvoiceItemAction {
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export interface InvoiceItem {
  id: string;
  referenceLabel: string;
  dateLabel: string;
  amountLabel: string;
  statusLabel: string;
  statusVariant?: InvoiceBadgeVariant;
  note?: string;
  action?: InvoiceItemAction;
}

export interface InvoiceColumnLabels {
  reference: string;
  date: string;
  amount: string;
  status: string;
  action: string;
}

export type InvoiceListState =
  | {
      status: "loading";
      message: string;
    }
  | {
      status: "empty";
      title: string;
      description: string;
    }
  | {
      status: "unavailable";
      title: string;
      description: string;
      retryLabel?: string;
      retrying?: boolean;
      onRetry?: () => void;
    }
  | {
      status: "error";
      title: string;
      description: string;
      retryLabel: string;
      retrying?: boolean;
      onRetry: () => void;
    }
  | {
      status: "ready";
      items: readonly InvoiceItem[];
      emptyTitle?: string;
      emptyDescription?: string;
    };

export interface InvoiceListProps {
  title: string;
  description?: string;
  headingLevel?: "h2" | "h3";
  columns?: InvoiceColumnLabels;
  state: InvoiceListState;
}

const DEFAULT_COLUMNS: InvoiceColumnLabels = {
  reference: "Referência",
  date: "Data",
  amount: "Valor",
  status: "Situação",
  action: "Ação",
};

// Alvo de toque de 44 px apenas em tela de toque (apps/web/CLAUDE.md).
const TOUCH_TARGET_CLASS = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";

export function InvoiceList({
  title,
  description,
  headingLevel = "h2",
  columns = DEFAULT_COLUMNS,
  state,
}: InvoiceListProps) {
  const headingId = useId();
  const Heading = headingLevel;

  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <Card className="min-w-0">
        <CardHeader className="min-w-0">
          <CardTitle>
            <Heading id={headingId} className="font-heading text-base leading-snug font-medium">
              {title}
            </Heading>
          </CardTitle>
          {description ? <CardDescription>{description}</CardDescription> : null}
        </CardHeader>
        <CardContent className="min-w-0">
          {state.status === "loading" ? (
            <div role="status" aria-busy="true" className="space-y-3 py-2">
              <div className="h-4 w-2/3 animate-pulse rounded bg-muted" aria-hidden="true" />
              <div className="h-11 w-full animate-pulse rounded bg-muted" aria-hidden="true" />
              <div className="h-11 w-full animate-pulse rounded bg-muted" aria-hidden="true" />
              <p className="text-sm text-muted-foreground">{state.message}</p>
            </div>
          ) : null}

          {state.status === "empty" ? (
            <div className="rounded-lg border border-dashed border-border p-4">
              <p className="text-sm font-medium text-foreground">{state.title}</p>
              <p className="mt-1 text-sm break-words text-muted-foreground">{state.description}</p>
            </div>
          ) : null}

          {state.status === "unavailable" ? (
            <div className="rounded-lg border border-border bg-muted/40 p-4">
              <p className="text-sm font-medium text-foreground">{state.title}</p>
              <p className="mt-1 text-sm break-words text-muted-foreground">{state.description}</p>
              {state.onRetry && state.retryLabel ? (
                <div className="mt-4">
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_TARGET_CLASS}
                    disabled={state.retrying}
                    onClick={state.onRetry}
                  >
                    {state.retryLabel}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {state.status === "error" ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/5 p-4"
            >
              <p className="text-sm font-medium text-foreground">{state.title}</p>
              <p className="mt-1 text-sm break-words text-muted-foreground">{state.description}</p>
              <div className="mt-4">
                <Button
                  type="button"
                  variant="outline"
                  className={TOUCH_TARGET_CLASS}
                  disabled={state.retrying}
                  onClick={state.onRetry}
                >
                  {state.retryLabel}
                </Button>
              </div>
            </div>
          ) : null}

          {state.status === "ready" ? (
            state.items.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-4">
                <p className="text-sm font-medium text-foreground">
                  {state.emptyTitle ?? "Nenhuma fatura encontrada"}
                </p>
                <p className="mt-1 text-sm break-words text-muted-foreground">
                  {state.emptyDescription ?? "Quando houver cobranças, elas aparecerão aqui."}
                </p>
              </div>
            ) : (
              <>
                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full border-collapse text-left text-sm">
                    <caption className="sr-only">{title}</caption>
                    <thead>
                      <tr className="border-b border-border text-xs font-medium text-muted-foreground">
                        <th scope="col" className="px-3 py-2.5">
                          {columns.reference}
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          {columns.date}
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right">
                          {columns.amount}
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          {columns.status}
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right">
                          {columns.action}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {state.items.map((item) => (
                        <tr key={item.id} className="align-middle">
                          <td className="px-3 py-3 font-medium text-foreground">
                            <div className="break-words">{item.referenceLabel}</div>
                            {item.note ? (
                              <div className="mt-0.5 text-xs font-normal break-words text-muted-foreground">
                                {item.note}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-3 py-3 whitespace-nowrap text-muted-foreground">
                            {item.dateLabel}
                          </td>
                          <td className="px-3 py-3 text-right whitespace-nowrap font-medium tabular-nums text-foreground">
                            {item.amountLabel}
                          </td>
                          <td className="px-3 py-3">
                            <Badge variant={item.statusVariant ?? "secondary"}>
                              {item.statusLabel}
                            </Badge>
                          </td>
                          <td className="px-3 py-3 text-right">
                            {item.action ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className={TOUCH_TARGET_CLASS}
                                aria-label={item.action.ariaLabel}
                                disabled={item.action.disabled}
                                onClick={item.action.onSelect}
                              >
                                {item.action.label}
                              </Button>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <ul className="grid grid-cols-1 gap-3 md:hidden" aria-label={title}>
                  {state.items.map((item) => (
                    <li
                      key={item.id}
                      className="min-w-0 rounded-xl border border-border bg-background p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium break-words text-foreground">
                            {item.referenceLabel}
                          </p>
                          {item.note ? (
                            <p className="mt-0.5 text-xs break-words text-muted-foreground">
                              {item.note}
                            </p>
                          ) : null}
                        </div>
                        <Badge variant={item.statusVariant ?? "secondary"}>
                          {item.statusLabel}
                        </Badge>
                      </div>
                      <dl className="mt-3 grid grid-cols-1 gap-2 border-t border-border pt-3 text-sm">
                        <div className="flex items-baseline justify-between gap-3">
                          <dt className="text-muted-foreground">{columns.date}</dt>
                          <dd className="min-w-0 text-right break-words text-foreground">
                            {item.dateLabel}
                          </dd>
                        </div>
                        <div className="flex items-baseline justify-between gap-3">
                          <dt className="text-muted-foreground">{columns.amount}</dt>
                          <dd className="min-w-0 text-right font-medium tabular-nums break-words text-foreground">
                            {item.amountLabel}
                          </dd>
                        </div>
                      </dl>
                      {item.action ? (
                        <div className="mt-3">
                          <Button
                            type="button"
                            variant="outline"
                            className={`w-full ${TOUCH_TARGET_CLASS}`}
                            aria-label={item.action.ariaLabel}
                            disabled={item.action.disabled}
                            onClick={item.action.onSelect}
                          >
                            {item.action.label}
                          </Button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </>
            )
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}
