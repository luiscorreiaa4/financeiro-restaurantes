import { redirect } from "next/navigation";
import { Suspense } from "react";
import { isLimitedAccess } from "@/components/account-banner";
import { requireCurrentSession } from "@/lib/auth/session";

async function Home() {
  const me = await requireCurrentSession();
  // Depois de D90 o dono só tem a assinatura: reversão e entrega dos dados (RF37.R6).
  if (isLimitedAccess(me.context)) return redirect("/configuracoes/assinatura");
  // Quem vê relatórios começa no dashboard; os demais (lançador) na própria lista (RF27.Obs5).
  return redirect(
    me.context.allowedActions.includes("report:view") ? "/dashboard" : "/lancamentos",
  );
}

export default function Page() {
  return (
    <Suspense fallback={null}>
      <Home />
    </Suspense>
  );
}
