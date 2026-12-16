"use client";

import { formatUsdMicros } from "@app/core";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { formatInstant, todayBusinessDate } from "@/lib/format";
import type { InternalApi } from "./internal-api";
import { ALERT_KIND_LABELS } from "./labels";
import { Fact, MonthField, monthParam, QueryBlock } from "./parts";
import { useInternalAlerts, useInternalApi } from "./use-internal";

/** Alertas de custo do mês (RF21.R4): avisam a equipe e nunca bloqueiam o cliente. */
export function AlertsScreen({ api, now }: { api?: InternalApi; now?: Date }) {
  const browser = useInternalApi();
  const router = useRouter();
  const pathname = usePathname() ?? "/interno/alertas";
  const current = todayBusinessDate(now).slice(0, 7);
  const month = monthParam(useSearchParams(), current);
  const alerts = useInternalAlerts(api ?? browser, month);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <h1 className="text-2xl font-semibold">Alertas</h1>
      <MonthField value={month} onChange={(next) => router.push(`${pathname}?mes=${next}`)} />
      <QueryBlock query={alerts}>
        {(data) =>
          data.items.length === 0 ? (
            <p className="rounded-lg border p-4 text-sm">Nenhum alerta neste mês.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {data.items.map((alert) => (
                <li key={alert.id} className="rounded-lg border p-3 text-sm">
                  <Link
                    href={`/interno/contas/${alert.tenant.id}`}
                    className="inline-block break-words py-2 font-medium underline"
                  >
                    {alert.tenant.name}
                  </Link>
                  <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <Fact label="Tipo">{ALERT_KIND_LABELS[alert.kind]}</Fact>
                    <Fact label="Valor">{formatUsdMicros(alert.valueUsdMicros, 4)}</Fact>
                    <Fact label="Limite">{formatUsdMicros(alert.thresholdUsdMicros, 4)}</Fact>
                    <Fact label="Criado em">{formatInstant(alert.createdAt)}</Fact>
                  </dl>
                </li>
              ))}
            </ul>
          )
        }
      </QueryBlock>
    </section>
  );
}
