import { type ReactNode, Suspense } from "react";
import { InternalShell } from "@/features/internal/internal-shell";
import { requireStaffSession } from "@/lib/auth/session";

export const metadata = { title: "Painel interno | Finanças para restaurantes" };

// Guarda no servidor: quem não é da equipe recebe "página não encontrada". O segundo fator é cobrado
// pela API e tratado na casca.
async function InternalGate({ children }: { children: ReactNode }) {
  await requireStaffSession();
  return <InternalShell>{children}</InternalShell>;
}

export default function InternalLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <main className="p-4" aria-busy="true">
          <span className="sr-only">Carregando…</span>
        </main>
      }
    >
      <InternalGate>{children}</InternalGate>
    </Suspense>
  );
}
