"use client";

import type { InternalAccountItem } from "@app/core/contracts";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { ACCOUNT_STATUS_LABELS } from "./labels";
import { AlertMark, formatCount, QueryBlock } from "./parts";
import { useInternalAccounts, useInternalApi } from "./use-internal";

const detailHref = (id: string) => `/interno/contas/${id}`;
const lastEntry = (at: string | null) => (at === null ? "Sem lançamento" : formatInstant(at));

function AccountsTable({ items }: { items: InternalAccountItem[] }) {
  return (
    <Table aria-label="Empresas">
      <TableHeader>
        <TableRow>
          <TableHead>Empresa</TableHead>
          <TableHead>Plano</TableHead>
          <TableHead>Situação</TableHead>
          <TableHead>Criada em</TableHead>
          <TableHead className="text-right">Unidades</TableHead>
          <TableHead className="text-right">Usuários ativos</TableHead>
          <TableHead>Último lançamento</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.id}>
            <TableCell>
              <div className="flex flex-wrap items-center gap-2">
                <Link href={detailHref(item.id)} className="underline">
                  {item.name}
                </Link>
                <AlertMark show={item.hasAlert} />
              </div>
            </TableCell>
            <TableCell>{item.plan}</TableCell>
            <TableCell>{ACCOUNT_STATUS_LABELS[item.status]}</TableCell>
            <TableCell>{formatInstant(item.createdAt)}</TableCell>
            <TableCell className="text-right">{formatCount(item.unitCount)}</TableCell>
            <TableCell className="text-right">{formatCount(item.activeUserCount)}</TableCell>
            <TableCell>{lastEntry(item.lastEntryAt)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function AccountCard({ item }: { item: InternalAccountItem }) {
  return (
    <li className="flex flex-col items-start gap-1 rounded-lg border p-3 text-sm">
      <Link href={detailHref(item.id)} className="break-words py-2 font-medium underline">
        {item.name}
      </Link>
      <AlertMark show={item.hasAlert} />
      <p>
        {item.plan} · {ACCOUNT_STATUS_LABELS[item.status]}
      </p>
      <p className="text-muted-foreground">
        {formatCount(item.unitCount)} unidades · {formatCount(item.activeUserCount)} usuários ativos
      </p>
      <p className="text-muted-foreground">Último lançamento: {lastEntry(item.lastEntryAt)}</p>
    </li>
  );
}

/** Caixa de busca: o valor local acompanha a URL, que é quem manda na consulta. */
function SearchForm({ q, onSearch }: { q: string; onSearch: (q: string) => void }) {
  const [text, setText] = useState(q);
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSearch(text.trim());
      }}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor="account-search" className="text-xs font-medium text-muted-foreground">
          Nome, CNPJ ou final do celular do dono
        </label>
        <Input
          id="account-search"
          type="search"
          value={text}
          maxLength={100}
          onChange={(event) => setText(event.target.value)}
          className="w-64 max-w-full"
        />
      </div>
      <Button type="submit" variant="outline">
        Buscar
      </Button>
    </form>
  );
}

/** Contas (RF38): lista por cursor, sem acesso aos lançamentos. */
export function AccountsScreen({ api }: { api?: InternalApi }) {
  const browser = useInternalApi();
  const router = useRouter();
  const pathname = usePathname() ?? "/interno";
  const q = useSearchParams().get("q")?.trim() ?? "";
  const accounts = useInternalAccounts(api ?? browser, { q: q || undefined });
  const data = accounts.data?.pages.flatMap((page) => page.items);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <h1 className="text-2xl font-semibold">Contas</h1>
      <SearchForm
        key={q}
        q={q}
        onSearch={(next) =>
          router.push(next ? `${pathname}?${new URLSearchParams({ q: next })}` : pathname)
        }
      />
      <QueryBlock query={{ ...accounts, data }}>
        {(items) =>
          items.length === 0 ? (
            <p className="rounded-lg border p-4 text-sm">Nenhuma empresa encontrada.</p>
          ) : (
            <>
              <div className="hidden md:block">
                <AccountsTable items={items} />
              </div>
              <ul className="flex flex-col gap-2 md:hidden">
                {items.map((item) => (
                  <AccountCard key={item.id} item={item} />
                ))}
              </ul>
              {accounts.hasNextPage ? (
                <div>
                  <Button
                    variant="outline"
                    disabled={accounts.isFetchingNextPage}
                    onClick={() => void accounts.fetchNextPage()}
                  >
                    Carregar mais
                  </Button>
                </div>
              ) : null}
            </>
          )
        }
      </QueryBlock>
    </section>
  );
}
