"use client";

import { accountAllows, type ImportKind } from "@app/core";
import { useRouter } from "next/navigation";
import type { FullMe } from "@/lib/api/me-contract";
import { type UnitOption, UploadForm } from "./upload-form";
import { type ImportsScope, useImportsScope } from "./use-imports";
import { useUnitOptions } from "./use-unit-options";

const FILE_KINDS: readonly ImportKind[] = ["spreadsheet_entries", "sales_report", "bank_statement"];

/**
 * Nova importação (RF35): tipo, unidade e arquivo. Planilha, relatório e extrato seguem para a
 * página do lote; o XML mostra o resultado aqui mesmo. O tipo XML só vem para quem pode enviá-lo.
 */
export function NewImportView({
  scope,
  units,
  defaultUnitId,
  canSendXml,
}: {
  scope: ImportsScope;
  units: readonly UnitOption[];
  defaultUnitId: string;
  canSendXml: boolean;
}) {
  const router = useRouter();
  const kinds: readonly ImportKind[] = canSendXml ? [...FILE_KINDS, "nfe_xml"] : FILE_KINDS;
  return (
    <section className="flex min-w-0 max-w-xl flex-col gap-4">
      <h1 className="text-2xl font-semibold">Nova importação</h1>
      <UploadForm
        scope={scope}
        kinds={kinds}
        units={units}
        defaultUnitId={defaultUnitId}
        onQueued={(item) => router.push(`/importacoes/${item.id}`)}
      />
    </section>
  );
}

/** Página `/importacoes/nova`: em conta que não grava, só o aviso, sem pedir nada à API. */
export function NewImportScreen({ me }: { me: FullMe }) {
  if (!accountAllows(me.context.accountStatus, me.context.role).write) {
    return (
      <p role="alert" className="rounded-lg border p-4 text-sm">
        Conta somente leitura: não é possível importar.
      </p>
    );
  }
  return <NewImportForm me={me} />;
}

/** Liga o formulário à API do navegador e ao contexto ativo. */
function NewImportForm({ me }: { me: FullMe }) {
  const scope = useImportsScope(me);
  const { units, defaultUnitId } = useUnitOptions(me);
  // O formulário nasce com a unidade padrão: só monta depois de a lista de unidades chegar.
  if (units.length === 0) {
    return (
      <div role="status" className="text-sm text-muted-foreground">
        Carregando unidades…
      </div>
    );
  }
  return (
    <NewImportView
      scope={scope}
      units={units}
      defaultUnitId={defaultUnitId}
      canSendXml={me.context.allowedActions.includes("fiscal:send_xml")}
    />
  );
}
