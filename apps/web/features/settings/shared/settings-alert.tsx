import Link from "next/link";
import type { SettingsErrorText } from "./settings-errors";

/** Erro de um cadastro. No teto do plano, leva à assinatura em vez de pedir nova tentativa. */
export function SettingsAlert({ error }: { error: SettingsErrorText }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 text-sm text-destructive">
      <p>{error.message}</p>
      {error.planLimit && (
        <Link
          href="/configuracoes/assinatura"
          className="inline-flex min-h-11 items-center font-medium underline underline-offset-4"
        >
          Ver assinatura
        </Link>
      )}
    </div>
  );
}
