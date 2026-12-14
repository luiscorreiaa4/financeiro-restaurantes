import { PageGuard } from "@/components/page-guard";
import { NewImportScreen } from "@/features/imports/new-import-screen";

// A API repete a checagem; aqui só evitamos mostrar a página a quem não tem a ação.
export default function Page() {
  return <PageGuard action="import:data">{(me) => <NewImportScreen me={me} />}</PageGuard>;
}
