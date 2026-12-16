"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { type AuthClient, createAuthClient } from "@/features/auth/auth-client";

/** Depois de entrar de novo, a pessoa volta ao painel interno. */
const LOGIN_AGAIN = "/login?next=%2Finterno";

/** Depois de sair: esquece tudo o que foi lido (várias empresas) e abre a tela de acesso. */
export function useAfterSignOut(onSignedOut?: () => void): () => void {
  const queryClient = useQueryClient();
  return () => {
    queryClient.clear();
    if (onSignedOut) onSignedOut();
    else window.location.assign(LOGIN_AGAIN);
  };
}

/** "Sair e entrar de novo": o segundo fator só é conferido no login (C6, C22). */
export function SignInAgainButton({
  auth,
  onSignedOut,
}: {
  auth?: Pick<AuthClient, "signOut">;
  onSignedOut?: () => void;
}) {
  const leave = useAfterSignOut(onSignedOut);
  const busyRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(true);
    setFailed(false);
    try {
      await (auth ?? createAuthClient()).signOut();
    } catch {
      // Não fingimos que saiu: a sessão pode continuar aberta no servidor.
      busyRef.current = false;
      setPending(false);
      setFailed(true);
      return;
    }
    leave();
  }

  return (
    <div className="flex flex-col gap-1">
      <Button type="button" className="h-11" disabled={pending} onClick={signOut}>
        Sair e entrar de novo
      </Button>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          Não foi possível sair. Tente de novo.
        </p>
      ) : null}
    </div>
  );
}
