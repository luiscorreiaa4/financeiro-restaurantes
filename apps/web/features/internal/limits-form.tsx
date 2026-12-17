"use client";

import { formatUsdMicros, parseUsdMicrosInput } from "@app/core";
import {
  type InternalAccountDetail,
  type InternalLimitsBody,
  QUERIES_PER_MONTH_MAX,
  USD_MICROS_LIMIT_MAX,
} from "@app/core/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type InternalApi, internalErrorMessage } from "./internal-api";
import { formatCount } from "./parts";
import { internalKeys } from "./use-internal";

type Limits = InternalAccountDetail["limits"];

/** Micro-dólar inteiro como texto digitável ("2,5"), só com aritmética de inteiros. */
export function microsToInput(micros: number | null): string {
  if (micros === null) return "";
  const whole = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000)
    .padStart(6, "0")
    .replace(/0+$/, "");
  return fraction === "" ? String(whole) : `${whole},${fraction}`;
}

type Parsed = { ok: true; body: InternalLimitsBody } | { ok: false; error: string };

function parseUsd(text: string, label: string): { value: number | null; error?: string } {
  if (text.trim() === "") return { value: null };
  const parsed = parseUsdMicrosInput(text);
  if (!parsed.ok || parsed.value > USD_MICROS_LIMIT_MAX) {
    return {
      value: null,
      error: `${label}: digite um valor em dólar, como 2,50 (até US$ 1.000.000).`,
    };
  }
  return { value: parsed.value };
}

export function parseLimitsForm(fields: {
  monthly: string;
  perMessage: string;
  queries: string;
}): Parsed {
  const monthly = parseUsd(fields.monthly, "Limite mensal");
  if (monthly.error) return { ok: false, error: monthly.error };
  const perMessage = parseUsd(fields.perMessage, "Referência por mensagem");
  if (perMessage.error) return { ok: false, error: perMessage.error };
  let queries: number | null = null;
  const typed = fields.queries.trim();
  if (typed !== "") {
    if (!/^\d{1,10}$/.test(typed) || Number(typed) > QUERIES_PER_MONTH_MAX) {
      return { ok: false, error: "Consultas por mês: digite um número inteiro, sem sinal." };
    }
    queries = Number(typed);
  }
  return {
    ok: true,
    body: {
      monthlyLimitUsdMicros: monthly.value,
      perMessageRefUsdMicros: perMessage.value,
      queriesPerMonth: queries,
    },
  };
}

/**
 * Limites próprios da empresa (C11): campo vazio usa o padrão. O custo é digitado em dólar e vai em
 * micro-dólar inteiro (nunca float); o valor que vale de fato é o que o servidor devolveu.
 */
export function LimitsForm({
  accountId,
  limits,
  api,
}: {
  accountId: string;
  limits: Limits;
  api: InternalApi;
}) {
  const queryClient = useQueryClient();
  const [monthly, setMonthly] = useState(microsToInput(limits.overrides.monthlyLimitUsdMicros));
  const [perMessage, setPerMessage] = useState(
    microsToInput(limits.overrides.perMessageRefUsdMicros),
  );
  const [queries, setQueries] = useState(
    limits.overrides.queriesPerMonth === null ? "" : String(limits.overrides.queriesPerMonth),
  );
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  // Trava síncrona: o `disabled` só vale depois do próximo render.
  const sending = useRef(false);

  const save = useMutation({
    mutationFn: (body: InternalLimitsBody) => api.setLimits(accountId, body),
    onSuccess: (saved) => {
      queryClient.setQueryData<InternalAccountDetail>(internalKeys.account(accountId), (old) =>
        old === undefined ? old : { ...old, limits: saved },
      );
      setMonthly(microsToInput(saved.overrides.monthlyLimitUsdMicros));
      setPerMessage(microsToInput(saved.overrides.perMessageRefUsdMicros));
      setQueries(
        saved.overrides.queriesPerMonth === null ? "" : String(saved.overrides.queriesPerMonth),
      );
      setMessage({ kind: "ok", text: "Limites salvos." });
    },
    onError: (error) => setMessage({ kind: "error", text: internalErrorMessage(error) }),
    onSettled: () => {
      sending.current = false;
    },
  });

  function send(body: InternalLimitsBody) {
    if (sending.current) return;
    sending.current = true;
    setMessage(null);
    save.mutate(body);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = parseLimitsForm({ monthly, perMessage, queries });
    if (!parsed.ok) {
      setMessage({ kind: "error", text: parsed.error });
      return;
    }
    send(parsed.body);
  }

  const { effective } = limits;
  return (
    <section className="flex flex-col gap-2" aria-labelledby="limits-title">
      <h2 id="limits-title" className="font-medium">
        Limites
      </h2>
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border p-3" noValidate>
        <div className="flex flex-col gap-1">
          <label htmlFor="limit-monthly" className="text-sm font-medium">
            Limite mensal de custo de IA (US$)
          </label>
          <Input
            id="limit-monthly"
            inputMode="decimal"
            value={monthly}
            onChange={(event) => setMonthly(event.target.value)}
            placeholder={`Padrão: ${formatUsdMicros(effective.monthlyLimitUsdMicros, 2)}`}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="limit-per-message" className="text-sm font-medium">
            Referência de custo por mensagem (US$)
          </label>
          <Input
            id="limit-per-message"
            inputMode="decimal"
            value={perMessage}
            onChange={(event) => setPerMessage(event.target.value)}
            placeholder={`Padrão: ${formatUsdMicros(effective.perMessageRefUsdMicros, 4)}`}
          />
          <p className="text-xs text-muted-foreground">
            O alerta por mensagem só vale com {formatCount(effective.perMessageMinMessages)} ou mais
            mensagens no mês.
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="limit-queries" className="text-sm font-medium">
            Consultas por mês
          </label>
          <Input
            id="limit-queries"
            inputMode="numeric"
            value={queries}
            onChange={(event) => setQueries(event.target.value)}
            placeholder={`Padrão: ${formatCount(effective.queriesPerMonth)}`}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Campo vazio usa o padrão. O limite de custo só gera alerta: não bloqueia o cliente.
        </p>
        {message && (
          <p
            role={message.kind === "error" ? "alert" : "status"}
            className={message.kind === "error" ? "text-sm text-destructive" : "text-sm"}
          >
            {message.text}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={save.isPending}>
            Salvar limites
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() =>
              send({
                monthlyLimitUsdMicros: null,
                perMessageRefUsdMicros: null,
                queriesPerMonth: null,
              })
            }
          >
            Voltar ao padrão
          </Button>
        </div>
      </form>
    </section>
  );
}
