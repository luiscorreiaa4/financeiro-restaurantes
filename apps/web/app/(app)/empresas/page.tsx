import { Suspense } from "react";
import { CompaniesScreen } from "@/features/companies/companies-screen";
import { OwnedSubscriptions } from "@/features/subscription/owned-subscriptions";
import { requireCurrentSession } from "@/lib/auth/session";

export const metadata = { title: "Empresas | Finanças para restaurantes" };

// Sem PageGuard de ação: qualquer pessoa vê as próprias empresas (a lista vem do /api/me). As que ela
// tem como dona e estão sem unidade ativa não entram no /api/me: o bloco de baixo as pede à parte.
async function Companies() {
  const me = await requireCurrentSession();
  return (
    <div className="flex min-w-0 flex-col gap-8">
      <CompaniesScreen me={me} />
      <OwnedSubscriptions />
    </div>
  );
}

export default function Page() {
  return (
    <Suspense
      fallback={
        <p aria-busy="true" className="text-sm text-muted-foreground">
          Carregando…
        </p>
      }
    >
      <Companies />
    </Suspense>
  );
}
