"use client";

import { normalizeReferralCode, PARTNER_KINDS, type PartnerKind } from "@app/core";
import type { InternalReferralCode } from "@app/core/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatInstant } from "@/lib/format";
import { type InternalApi, internalErrorMessage } from "./internal-api";
import { PARTNER_KIND_LABELS } from "./labels";
import { Fact, formatCount, QueryBlock } from "./parts";
import { internalKeys, useInternalApi, useInternalReferralCodes } from "./use-internal";

const CODE_FORMAT = "Código: de 3 a 32 letras, números ou hífen, sem espaços no meio.";
const NAME_REQUIRED = "Informe o nome do parceiro.";

type Message = { kind: "ok" | "error"; text: string };

function NewCodeForm({ api }: { api: InternalApi }) {
  const queryClient = useQueryClient();
  const [code, setCode] = useState("");
  const [partnerName, setPartnerName] = useState("");
  const [partnerKind, setPartnerKind] = useState<PartnerKind>("accountant");
  const [message, setMessage] = useState<Message | null>(null);
  // Trava síncrona: o `disabled` só vale depois do próximo render.
  const sending = useRef(false);

  const create = useMutation({
    mutationFn: (body: { code: string; partnerName: string; partnerKind: PartnerKind }) =>
      api.createReferralCode(body),
    onSuccess: async () => {
      setCode("");
      setPartnerName("");
      setMessage({ kind: "ok", text: "Código cadastrado." });
      await queryClient.invalidateQueries({ queryKey: internalKeys.referralCodes });
    },
    onError: (error) => setMessage({ kind: "error", text: internalErrorMessage(error) }),
    onSettled: () => {
      sending.current = false;
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    const normalized = normalizeReferralCode(code);
    if (normalized === null) {
      setMessage({ kind: "error", text: CODE_FORMAT });
      return;
    }
    const name = partnerName.trim();
    if (name === "") {
      setMessage({ kind: "error", text: NAME_REQUIRED });
      return;
    }
    sending.current = true;
    setMessage(null);
    create.mutate({ code: normalized, partnerName: name, partnerKind });
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3 rounded-lg border p-3">
      <h2 className="font-medium">Novo código</h2>
      <div className="flex flex-col gap-1">
        <label htmlFor="referral-code" className="text-sm font-medium">
          Código
        </label>
        <Input
          id="referral-code"
          value={code}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          maxLength={40}
          onChange={(event) => setCode(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="referral-partner" className="text-sm font-medium">
          Nome do parceiro
        </label>
        <Input
          id="referral-partner"
          value={partnerName}
          maxLength={120}
          onChange={(event) => setPartnerName(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="referral-kind" className="text-sm font-medium">
          Tipo
        </label>
        <select
          id="referral-kind"
          value={partnerKind}
          onChange={(event) => setPartnerKind(event.target.value as PartnerKind)}
          className="h-9 w-fit rounded-md border border-input bg-background px-2 text-sm pointer-coarse:min-h-11"
        >
          {PARTNER_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {PARTNER_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </div>
      <p className="text-xs text-muted-foreground">
        O código vira maiúsculas e não muda depois de criado. Para parar de aceitar um código, use
        "Desativar": as contas que já vieram por ele continuam como estão.
      </p>
      {message && (
        <p
          role={message.kind === "error" ? "alert" : "status"}
          className={message.kind === "error" ? "text-sm text-destructive" : "text-sm"}
        >
          {message.text}
        </p>
      )}
      <Button type="submit" className="w-fit" disabled={create.isPending}>
        Cadastrar código
      </Button>
    </form>
  );
}

function CodeRow({ item, api }: { item: InternalReferralCode; api: InternalApi }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  const toggle = useMutation({
    mutationFn: (active: boolean) => api.updateReferralCode(item.id, { active }),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: internalKeys.referralCodes });
    },
    onError: (cause) => setError(internalErrorMessage(cause)),
    onSettled: () => {
      sending.current = false;
    },
  });

  function change() {
    if (sending.current) return;
    sending.current = true;
    toggle.mutate(!item.active);
  }

  return (
    <li className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-base font-medium break-all">{item.code}</span>
        <div className="flex items-center gap-2">
          <Badge variant="outline">{item.active ? "Ativo" : "Inativo"}</Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={toggle.isPending}
            onClick={change}
          >
            {item.active ? "Desativar" : "Ativar"}
          </Button>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Fact label="Parceiro">{item.partnerName}</Fact>
        <Fact label="Tipo">{PARTNER_KIND_LABELS[item.partnerKind]}</Fact>
        <Fact label="Contas que vieram">{formatCount(item.accountCount)}</Fact>
        <Fact label="Criado em">{formatInstant(item.createdAt)}</Fact>
      </dl>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Códigos de indicação do cadastro (RF01.R14, C16): a equipe cadastra, desativa e vê quantas contas
 * vieram por cada um. A contagem é do servidor; a tela só formata.
 */
export function ReferralCodesScreen({ api }: { api?: InternalApi }) {
  const browser = useInternalApi();
  const client = api ?? browser;
  const codes = useInternalReferralCodes(client);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <h1 className="text-2xl font-semibold">Indicações</h1>
      <NewCodeForm api={client} />
      <QueryBlock query={codes}>
        {(data) =>
          data.items.length === 0 ? (
            <p className="rounded-lg border p-4 text-sm">Nenhum código cadastrado.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {data.items.map((item) => (
                <CodeRow key={item.id} item={item} api={client} />
              ))}
            </ul>
          )
        }
      </QueryBlock>
    </section>
  );
}
