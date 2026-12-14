import { Suspense } from "react";
import { CompaniesScreen } from "@/features/companies/companies-screen";
import { requireCurrentSession } from "@/lib/auth/session";

export const metadata = { title: "Empresas | Finanças para restaurantes" };

// Sem PageGuard de ação: qualquer pessoa vê as próprias empresas (a lista vem do /api/me).
async function Companies() {
  const me = await requireCurrentSession();
  return <CompaniesScreen me={me} />;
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
