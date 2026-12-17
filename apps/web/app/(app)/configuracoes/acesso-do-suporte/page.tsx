import { PageGuard } from "@/components/page-guard";
import { SupportAccessPage } from "@/features/settings/support-access/support-access-page";

export const metadata = { title: "Acesso do suporte | Finanças para restaurantes" };

// A API repete a checagem; aqui só evitamos mostrar a página a quem não tem a ação (só o dono).
export default function Page() {
  return <PageGuard action="support:grant">{(me) => <SupportAccessPage me={me} />}</PageGuard>;
}
