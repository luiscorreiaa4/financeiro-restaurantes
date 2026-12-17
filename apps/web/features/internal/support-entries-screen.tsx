"use client";

import { SUPPORT_REASON_MAX, type SupportEntries } from "@app/core/contracts";
import Link from "next/link";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatBusinessDate, formatCents, todayBusinessDate } from "@/lib/format";
import { type InternalApi, internalErrorMessage } from "./internal-api";
import { ENTRY_TYPE_LABELS } from "./labels";
import { Fact, Facts, MonthField } from "./parts";
import { useInternalApi } from "./use-internal";

type Item = SupportEntries["items"][number];

const CELL = "whitespace-normal break-words align-top";

function EntriesTable({ items }: { items: Item[] }) {
  return (
    <>
      <div className="hidden md:block">
        <Table aria-label="Lançamentos do mês">
          <TableHeader>
            <TableRow>
              <TableHead>Data</TableHead>
              <TableHead>Tipo</TableHead>
              <TableHead>Descrição</TableHead>
              <TableHead>Categoria</TableHead>
              <TableHead>Unidade</TableHead>
              <TableHead>Forma</TableHead>
              <TableHead className="text-right">Valor</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => (
              <TableRow key={item.id}>
                <TableCell className={CELL}>{formatBusinessDate(item.occurredOn)}</TableCell>
                <TableCell className={CELL}>{ENTRY_TYPE_LABELS[item.type]}</TableCell>
                <TableCell className={CELL}>{item.description}</TableCell>
                <TableCell className={CELL}>{item.categoryName ?? "—"}</TableCell>
                <TableCell className={CELL}>{item.unitName}</TableCell>
                <TableCell className={CELL}>{item.paymentMethodName ?? "—"}</TableCell>
                <TableCell className="text-right align-top">
                  {formatCents(item.amountCents)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul aria-label="Lançamentos do mês" className="flex flex-col gap-2 md:hidden">
        {items.map((item) => (
          <li key={item.id} className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
            <span className="text-muted-foreground">
              {formatBusinessDate(item.occurredOn)} · {ENTRY_TYPE_LABELS[item.type]}
            </span>
            <span className="break-words font-medium">{item.description}</span>
            <span className="break-words text-muted-foreground">
              {item.categoryName ?? "Sem categoria"} · {item.unitName}
              {item.paymentMethodName ? ` · ${item.paymentMethodName}` : ""}
            </span>
            <span>{formatCents(item.amountCents)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * Lançamentos de uma empresa lidos pela equipe com a autorização do dono (RF38.R3, C14). O motivo é
 * pedido antes de qualquer leitura e vai ao servidor; cada página lida fica registrada para o dono.
 * Os lançamentos ficam só no estado desta tela (nada em cache entre visitas) e os totais são os do
 * servidor, do mês inteiro: a tela não soma.
 */
export function SupportEntriesScreen({ id, api }: { id: string; api?: InternalApi }) {
  const browser = useInternalApi();
  const client = api ?? browser;
  const [month, setMonth] = useState(() => todayBusinessDate(new Date()).slice(0, 7));
  const [reason, setReason] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [totals, setTotals] = useState<SupportEntries["totals"] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ month: string; reason: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);

  async function load(request: { month: string; reason: string; cursor?: string }) {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setError(null);
    try {
      const page = await client.supportEntries(id, request);
      setItems((current) => (request.cursor ? [...current, ...page.items] : page.items));
      setTotals(page.totals);
      setNextCursor(page.nextCursor);
      setLoaded({ month: request.month, reason: request.reason });
    } catch (failure) {
      setError(internalErrorMessage(failure));
      // Recusa de acesso: nada do que estava na tela vale mais.
      setItems([]);
      setTotals(null);
      setNextCursor(null);
      setLoaded(null);
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const typed = reason.trim();
    if (typed === "") {
      setError("Informe o motivo do acesso antes de ver os lançamentos.");
      return;
    }
    void load({ month, reason: typed });
  }

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <Link href={`/interno/contas/${id}`} className="w-fit py-2 text-sm underline">
        Voltar à conta
      </Link>
      <h1 className="text-2xl font-semibold">Lançamentos da conta</h1>
      <p className="text-sm text-muted-foreground">
        Só funciona com a autorização vigente do dono. Folha de pagamento e lixeira nunca aparecem.
        Cada página lida fica registrada para o dono, com o seu nome e o motivo.
      </p>
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border p-3" noValidate>
        <MonthField value={month} onChange={setMonth} />
        <div className="flex flex-col gap-1">
          <label htmlFor="support-reason" className="text-sm font-medium">
            Motivo do acesso
          </label>
          <Textarea
            id="support-reason"
            value={reason}
            maxLength={SUPPORT_REASON_MAX}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button type="submit" className="w-fit" disabled={pending}>
          Ver lançamentos
        </Button>
      </form>
      {totals !== null && loaded !== null && (
        <>
          <Facts name="Totais do mês">
            <Fact label="Receitas">{formatCents(totals.revenueCents)}</Fact>
            <Fact label="Despesas">{formatCents(totals.expenseCents)}</Fact>
          </Facts>
          {items.length === 0 ? (
            <p className="text-sm">Nenhum lançamento neste mês.</p>
          ) : (
            <EntriesTable items={items} />
          )}
          {nextCursor !== null && (
            <Button
              variant="outline"
              className="w-fit"
              disabled={pending}
              onClick={() => void load({ ...loaded, cursor: nextCursor })}
            >
              Carregar mais
            </Button>
          )}
        </>
      )}
    </section>
  );
}
