"use client";

import { formatCnpj } from "@app/core";
import type { InternalAccountDetail } from "@app/core/contracts";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { formatInstant } from "@/lib/format";
import { ExtendTrialForm } from "./extend-trial-form";
import type { InternalApi } from "./internal-api";
import {
  ACCOUNT_STATUS_LABELS,
  MEMBER_STATUS_LABELS,
  ROLE_LABELS,
  UNIT_STATUS_LABELS,
} from "./labels";
import { LimitsForm } from "./limits-form";
import { OwnerEmailForm } from "./owner-email-form";
import { AlertMark, Fact, Facts, formatCount, QueryBlock } from "./parts";
import { useInternalAccount, useInternalApi } from "./use-internal";

const instantOrDash = (at: string | null) => (at === null ? "—" : formatInstant(at));

function Detail({ account, api }: { account: InternalAccountDetail; api: InternalApi }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="break-words text-2xl font-semibold">{account.name}</h1>
        <AlertMark show={account.hasAlert} />
      </div>
      <Facts name="Conta">
        <Fact label="CNPJ">{account.cnpj === null ? "—" : formatCnpj(account.cnpj)}</Fact>
        <Fact label="Plano">{account.plan}</Fact>
        <Fact label="Situação">{ACCOUNT_STATUS_LABELS[account.status]}</Fact>
        <Fact label="Criada em">{formatInstant(account.createdAt)}</Fact>
        <Fact label="Início do teste">{instantOrDash(account.trialStartedAt)}</Fact>
        <Fact label="Fim do teste">{instantOrDash(account.trialEndsAt)}</Fact>
        <Fact label="Usuários ativos">{formatCount(account.activeUserCount)}</Fact>
        <Fact label="Último lançamento">{instantOrDash(account.lastEntryAt)}</Fact>
      </Facts>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Unidades</h2>
        <ul className="flex flex-col gap-1">
          {account.units.map((unit) => (
            <li
              key={unit.id}
              className="flex flex-wrap justify-between gap-2 border-b py-1 text-sm"
            >
              <span className="break-words">{unit.name}</span>
              <span className="text-muted-foreground">{UNIT_STATUS_LABELS[unit.status]}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Pessoas</h2>
        <ul className="flex flex-col gap-1">
          {account.members.map((member) => (
            <li
              key={`${member.userId}-${member.role}`}
              className="flex flex-col gap-0.5 border-b py-1 text-sm"
            >
              <span className="break-words font-medium">{member.name}</span>
              <span className="break-all text-muted-foreground">
                {member.email ?? "Sem e-mail"}
              </span>
              <span className="text-muted-foreground">
                {ROLE_LABELS[member.role]} · {MEMBER_STATUS_LABELS[member.status]}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="font-medium">Lançamentos</h2>
        <p className="text-sm text-muted-foreground">
          A equipe só lê lançamentos com a autorização do dono (24 horas, revogável) e sempre com um
          motivo. Folha de pagamento nunca aparece.
        </p>
        <Link
          href={`/interno/contas/${account.id}/lancamentos`}
          className={buttonVariants({ variant: "outline", className: "w-fit" })}
        >
          Ver lançamentos
        </Link>
      </section>
      <LimitsForm accountId={account.id} limits={account.limits} api={api} />
      <ExtendTrialForm accountId={account.id} status={account.status} api={api} />
      <OwnerEmailForm accountId={account.id} members={account.members} api={api} />
    </>
  );
}

/** Detalhe da conta (RF38). Abrir esta tela entra na trilha interna (C9). */
export function AccountDetailScreen({ id, api }: { id: string; api?: InternalApi }) {
  const browser = useInternalApi();
  const client = api ?? browser;
  const account = useInternalAccount(client, id);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <Link href="/interno" className="w-fit py-2 text-sm underline">
        Voltar às contas
      </Link>
      <QueryBlock query={account}>{(data) => <Detail account={data} api={client} />}</QueryBlock>
    </section>
  );
}
