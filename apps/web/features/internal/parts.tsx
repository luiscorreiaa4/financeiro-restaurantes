"use client";

import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { internalErrorMessage } from "./internal-api";

const NUMBER = new Intl.NumberFormat("pt-BR");
export const formatCount = (value: number) => NUMBER.format(value);

const MONTH = /^(19|20)\d{2}-(0[1-9]|1[0-2])$/;

/** Marca de alerta de custo. Borda vermelha e texto normal: o selo vermelho não passa no contraste. */
export function AlertMark({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <Badge variant="outline" className="border-destructive">
      Alerta de custo
    </Badge>
  );
}

/** Mês da URL (`?mes=AAAA-MM`); ausente ou inválido volta ao mês corrente. */
export function monthParam(params: URLSearchParams, current: string): string {
  const month = params.get("mes");
  return month !== null && MONTH.test(month) ? month : current;
}

export function MonthField({
  value,
  onChange,
}: {
  value: string;
  onChange: (month: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="internal-month" className="text-xs font-medium text-muted-foreground">
        Mês
      </label>
      <input
        id="internal-month"
        type="month"
        value={value}
        min="1900-01"
        max="2099-12"
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-fit rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
      />
    </div>
  );
}

type QueryState<T> = {
  data: T | undefined;
  error: unknown;
  isError: boolean;
  refetch: () => unknown;
};

/** Carregando, erro (texto fixo por código) ou o conteúdo. */
export function QueryBlock<T>({
  query,
  children,
}: {
  query: QueryState<T>;
  children: (data: T) => ReactNode;
}) {
  if (query.isError) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-lg border p-4">
        <p role="alert" className="text-sm text-destructive">
          {internalErrorMessage(query.error)}
        </p>
        <Button variant="outline" onClick={() => void query.refetch()}>
          Tentar de novo
        </Button>
      </div>
    );
  }
  if (query.data === undefined) {
    return (
      <p role="status" aria-busy="true" className="text-sm">
        Carregando…
      </p>
    );
  }
  return <>{children(query.data)}</>;
}

/** Um número com o seu rótulo, dentro de um `dl`. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words">{children}</dd>
    </div>
  );
}

export function Facts({ name, children }: { name: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: grupo de fatos, não um conjunto de campos de formulário.
    <div role="group" aria-label={name} className="rounded-lg border p-3">
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-5">{children}</dl>
    </div>
  );
}
