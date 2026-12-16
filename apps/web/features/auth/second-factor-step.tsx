"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import { OTP_LENGTH, OtpCodeField } from "@/components/otp-code-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api/client";
import { type AuthClient, authErrorCode, secondFactorErrorMessage } from "./auth-client";

const ERROR_ID = "second-factor-error";

/** Com estes o desafio não vale mais: só a senha abre outro. */
const RESTART_CODES = new Set([
  "INVALID_TWO_FACTOR_COOKIE",
  "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
  "TWO_FACTOR_NOT_ALLOWED",
]);

type Props = {
  auth: AuthClient;
  onSignedIn: () => void;
  /** Volta ao passo da senha, com o aviso quando foi o servidor que derrubou o desafio. */
  onRestart: (message: string | null) => void;
};

/** Segundo passo do login (F10a, RF38.Obs1): código do app autenticador ou código de reserva. */
export function SecondFactorStep({ auth, onSignedIn, onRestart }: Props) {
  const [useBackup, setUseBackup] = useState(false);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const otpRef = useRef<HTMLInputElement>(null);
  const backupRef = useRef<HTMLInputElement>(null);
  // Trava síncrona: o sexto dígito e o botão podem disparar juntos, e as tentativas são contadas.
  const busyRef = useRef(false);

  // Ao entrar no passo, ao trocar de tipo de código e ao liberar o campo depois de um envio.
  useEffect(() => {
    if (!pending) (useBackup ? backupRef : otpRef).current?.focus();
  }, [useBackup, pending]);

  async function verify(value: string) {
    if (busyRef.current || value === "") return;
    busyRef.current = true;
    setPending(true);
    setError(null);
    try {
      await (useBackup ? auth.verifyBackupCode(value) : auth.verifyTotp(value));
    } catch (cause) {
      const message = secondFactorErrorMessage(cause);
      if (RESTART_CODES.has(authErrorCode(cause) ?? "")) {
        onRestart(message);
        return;
      }
      setError(message);
      // Sem limpar, digitar por cima completaria 6 dígitos no primeiro toque e gastaria a tentativa.
      // Na falha de rede o servidor não viu o código: fica para reenviar.
      if (!(cause instanceof ApiError && cause.status === 0)) setCode("");
      busyRef.current = false;
      setPending(false);
      return;
    }
    // Aceito: a trava fica até a página trocar. Reenviar já com a sessão aberta é recusado pela API.
    onSignedIn();
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const value = code.trim();
    if (!useBackup && value.length < OTP_LENGTH) return;
    void verify(value);
  }

  function switchKind() {
    setUseBackup((value) => !value);
    setCode("");
    setError(null);
  }

  const invalid = error ? true : undefined;
  const describedBy = error ? ERROR_ID : undefined;

  return (
    <form onSubmit={onSubmit} className="flex w-full max-w-sm flex-col gap-4" noValidate>
      <p className="text-sm text-muted-foreground">
        {useBackup
          ? "Digite um dos códigos de reserva. Cada um vale uma vez."
          : "Abra o app autenticador e digite o código de 6 dígitos."}
      </p>

      {useBackup ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="login-backup-code">Código de reserva</Label>
          <Input
            id="login-backup-code"
            ref={backupRef}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </div>
      ) : (
        <OtpCodeField
          id="login-totp"
          label="Código do app autenticador"
          ref={otpRef}
          value={code}
          onChange={setCode}
          onComplete={verify}
          disabled={pending}
          invalid={invalid}
          describedBy={describedBy}
        />
      )}

      {error ? (
        <p id={ERROR_ID} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <Button type="submit" disabled={pending}>
        Entrar
      </Button>
      <Button type="button" variant="link" disabled={pending} onClick={switchKind}>
        {useBackup ? "Usar o app autenticador" : "Usar código de reserva"}
      </Button>
      <Button type="button" variant="link" disabled={pending} onClick={() => onRestart(null)}>
        Voltar
      </Button>
    </form>
  );
}
