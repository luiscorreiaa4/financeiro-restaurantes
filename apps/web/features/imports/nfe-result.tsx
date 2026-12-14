import type { ImportItem, ImportNfeRefusal } from "@app/core/contracts";
import { formatInstant } from "@/lib/format";
import { importErrorText } from "./import-texts";

export type NfeResultValue =
  | { kind: "nfe_ok"; item: ImportItem; missingCnpj: boolean }
  | { kind: "nfe_refused"; refusal: ImportNfeRefusal };

function createdText(count: number): string {
  return count === 1 ? "1 lançamento criado" : `${count} lançamentos criados`;
}

/** Resultado do XML de NF-e: o que foi lançado, ou o motivo da recusa (RF31). Só texto. */
export function NfeResult({ result }: { result: NfeResultValue }) {
  if (result.kind === "nfe_ok") {
    return (
      <div role="status" className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
        <p className="font-medium">Nota registrada: {createdText(result.item.importedCount)}.</p>
        {result.missingCnpj && (
          <p className="text-muted-foreground">
            A empresa ainda não tem CNPJ cadastrado; cadastre o CNPJ da empresa para conferirmos se
            as próximas notas são dela.
          </p>
        )}
      </div>
    );
  }
  const { code, registeredAt, registeredBy } = result.refusal;
  const when = registeredAt === undefined ? "" : ` em ${formatInstant(registeredAt)}`;
  const who = registeredBy === undefined ? "" : ` por ${registeredBy}`;
  // Alguns textos já terminam em ponto (os das ações da tela); o ponto final é sempre um só.
  const text = importErrorText(code).replace(/\.$/, "");
  return (
    <p role="alert" className="rounded-lg border p-3 text-sm text-destructive">
      {code === "nfe_duplicate" ? `${text}${when}${who}.` : `${text}.`}
    </p>
  );
}
