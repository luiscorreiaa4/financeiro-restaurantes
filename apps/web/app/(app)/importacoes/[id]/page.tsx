import { PageGuard } from "@/components/page-guard";
import { ImportDetailScreen } from "@/features/imports/import-detail-screen";

// A API repete a checagem (e recorta o lote por quem vê as linhas); aqui só evitamos mostrar a
// página a quem não tem a ação.
export default function Page() {
  return <PageGuard action="import:data">{(me) => <ImportDetailScreen me={me} />}</PageGuard>;
}
