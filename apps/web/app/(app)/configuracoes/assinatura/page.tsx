import { PageGuard } from "@/components/page-guard";
import { SubscriptionScreen } from "@/features/subscription/subscription-screen";

export const metadata = { title: "Assinatura | Finanças para restaurantes" };

// A API repete a checagem; aqui só evitamos mostrar a página a quem não tem a ação (só o dono).
export default function Page() {
  return (
    <PageGuard action="subscription:manage">{(me) => <SubscriptionScreen me={me} />}</PageGuard>
  );
}
