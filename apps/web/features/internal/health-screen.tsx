"use client";

import type { InternalHealth } from "@app/core/contracts";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatInstant } from "@/lib/format";
import type { InternalApi } from "./internal-api";
import { MESSAGE_TYPE_LABELS } from "./labels";
import { Fact, Facts, formatCount, QueryBlock } from "./parts";
import { useInternalApi, useInternalHealth } from "./use-internal";

const SECONDS = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
const duration = (ms: number | null) => (ms === null ? "—" : `${SECONDS.format(ms / 1000)} s`);
const company = (tenant: { name: string } | null) => tenant?.name ?? "Não identificada";

// Tabela no computador e cartões no celular: tabela que rola de lado não tem foco de teclado (axe).
const CELL = "whitespace-normal break-words align-top";

function Failures({ failures }: { failures: InternalHealth["failures"] }) {
  if (failures.length === 0) return <p className="text-sm">Nenhuma mensagem com falha.</p>;
  const table = (
    <Table aria-label="Mensagens com falha">
      <TableHeader>
        <TableRow>
          <TableHead>Recebida</TableHead>
          <TableHead>Tipo</TableHead>
          <TableHead>Empresa</TableHead>
          <TableHead>Código</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {failures.map((failure, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a lista vem sem id e não é reordenada na tela.
          <TableRow key={index}>
            <TableCell className={CELL}>{formatInstant(failure.receivedAt)}</TableCell>
            <TableCell className={CELL}>{MESSAGE_TYPE_LABELS[failure.type]}</TableCell>
            <TableCell className={CELL}>{company(failure.tenant)}</TableCell>
            <TableCell className="whitespace-normal break-all align-top">
              {failure.errorCode ?? "—"}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  return (
    <>
      <div className="hidden md:block">{table}</div>
      <ul aria-label="Mensagens com falha" className="flex flex-col gap-2 md:hidden">
        {failures.map((failure, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a lista vem sem id e não é reordenada na tela.
          <li key={index} className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
            <span className="text-muted-foreground">{formatInstant(failure.receivedAt)}</span>
            <span>
              {MESSAGE_TYPE_LABELS[failure.type]} · {company(failure.tenant)}
            </span>
            <span className="break-all">{failure.errorCode ?? "—"}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function SendFailures({ failures }: { failures: InternalHealth["sendFailures"] }) {
  if (failures.length === 0) return <p className="text-sm">Nenhuma falha de envio.</p>;
  const table = (
    <Table aria-label="Falhas de envio">
      <TableHeader>
        <TableRow>
          <TableHead>Quando</TableHead>
          <TableHead>Empresa</TableHead>
          <TableHead>Código</TableHead>
          <TableHead>Título</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {failures.map((failure, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a lista vem sem id e não é reordenada na tela.
          <TableRow key={index}>
            <TableCell className={CELL}>{formatInstant(failure.occurredAt)}</TableCell>
            <TableCell className={CELL}>{company(failure.tenant)}</TableCell>
            <TableCell className={CELL}>{failure.errorCode ?? "—"}</TableCell>
            <TableCell className={CELL}>{failure.errorTitle ?? "—"}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  return (
    <>
      <div className="hidden md:block">{table}</div>
      <ul aria-label="Falhas de envio" className="flex flex-col gap-2 md:hidden">
        {failures.map((failure, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a lista vem sem id e não é reordenada na tela.
          <li key={index} className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
            <span className="text-muted-foreground">{formatInstant(failure.occurredAt)}</span>
            <span>{company(failure.tenant)}</span>
            <span className="break-words">
              {failure.errorCode ?? "—"} · {failure.errorTitle ?? "—"}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Saúde do processamento (RF38.R2): só metadado, nunca o conteúdo da mensagem. */
export function HealthScreen({ api }: { api?: InternalApi }) {
  const browser = useInternalApi();
  const health = useInternalHealth(api ?? browser);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <h1 className="text-2xl font-semibold">Saúde</h1>
      <QueryBlock query={health}>
        {(data) => (
          <>
            <Facts name="Processamento">
              <Fact label="Mensagens em fila">{formatCount(data.queuedCount)}</Fact>
              <Fact label="Tempo médio (24 h)">{duration(data.averageProcessingMs)}</Fact>
            </Facts>
            <section className="flex flex-col gap-2">
              <h2 className="font-medium">Mensagens com falha</h2>
              <Failures failures={data.failures} />
            </section>
            <section className="flex flex-col gap-2">
              <h2 className="font-medium">Falhas de envio pelo WhatsApp</h2>
              <SendFailures failures={data.sendFailures} />
            </section>
          </>
        )}
      </QueryBlock>
    </section>
  );
}
