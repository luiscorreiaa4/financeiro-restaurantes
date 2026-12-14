import { PageGuard } from "@/components/page-guard";
import { ImportsScreen } from "@/features/imports/imports-list";

// A API repete a checagem; aqui só evitamos mostrar a página a quem não tem a ação.
export default function Page() {
  return <PageGuard action="import:data">{(me) => <ImportsScreen me={me} />}</PageGuard>;
}
