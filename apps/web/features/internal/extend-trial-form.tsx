"use client";

import { TRIAL_EXTENSION_MAX_DAYS, TRIAL_EXTENSION_MIN_DAYS } from "@app/core";
import type { InternalAccountDetail } from "@app/core/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatInstant } from "@/lib/format";
import { type InternalApi, internalErrorMessage } from "./internal-api";
import { ACCOUNT_STATUS_LABELS } from "./labels";
import { internalKeys } from "./use-internal";

/**
 * Estender o teste só move o fim do teste (C10): a situação da conta não muda aqui. A tela mostra a
 * situação ao lado porque estender uma conta fora de teste não a reativa (a F9 decide o resto).
 */
export function ExtendTrialForm({
  accountId,
  status,
  api,
}: {
  accountId: string;
  status: InternalAccountDetail["status"];
  api: InternalApi;
}) {
  const queryClient = useQueryClient();
  const [days, setDays] = useState("7");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const sending = useRef(false);

  const extend = useMutation({
    mutationFn: (value: number) => api.extendTrial(accountId, value),
    onSuccess: (result) => {
      queryClient.setQueryData<InternalAccountDetail>(internalKeys.account(accountId), (old) =>
        old === undefined ? old : { ...old, trialEndsAt: result.trialEndsAt },
      );
      setMessage({ kind: "ok", text: `Teste até ${formatInstant(result.trialEndsAt)}.` });
    },
    onError: (error) => setMessage({ kind: "error", text: internalErrorMessage(error) }),
    onSettled: () => {
      sending.current = false;
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    const typed = days.trim();
    const value = /^\d{1,3}$/.test(typed) ? Number(typed) : Number.NaN;
    if (
      !Number.isInteger(value) ||
      value < TRIAL_EXTENSION_MIN_DAYS ||
      value > TRIAL_EXTENSION_MAX_DAYS
    ) {
      setMessage({
        kind: "error",
        text: `Digite de ${TRIAL_EXTENSION_MIN_DAYS} a ${TRIAL_EXTENSION_MAX_DAYS} dias.`,
      });
      return;
    }
    sending.current = true;
    setMessage(null);
    extend.mutate(value);
  }

  return (
    <section className="flex flex-col gap-2" aria-labelledby="extend-trial-title">
      <h2 id="extend-trial-title" className="font-medium">
        Estender o teste
      </h2>
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border p-3" noValidate>
        <div className="flex flex-col gap-1">
          <label htmlFor="extend-days" className="text-sm font-medium">
            Dias a acrescentar
          </label>
          <Input
            id="extend-days"
            inputMode="numeric"
            value={days}
            onChange={(event) => setDays(event.target.value)}
            className="w-32"
          />
          <p className="text-xs text-muted-foreground">
            Situação da conta: {ACCOUNT_STATUS_LABELS[status]}. Estender só move o fim do teste; não
            muda a situação.
          </p>
        </div>
        {message && (
          <p
            role={message.kind === "error" ? "alert" : "status"}
            className={message.kind === "error" ? "text-sm text-destructive" : "text-sm"}
          >
            {message.text}
          </p>
        )}
        <Button type="submit" className="w-fit" disabled={extend.isPending}>
          Estender teste
        </Button>
      </form>
    </section>
  );
}
