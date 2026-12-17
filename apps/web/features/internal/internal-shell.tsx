"use client";

import Link from "next/link";
import { notFound, usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import type { AuthClient } from "@/features/auth/auth-client";
import { SignOutButton } from "@/features/auth/sign-out-button";
import { type InternalApi, internalErrorCode, internalErrorMessage } from "./internal-api";
import { SignInAgainButton, useAfterSignOut } from "./leave";
import { useInternalApi, useInternalMe } from "./use-internal";

const ACTIVATE_PATH = "/interno/ativar";

const MENU = [
  { href: "/interno", label: "Contas" },
  { href: "/interno/custos", label: "Custos" },
  { href: "/interno/saude", label: "Saúde" },
  { href: "/interno/alertas", label: "Alertas" },
  { href: "/interno/indicacoes", label: "Indicações" },
] as const;

function isActive(pathname: string, href: string): boolean {
  if (href === "/interno") return pathname === href || pathname.startsWith("/interno/contas");
  return pathname.startsWith(href);
}

type Props = {
  children: ReactNode;
  /** Só os testes trocam. */
  api?: InternalApi;
  auth?: AuthClient;
  onSignedOut?: () => void;
};

/**
 * Casca do painel interno (RF38). O menu e as páginas só montam depois que a API confirma o acesso;
 * a tela de ativação fica fora dessa porta, porque quem ainda não ativou nunca passa nela.
 */
export function InternalShell({ children, api, auth, onSignedOut }: Props) {
  const pathname = usePathname() ?? "";
  const activating = pathname === ACTIVATE_PATH;
  const browser = useInternalApi();
  const me = useInternalMe(api ?? browser, { enabled: !activating });
  const leave = useAfterSignOut(onSignedOut);

  // O erro vale mais que o dado antigo: o segundo fator pode vencer com a tela aberta.
  const code = activating ? null : internalErrorCode(me.error);
  if (code === "forbidden") notFound();
  const needsSecondFactor = code === "internal_second_factor_required";
  const open = !activating && !needsSecondFactor && me.data !== undefined;

  let content: ReactNode;
  if (activating || open) {
    content = children;
  } else if (needsSecondFactor) {
    content = <SecondFactorRequired auth={auth} onSignedOut={onSignedOut} />;
  } else if (me.isError) {
    content = (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-sm text-destructive">
          {internalErrorMessage(me.error)}
        </p>
        <Button variant="outline" className="h-11" onClick={() => me.refetch()}>
          Tentar de novo
        </Button>
      </div>
    );
  } else {
    content = (
      <p role="status" aria-busy="true">
        Carregando…
      </p>
    );
  }

  return (
    <div className="flex min-h-svh flex-col">
      <header className="flex items-center justify-between gap-3 border-b px-4 py-3">
        <span className="font-semibold">Painel interno</span>
        <SignOutButton client={auth} onSignedOut={leave} />
      </header>
      {open ? (
        <nav aria-label="Painel interno" className="flex flex-wrap gap-1 border-b px-2 py-1">
          {MENU.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              aria-current={isActive(pathname, item.href) ? "page" : undefined}
              className="rounded-md px-3 py-2 text-sm pointer-coarse:py-3 hover:bg-muted aria-[current=page]:bg-muted aria-[current=page]:font-medium"
            >
              {item.label}
            </Link>
          ))}
        </nav>
      ) : null}
      <main className="min-w-0 flex-1 p-4 md:p-6">{content}</main>
    </div>
  );
}

function SecondFactorRequired({
  auth,
  onSignedOut,
}: {
  auth?: AuthClient;
  onSignedOut?: () => void;
}) {
  return (
    <section className="flex max-w-md flex-col items-start gap-4">
      <h1 className="text-2xl font-semibold">Entre com senha e app autenticador</h1>
      <p className="text-muted-foreground">
        O painel interno só abre depois de entrar com a senha e o código do app autenticador, e essa
        verificação vale por 12 horas.
      </p>
      <SignInAgainButton auth={auth} onSignedOut={onSignedOut} />
      <p className="text-sm text-muted-foreground">
        Ainda não ativou a verificação em duas etapas?
      </p>
      <Link
        href={ACTIVATE_PATH}
        className={buttonVariants({ variant: "outline", className: "h-11" })}
      >
        Ativar agora
      </Link>
    </section>
  );
}
