"use client";

import { formatUsdMicros } from "@app/core";
import type { InternalUsage, InternalUsageItem } from "@app/core/contracts";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPermille, todayBusinessDate } from "@/lib/format";
import type { InternalApi } from "./internal-api";
import { Fact, Facts, formatCount, MonthField, monthParam, QueryBlock } from "./parts";
import { useInternalApi, useInternalUsage } from "./use-internal";

// Quatro casas: o custo de um restaurante no mês pode ser de centavos de dólar.
const cost = (micros: number) => formatUsdMicros(micros, 4);
const average = (micros: number | null) => (micros === null ? "—" : cost(micros));
const queries = (item: InternalUsageItem) =>
  `${formatCount(item.queriesUsed)} de ${formatCount(item.queriesQuota)} (${formatPermille(item.queriesRatioPermille)})`;

function UsageTable({ items }: { items: InternalUsageItem[] }) {
  return (
    <Table aria-label="Custo por empresa">
      <TableHeader>
        <TableRow>
          <TableHead>Empresa</TableHead>
          <TableHead className="text-right">Modelo de linguagem</TableHead>
          <TableHead className="text-right">Transcrição</TableHead>
          <TableHead className="text-right">Total</TableHead>
          <TableHead className="text-right">Mensagens</TableHead>
          <TableHead className="text-right">Média por mensagem</TableHead>
          <TableHead>Consultas</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.tenant.id}>
            <TableCell>
              <Link href={`/interno/contas/${item.tenant.id}`} className="underline">
                {item.tenant.name}
              </Link>
            </TableCell>
            <TableCell className="text-right">{cost(item.llmCostUsdMicros)}</TableCell>
            <TableCell className="text-right">{cost(item.transcriptionCostUsdMicros)}</TableCell>
            <TableCell className="text-right">{cost(item.totalCostUsdMicros)}</TableCell>
            <TableCell className="text-right">{formatCount(item.processedMessages)}</TableCell>
            <TableCell className="text-right">
              {average(item.averageCostPerMessageUsdMicros)}
            </TableCell>
            <TableCell>{queries(item)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function UsageCard({ item }: { item: InternalUsageItem }) {
  return (
    <li className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
      <Link href={`/interno/contas/${item.tenant.id}`} className="break-words py-2 underline">
        {item.tenant.name}
      </Link>
      <p className="font-medium">Total {cost(item.totalCostUsdMicros)}</p>
      <p className="text-muted-foreground">
        Modelo {cost(item.llmCostUsdMicros)} · Transcrição {cost(item.transcriptionCostUsdMicros)}
      </p>
      <p className="text-muted-foreground">
        {formatCount(item.processedMessages)} mensagens · média{" "}
        {average(item.averageCostPerMessageUsdMicros)}
      </p>
      <p className="text-muted-foreground">Consultas: {queries(item)}</p>
    </li>
  );
}

function Usage({ usage }: { usage: InternalUsage }) {
  const { totals, items } = usage;
  return (
    <>
      <Facts name="Total geral">
        <Fact label="Total">{cost(totals.totalCostUsdMicros)}</Fact>
        <Fact label="Modelo de linguagem">{cost(totals.llmCostUsdMicros)}</Fact>
        <Fact label="Transcrição">{cost(totals.transcriptionCostUsdMicros)}</Fact>
        <Fact label="Mensagens">{formatCount(totals.processedMessages)}</Fact>
        <Fact label="Média por mensagem">{average(totals.averageCostPerMessageUsdMicros)}</Fact>
      </Facts>
      {items.length === 0 ? (
        <p className="rounded-lg border p-4 text-sm">Nenhuma empresa cadastrada.</p>
      ) : (
        <>
          <div className="hidden md:block">
            <UsageTable items={items} />
          </div>
          <ul className="flex flex-col gap-2 md:hidden">
            {items.map((item) => (
              <UsageCard key={item.tenant.id} item={item} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** Custo e uso de IA por empresa e mês (RF38, RNF08). A tela só formata. */
export function UsageScreen({ api, now }: { api?: InternalApi; now?: Date }) {
  const browser = useInternalApi();
  const router = useRouter();
  const pathname = usePathname() ?? "/interno/custos";
  const current = todayBusinessDate(now).slice(0, 7);
  const month = monthParam(useSearchParams(), current);
  const usage = useInternalUsage(api ?? browser, month);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <h1 className="text-2xl font-semibold">Custos</h1>
      <MonthField value={month} onChange={(next) => router.push(`${pathname}?mes=${next}`)} />
      <QueryBlock query={usage}>{(data) => <Usage usage={data} />}</QueryBlock>
    </section>
  );
}
