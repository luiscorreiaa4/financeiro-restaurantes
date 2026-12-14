import { PageGuard } from "@/components/page-guard";
import { DreScreen } from "@/features/dre/dre-screen";
import { todayBusinessDate } from "@/lib/format";

export const metadata = { title: "DRE | Finanças para restaurantes" };

// A API repete a checagem; aqui só evitamos mostrar a página a quem não tem a ação.
export default function Page() {
  return (
    <PageGuard action="report:view">
      {(me) => <DreScreen me={me} today={todayBusinessDate()} />}
    </PageGuard>
  );
}
