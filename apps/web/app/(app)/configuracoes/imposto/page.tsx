import { PageGuard } from "@/components/page-guard";
import { TaxSettingsPage } from "@/features/settings/tax/tax-settings-page";
import { todayBusinessDate } from "@/lib/format";

export const metadata = { title: "Imposto estimado | Finanças para restaurantes" };

// A API repete a checagem; aqui só evitamos mostrar a página a quem não tem a ação (só o dono).
export default function Page() {
  return (
    <PageGuard action="tax:configure">
      {(me) => <TaxSettingsPage me={me} today={todayBusinessDate()} />}
    </PageGuard>
  );
}
