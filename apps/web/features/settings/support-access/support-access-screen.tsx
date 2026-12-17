"use client";

import type { SupportAccessState } from "@app/core/contracts";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/api/client";
import { formatInstant } from "@/lib/format";
import {
  type SupportAccessScope,
  useSupportAccess,
  useSupportAccessAction,
} from "./use-support-access";

const ERROR_TEXT = "Não foi possível concluir. Tente de novo.";
const READ_ONLY_TEXT = "Conta somente leitura: não é possível autorizar. Você ainda pode revogar.";

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 403) {
    const code = (error.body as { code?: unknown } | undefined)?.code;
    if (code === "account_read_only") return READ_ONLY_TEXT;
  }
  return ERROR_TEXT;
}

const MONTH_LABEL = /^(\d{4})-(\d{2})$/;

/** "2026-12" como "12/2026". */
function monthText(month: string): string {
  const match = MONTH_LABEL.exec(month);
  return match ? `${match[2]}/${match[1]}` : month;
}

function Views({ views }: { views: SupportAccessState["views"] }) {
  if (views.length === 0) {
    return <p className="text-sm">Ninguém da equipe leu os lançamentos até agora.</p>;
  }
  return (
    <ul aria-label="Acessos da equipe" className="flex flex-col gap-2">
      {views.map((view) => (
        <li
          key={`${view.viewedAt}-${view.staffName}-${view.reason}`}
          className="flex flex-col gap-0.5 rounded-lg border p-3 text-sm"
        >
          <span className="font-medium break-words">{view.staffName}</span>
          <span className="text-muted-foreground">
            {formatInstant(view.viewedAt)} · lançamentos de {monthText(view.month)}
          </span>
          <span className="break-words">Motivo: {view.reason}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Acesso do suporte (RF38.R3, C15): o dono autoriza a equipe a ler os lançamentos por 24 horas e
 * pode revogar quando quiser. O texto explica o que a equipe vê e o que nunca vê.
 */
export function SupportAccessScreen({ scope }: { scope: SupportAccessScope }) {
  const query = useSupportAccess(scope);
  const authorize = useSupportAccessAction(scope, "authorize");
  const revoke = useSupportAccessAction(scope, "revoke");
  // Trava síncrona: o `disabled` só vale depois do próximo render.
  const sending = useRef(false);

  function run(action: typeof authorize) {
    if (sending.current) return;
    sending.current = true;
    action.mutate(undefined, {
      onSettled: () => {
        sending.current = false;
      },
    });
  }

  const error = authorize.error ?? revoke.error;
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Acesso do suporte</h1>
      <p className="text-sm">
        Se precisar de ajuda, você pode deixar a equipe do produto ler os lançamentos e os totais da
        sua empresa por 24 horas. Ela nunca vê a folha de pagamento, nem o texto, o áudio ou a foto
        das suas mensagens. Cada leitura fica registrada aqui, com o nome da pessoa e o motivo, e
        você pode revogar o acesso quando quiser.
      </p>
      {query.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : query.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm text-destructive">
            Não foi possível carregar. Tente de novo.
          </p>
          <Button variant="outline" onClick={() => void query.refetch()}>
            Tentar de novo
          </Button>
        </div>
      ) : (
        <>
          <div className="flex flex-col items-start gap-3 rounded-lg border p-4">
            {query.data.grant === null ? (
              <p className="text-sm">O suporte não tem autorização para ler seus lançamentos.</p>
            ) : (
              <p className="text-sm">
                Autorizado até <strong>{formatInstant(query.data.grant.expiresAt)}</strong>.
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {errorText(error)}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button disabled={authorize.isPending} onClick={() => run(authorize)}>
                {query.data.grant === null ? "Autorizar por 24 horas" : "Renovar por 24 horas"}
              </Button>
              {query.data.grant !== null && (
                <Button variant="outline" disabled={revoke.isPending} onClick={() => run(revoke)}>
                  Revogar
                </Button>
              )}
            </div>
          </div>
          <section className="flex flex-col gap-2">
            <h2 className="font-medium">Acessos da equipe</h2>
            <Views views={query.data.views} />
          </section>
        </>
      )}
    </section>
  );
}
