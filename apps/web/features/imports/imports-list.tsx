"use client";

import { accountAllows, timestampToBR } from "@app/core";
import type { ImportItem } from "@app/core/contracts";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { FullMe } from "@/lib/api/me-contract";
import { useIsClient } from "@/lib/use-is-client";
import { IMPORT_KIND_LABELS, IMPORT_STATUS_LABELS } from "./import-texts";
import { type ImportsScope, useImportList, useImportsScope } from "./use-imports";

export const EMPTY_MESSAGE =
  "Nenhuma importação ainda. Você pode importar uma planilha de lançamentos, um relatório de vendas ou um extrato bancário (OFX ou CSV).";

const EMPTY_READ_ONLY_MESSAGE = "Nenhuma importação ainda.";

const NUMBER = new Intl.NumberFormat("pt-BR");

function ImportsTable({ items }: { items: ImportItem[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Arquivo</TableHead>
          <TableHead>Tipo</TableHead>
          <TableHead>Unidade</TableHead>
          <TableHead>Situação</TableHead>
          <TableHead className="text-right">Importadas</TableHead>
          <TableHead className="text-right">Duplicadas</TableHead>
          <TableHead className="text-right">Erros</TableHead>
          <TableHead>Enviada por</TableHead>
          <TableHead>Quando</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.id}>
            <TableCell className="max-w-64 truncate">
              <Link href={`/importacoes/${item.id}`} className="underline">
                {item.fileName}
              </Link>
            </TableCell>
            <TableCell>{IMPORT_KIND_LABELS[item.kind]}</TableCell>
            <TableCell>{item.unitName}</TableCell>
            <TableCell>{IMPORT_STATUS_LABELS[item.status]}</TableCell>
            <TableCell className="text-right">{NUMBER.format(item.importedCount)}</TableCell>
            <TableCell className="text-right">{NUMBER.format(item.duplicateCount)}</TableCell>
            <TableCell className="text-right">{NUMBER.format(item.errorCount)}</TableCell>
            <TableCell>{item.createdBy.name}</TableCell>
            <TableCell>{timestampToBR(item.createdAt)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ImportCard({ item }: { item: ImportItem }) {
  return (
    <li className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{IMPORT_STATUS_LABELS[item.status]}</span>
        <span className="text-muted-foreground">{timestampToBR(item.createdAt)}</span>
      </div>
      <Link href={`/importacoes/${item.id}`} className="break-all underline">
        {item.fileName}
      </Link>
      <p>
        {IMPORT_KIND_LABELS[item.kind]} · {item.unitName}
      </p>
      <p className="text-muted-foreground">
        {NUMBER.format(item.importedCount)} importadas · {NUMBER.format(item.duplicateCount)}{" "}
        duplicadas · {NUMBER.format(item.errorCount)} com erro
      </p>
      <p className="text-muted-foreground">{item.createdBy.name}</p>
    </li>
  );
}

/**
 * Lista dos lotes do ator, do mais novo ao mais antigo, com "Carregar mais" (RF35). Em conta que
 * não grava (`readOnly`, RF37.R3 e R6) a lista continua e "Nova importação" some.
 */
export function ImportsList({
  scope,
  readOnly = false,
}: {
  scope: ImportsScope;
  readOnly?: boolean;
}) {
  const imports = useImportList(scope);
  const isClient = useIsClient();
  const items = imports.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Importações</h1>
        {!readOnly && (
          <Link href="/importacoes/nova" className={buttonVariants({ size: "sm" })}>
            Nova importação
          </Link>
        )}
      </div>
      {imports.isPending || !isClient ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">Carregando importações…</span>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : imports.isError ? (
        <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border p-4">
          <p className="text-sm">Não foi possível carregar as importações.</p>
          <Button variant="outline" onClick={() => void imports.refetch()}>
            Tentar de novo
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border p-6 text-center text-sm text-muted-foreground">
          <p>{readOnly ? EMPTY_READ_ONLY_MESSAGE : EMPTY_MESSAGE}</p>
        </div>
      ) : (
        <>
          <div className="hidden md:block">
            <ImportsTable items={items} />
          </div>
          <ul className="flex flex-col gap-2 md:hidden">
            {items.map((item) => (
              <ImportCard key={item.id} item={item} />
            ))}
          </ul>
          {imports.hasNextPage && (
            <div>
              <Button
                variant="outline"
                disabled={imports.isFetchingNextPage}
                onClick={() => void imports.fetchNextPage()}
              >
                Carregar mais
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Página `/importacoes`: liga a lista à API do navegador e ao contexto ativo. */
export function ImportsScreen({ me }: { me: FullMe }) {
  const scope = useImportsScope(me);
  const { accountStatus, role } = me.context;
  return <ImportsList scope={scope} readOnly={!accountAllows(accountStatus, role).write} />;
}
