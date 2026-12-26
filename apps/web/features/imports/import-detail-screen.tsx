"use client";

import { accountAllows } from "@app/core";
import type { ImportDetailResponse } from "@app/core/contracts";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/api/client";
import type { FullMe } from "@/lib/api/me-contract";
import { formatInstant } from "@/lib/format";
import { useIsClient } from "@/lib/use-is-client";
import { ImportPreview } from "./import-preview";
import { ImportSummary, undoDeadline } from "./import-summary";
import { IMPORT_ACTION_ERROR_TEXTS, importErrorText } from "./import-texts";
import { MappingEditor } from "./mapping-editor";
import { UndoDialog } from "./undo-dialog";
import {
  type ImportsScope,
  useImportDetail,
  useImportsScope,
  useRefreshEntryDataOnCompleted,
} from "./use-imports";

type PreviousSameFile = NonNullable<ImportDetailResponse["previousSameFile"]>;

/** Aviso de outro lote do mesmo arquivo (RF35.R6), com o link para ele quando está ao alcance. */
function PreviousSameFileNotice({ previous }: { previous: PreviousSameFile }) {
  const text =
    previous.status === "completed"
      ? previous.completedAt === null
        ? "Este mesmo arquivo já foi importado antes"
        : `Este mesmo arquivo já foi importado em ${formatInstant(previous.completedAt)}`
      : previous.status === "awaiting_confirmation"
        ? "Há outro lote deste mesmo arquivo aguardando confirmação"
        : "Há outro lote deste mesmo arquivo sendo gravado";
  return (
    <p className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
      <span>{text}</span>
      {previous.importId !== null && (
        <Link href={`/importacoes/${previous.importId}`} className="underline">
          Ver
        </Link>
      )}
    </p>
  );
}

function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && error.status === 404) {
    return (
      <div role="alert" className="rounded-lg border p-4 text-sm">
        {IMPORT_ACTION_ERROR_TEXTS.not_found}
      </div>
    );
  }
  return (
    <div role="alert" className="flex flex-col items-start gap-2 rounded-lg border p-4">
      <p className="text-sm">Não foi possível carregar a importação.</p>
      <Button variant="outline" onClick={onRetry}>
        Tentar de novo
      </Button>
    </div>
  );
}

/** O que a pessoa vê abaixo do resumo, por situação do lote. Com `readOnly`, só o que é leitura. */
function StateBody({
  scope,
  detail,
  readOnly,
}: {
  scope: ImportsScope;
  detail: ImportDetailResponse;
  readOnly: boolean;
}) {
  const { item } = detail;
  switch (item.status) {
    case "analyzing":
      return (
        <p aria-live="polite" className="text-sm">
          Analisando o arquivo…
        </p>
      );
    case "importing":
      return (
        <p aria-live="polite" className="text-sm">
          Gravando os lançamentos…
        </p>
      );
    case "failed":
      return (
        <div className="flex flex-col items-start gap-3 rounded-lg border p-4 text-sm">
          <p>{importErrorText(item.errorCode ?? "")}</p>
          {!readOnly && (
            <Link href="/importacoes/nova" className={buttonVariants({ variant: "outline" })}>
              Enviar outro arquivo
            </Link>
          )}
        </div>
      );
    case "awaiting_confirmation":
      return (
        <>
          {detail.previousSameFile !== null && (
            <PreviousSameFileNotice previous={detail.previousSameFile} />
          )}
          {item.canSeeRows ? (
            <div className="flex flex-col gap-4">
              {/* `key`: depois de uma releitura (versão nova) o formulário recomeça do mapeamento atual. */}
              {!readOnly && <MappingEditor key={item.version} scope={scope} detail={detail} />}
              <ImportPreview scope={scope} detail={detail} readOnly={readOnly} />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Você não pode conferir as linhas desta importação.
            </p>
          )}
        </>
      );
    case "completed":
      return (
        <div className="flex flex-col items-start gap-4">
          {item.canSeeRows && (
            <Link
              href="/lancamentos?originChannel=import"
              className={buttonVariants({ variant: "outline" })}
            >
              Ver lançamentos importados
            </Link>
          )}
          {!readOnly && (
            <UndoDialog
              scope={scope}
              item={item}
              deadline={item.completedAt === null ? null : undoDeadline(item.completedAt)}
            />
          )}
        </div>
      );
    case "undone":
      return (
        <p className="text-sm">
          {item.undoneAt === null
            ? "Importação desfeita"
            : `Importação desfeita em ${formatInstant(item.undoneAt)}`}
        </p>
      );
  }
}

/**
 * Página do lote (RF35.Obs1): resumo e o que fazer em cada situação. Quem não vê as linhas
 * (`canSeeRows` falso, RF35.Obs8) recebe só o resumo e, no lote concluído, o "Desfazer": a tela
 * não pede linha alguma e não usa `rows`, `problems`, `file` nem `totals` nesse caso. Em conta que
 * não grava (`readOnly`, RF37.R3 e R6) some o que altera; a leitura e os pedidos à API não mudam.
 */
export function ImportDetailView({
  scope,
  id,
  readOnly = false,
}: {
  scope: ImportsScope;
  id: string;
  readOnly?: boolean;
}) {
  const detail = useImportDetail(scope, id);
  const isClient = useIsClient();
  useRefreshEntryDataOnCompleted(scope, detail.data?.item);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Importação</h1>
        <Link href="/importacoes" className="text-sm underline">
          Todas as importações
        </Link>
      </div>
      {detail.isPending || !isClient ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">Carregando importação…</span>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : detail.data === undefined ? (
        <LoadError error={detail.error} onRetry={() => void detail.refetch()} />
      ) : (
        <>
          <ImportSummary item={detail.data.item} />
          <StateBody scope={scope} detail={detail.data} readOnly={readOnly} />
        </>
      )}
    </section>
  );
}

/** Página `/importacoes/[id]`: liga a tela à API do navegador e ao contexto ativo. */
export function ImportDetailScreen({ me }: { me: FullMe }) {
  const { id } = useParams<{ id: string }>();
  const scope = useImportsScope(me);
  // `key`: trocar de lote reinicia o que a tela guarda (por exemplo, o aviso de gravação).
  const readOnly = !accountAllows(me.context.accountStatus, me.context.role).write;
  return <ImportDetailView key={id} scope={scope} id={id} readOnly={readOnly} />;
}
