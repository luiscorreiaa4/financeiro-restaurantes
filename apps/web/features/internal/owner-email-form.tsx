"use client";

import { IDENTITY_METHODS } from "@app/core";
import {
  IDENTITY_NOTE_MAX,
  type InternalAccountDetail,
  type InternalOwnerEmailBody,
} from "@app/core/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { formatInstant } from "@/lib/format";
import { type InternalApi, internalErrorCode, internalErrorMessage } from "./internal-api";
import { IDENTITY_METHOD_LABELS } from "./labels";
import { internalKeys } from "./use-internal";

type Pending = { changeId: string; expiresAt: string; userId: string; newEmail: string };

const FIELD =
  "h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11";

/**
 * Troca do e-mail do dono pelo suporte (RF03.Obs3, C12). Dois passos: a equipe registra como
 * confirmou a identidade e o e-mail novo; o sistema manda um código a esse e-mail; o dono dita o
 * código e a equipe o digita. O código nunca aparece na tela da equipe antes disso.
 */
export function OwnerEmailForm({
  accountId,
  members,
  api,
}: {
  accountId: string;
  members: InternalAccountDetail["members"];
  api: InternalApi;
}) {
  const queryClient = useQueryClient();
  const owners = members.filter((member) => member.role === "owner" && member.status === "active");
  const [userId, setUserId] = useState(owners[0]?.userId ?? "");
  const [newEmail, setNewEmail] = useState("");
  const [method, setMethod] = useState<InternalOwnerEmailBody["identityMethod"]>(
    IDENTITY_METHODS[0],
  );
  const [note, setNote] = useState("");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const sending = useRef(false);

  const request = useMutation({
    mutationFn: (body: InternalOwnerEmailBody) => api.requestOwnerEmail(accountId, body),
    onSuccess: (result, body) => {
      setPending({ ...result, userId: body.userId, newEmail: body.newEmail });
      setCode("");
      setMessage({
        kind: "ok",
        text: `Código enviado ao e-mail novo. Vale até ${formatInstant(result.expiresAt)}.`,
      });
    },
    onError: (error) => setMessage({ kind: "error", text: internalErrorMessage(error) }),
    onSettled: () => {
      sending.current = false;
    },
  });

  const confirm = useMutation({
    mutationFn: (input: { changeId: string; code: string }) =>
      api.confirmOwnerEmail(accountId, input),
    onSuccess: () => {
      const changed = pending;
      queryClient.setQueryData<InternalAccountDetail>(internalKeys.account(accountId), (old) =>
        old === undefined || changed === null
          ? old
          : {
              ...old,
              members: old.members.map((member) =>
                member.userId === changed.userId
                  ? { ...member, email: changed.newEmail.trim().toLowerCase() }
                  : member,
              ),
            },
      );
      setPending(null);
      setNewEmail("");
      setNote("");
      setCode("");
      setMessage({
        kind: "ok",
        text: "E-mail trocado. O dono foi desconectado e os dois endereços receberam um aviso.",
      });
    },
    onError: (error) => {
      setMessage({ kind: "error", text: internalErrorMessage(error) });
      // Pedido vencido ou esgotado não tem volta: recomeçar do primeiro passo.
      const code = internalErrorCode(error);
      if (code === "too_many_attempts" || code === "expired" || code === "not_found") {
        setPending(null);
      }
    },
    onSettled: () => {
      sending.current = false;
    },
  });

  function submitRequest(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    if (userId === "" || newEmail.trim() === "" || note.trim() === "") {
      setMessage({
        kind: "error",
        text: "Escolha o dono e preencha o e-mail novo e como a identidade foi confirmada.",
      });
      return;
    }
    sending.current = true;
    setMessage(null);
    request.mutate({ userId, newEmail, identityMethod: method, identityNote: note });
  }

  function submitConfirm(event: FormEvent) {
    event.preventDefault();
    if (sending.current || pending === null) return;
    if (!/^\d{6}$/.test(code.trim())) {
      setMessage({ kind: "error", text: "Digite o código de 6 números que o dono recebeu." });
      return;
    }
    sending.current = true;
    setMessage(null);
    confirm.mutate({ changeId: pending.changeId, code: code.trim() });
  }

  if (owners.length === 0) {
    return (
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Trocar o e-mail do dono</h2>
        <p className="text-sm text-muted-foreground">Esta empresa não tem dono ativo.</p>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-2" aria-labelledby="owner-email-title">
      <h2 id="owner-email-title" className="font-medium">
        Trocar o e-mail do dono
      </h2>
      {pending === null ? (
        <form
          onSubmit={submitRequest}
          className="flex flex-col gap-3 rounded-lg border p-3"
          noValidate
        >
          <div className="flex flex-col gap-1">
            <label htmlFor="owner-email-user" className="text-sm font-medium">
              Dono
            </label>
            <select
              id="owner-email-user"
              value={userId}
              onChange={(event) => setUserId(event.target.value)}
              className={FIELD}
            >
              {owners.map((owner) => (
                <option key={owner.userId} value={owner.userId}>
                  {owner.name}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              O e-mail é do usuário: a troca vale em todas as empresas dele.
            </p>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="owner-email-new" className="text-sm font-medium">
              E-mail novo
            </label>
            <Input
              id="owner-email-new"
              type="email"
              autoComplete="off"
              value={newEmail}
              onChange={(event) => setNewEmail(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="owner-email-method" className="text-sm font-medium">
              Como a identidade foi confirmada
            </label>
            <select
              id="owner-email-method"
              value={method}
              onChange={(event) =>
                setMethod(event.target.value as InternalOwnerEmailBody["identityMethod"])
              }
              className={FIELD}
            >
              {IDENTITY_METHODS.map((item) => (
                <option key={item} value={item}>
                  {IDENTITY_METHOD_LABELS[item]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="owner-email-note" className="text-sm font-medium">
              Anotação da confirmação
            </label>
            <Textarea
              id="owner-email-note"
              value={note}
              maxLength={IDENTITY_NOTE_MAX}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
          <Message message={message} />
          <Button type="submit" className="w-fit" disabled={request.isPending}>
            Enviar código ao e-mail novo
          </Button>
        </form>
      ) : (
        <form
          onSubmit={submitConfirm}
          className="flex flex-col gap-3 rounded-lg border p-3"
          noValidate
        >
          <p className="text-sm">
            Peça ao dono o código de 6 números que chegou ao e-mail novo (vale até{" "}
            {formatInstant(pending.expiresAt)}, 3 tentativas).
          </p>
          <div className="flex flex-col gap-1">
            <label htmlFor="owner-email-code" className="text-sm font-medium">
              Código
            </label>
            <Input
              id="owner-email-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              className="w-40"
            />
          </div>
          <Message message={message} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={confirm.isPending}>
              Confirmar a troca
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={confirm.isPending}
              onClick={() => {
                setPending(null);
                setMessage(null);
              }}
            >
              Cancelar
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

function Message({ message }: { message: { kind: "ok" | "error"; text: string } | null }) {
  if (message === null) return null;
  return (
    <p
      role={message.kind === "error" ? "alert" : "status"}
      className={message.kind === "error" ? "text-sm text-destructive" : "text-sm"}
    >
      {message.text}
    </p>
  );
}
