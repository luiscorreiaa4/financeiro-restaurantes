import Link from "next/link";
import type { FullMe } from "@/lib/api/me-contract";

type Context = FullMe["context"];

function SubscriptionLink() {
  return (
    <>
      {" "}
      <Link
        href="/configuracoes/assinatura"
        className="inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center rounded-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        Ver assinatura
      </Link>
    </>
  );
}

/**
 * Dono de conta cancelada depois de D90 (RF37.R6): a API deixa de liberar a leitura comum, e do
 * painel sobram a reversão e a entrega, na assinatura. Quem decide é o `allowedActions` do `/api/me`.
 */
export function isLimitedAccess(
  context: Pick<Context, "accountStatus" | "role"> & { allowedActions: readonly string[] },
): boolean {
  return (
    context.role === "owner" &&
    context.accountStatus === "canceled" &&
    !context.allowedActions.includes("entry:view")
  );
}

/**
 * Faixa da situação da conta (RF37.R3, R6). Só informa: a API é quem bloqueia a escrita.
 * `canceled` só chega ao dono (os outros papéis não veem a empresa).
 */
export function AccountBanner({
  status,
  userRole,
  allowedActions,
}: {
  status: Context["accountStatus"];
  userRole: Context["role"];
  /** Sem ela a faixa não distingue o acesso limitado de depois de D90. */
  allowedActions?: readonly string[];
}) {
  if (status === "read_only") {
    return (
      <p role="status" className="border-b bg-muted px-4 py-2 text-sm">
        Conta em modo somente leitura. Você pode consultar os dados, mas não alterá-los.
        {userRole === "owner" ? <SubscriptionLink /> : null}
      </p>
    );
  }
  if (status === "canceled" && userRole === "owner") {
    const limited =
      allowedActions !== undefined &&
      isLimitedAccess({ accountStatus: status, role: userRole, allowedActions });
    return (
      <p role="status" className="border-b bg-muted px-4 py-2 text-sm">
        {limited
          ? "Conta cancelada. O prazo para consultar e exportar os dados terminou. A reversão e a entrega dos dados ficam na assinatura."
          : "Conta cancelada. Você ainda pode consultar e exportar os dados por 90 dias."}
        <SubscriptionLink />
      </p>
    );
  }
  return null;
}
