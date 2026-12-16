"use client";

import { QRCodeSVG } from "qrcode.react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { OTP_LENGTH, OtpCodeField } from "@/components/otp-code-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authErrorCode } from "@/features/auth/auth-client";
import { ApiError } from "@/lib/api/client";
import {
  type ActivationClient,
  createActivationClient,
  type Enrollment,
} from "./activation-client";
import { SignInAgainButton } from "./leave";

const ERROR_ID = "activate-error";

const NOT_ALLOWED =
  "Não dá para ativar por aqui: a verificação em duas etapas já está ativa nesta conta (ou a conta não pode ativá-la). Saia e entre com senha e app autenticador. Se perdeu o aparelho, fale com quem administra o sistema.";

const MESSAGES: Record<string, string> = {
  INVALID_PASSWORD:
    "Senha incorreta. Se você ainda não tem senha, defina uma pelo link do convite ou em “Esqueci a senha”.",
  INVALID_CODE: "Código incorreto. Confira o app autenticador e tente de novo.",
  TOTP_NOT_ENABLED: "A ativação não começou. Digite a senha de novo.",
  ACCOUNT_TEMPORARILY_LOCKED: "Muitos códigos errados. Tente de novo em 15 minutos.",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "Muitas tentativas. Digite a senha de novo.",
  TOO_MANY_REQUESTS: "Muitas tentativas. Aguarde um pouco e tente de novo.",
  UNAUTHORIZED: "Sua sessão terminou. Saia e entre de novo.",
  TWO_FACTOR_NOT_ALLOWED: NOT_ALLOWED,
};

/** Com estes a matrícula em andamento não vale mais: volta à senha. */
const RESTART_CODES = new Set(["TOTP_NOT_ENABLED", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"]);
/** Com estes só resta sair e entrar de novo. */
const DEAD_END_CODES = new Set(["TWO_FACTOR_NOT_ALLOWED", "UNAUTHORIZED"]);

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return "Não foi possível falar com o servidor. Verifique sua conexão e tente de novo.";
  }
  return MESSAGES[authErrorCode(error) ?? ""] ?? "Algo deu errado. Tente de novo.";
}

// O segredo e os códigos de reserva só existem neste estado: sair da tela apaga, e dá para recomeçar.
type Step =
  | { name: "password" }
  | { name: "scan"; enrollment: Enrollment }
  | { name: "codes"; backupCodes: string[] }
  | { name: "blocked" };

type Props = {
  /** Só os testes trocam. */
  client?: ActivationClient;
  onSignedOut?: () => void;
};

/** Ativação do segundo fator da equipe (RF38.Obs1): senha, QR, código e códigos de reserva. */
export function ActivateTwoFactor({ client, onSignedOut }: Props) {
  const api = useMemo(() => client ?? createActivationClient(), [client]);
  const [step, setStep] = useState<Step>({ name: "password" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);
  // Trava síncrona: Enter repetido ou o sexto dígito junto com o botão não podem pedir duas vezes.
  const busyRef = useRef(false);
  const otpRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (step.name === "scan" && !pending) otpRef.current?.focus();
  }, [step.name, pending]);

  function restart() {
    setStep({ name: "password" });
    setPassword("");
    setCode("");
  }

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      const errorCode = authErrorCode(cause) ?? "";
      setError(errorText(cause));
      if (DEAD_END_CODES.has(errorCode)) setStep({ name: "blocked" });
      else if (RESTART_CODES.has(errorCode)) restart();
      // Sem limpar, digitar por cima completaria 6 dígitos no primeiro toque.
      else if (errorCode === "INVALID_CODE") setCode("");
    } finally {
      busyRef.current = false;
      setPending(false);
    }
  }

  function start(event: FormEvent) {
    event.preventDefault();
    if (password === "") return;
    void run(async () => {
      const enrollment = await api.enable(password);
      setPassword("");
      setStep({ name: "scan", enrollment });
    });
  }

  function verify(value: string) {
    if (step.name !== "scan" || value.length < OTP_LENGTH) return;
    const { backupCodes } = step.enrollment;
    void run(async () => {
      await api.verifyTotp(value);
      setCode("");
      setStep({ name: "codes", backupCodes });
    });
  }

  async function copyCodes(codes: string[]) {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }

  const alert = error ? (
    <p id={ERROR_ID} role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;

  return (
    <section className="flex w-full max-w-sm flex-col gap-4">
      <h1 className="text-2xl font-semibold">Ativar a verificação em duas etapas</h1>

      {step.name === "password" ? (
        <form onSubmit={start} className="flex flex-col gap-4" noValidate>
          <p className="text-sm text-muted-foreground">
            Tenha à mão um app autenticador no celular (Google Authenticator, Microsoft
            Authenticator, Authy, 1Password ou outro). Para começar, confirme a sua senha.
          </p>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="activate-password">Senha</Label>
            <Input
              id="activate-password"
              type="password"
              autoComplete="current-password"
              disabled={pending}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? ERROR_ID : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {alert}
          <Button type="submit" className="h-11" disabled={pending}>
            Continuar
          </Button>
        </form>
      ) : null}

      {step.name === "scan" ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            verify(code);
          }}
          className="flex flex-col gap-4"
          noValidate
        >
          <p className="text-sm text-muted-foreground">
            No app autenticador, adicione uma conta lendo o QR Code. Se o app está neste aparelho,
            digite a chave abaixo nele.
          </p>
          {/* O QR traz fundo branco e margem próprios e é desenhado aqui, sem serviço externo. */}
          <div role="img" aria-label="QR Code para o app autenticador" className="self-center">
            <QRCodeSVG
              value={step.enrollment.totpURI}
              size={200}
              marginSize={4}
              aria-hidden="true"
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">Chave para digitar</span>
            <code className="select-all break-all rounded-lg border p-3 text-sm">
              {new URL(step.enrollment.totpURI).searchParams.get("secret")}
            </code>
          </div>
          <OtpCodeField
            id="activate-code"
            label="Código do app autenticador"
            ref={otpRef}
            value={code}
            onChange={setCode}
            onComplete={verify}
            disabled={pending}
            invalid={error ? true : undefined}
            describedBy={error ? ERROR_ID : undefined}
          />
          {alert}
          <Button type="submit" className="h-11" disabled={pending}>
            Ativar
          </Button>
          <Button
            type="button"
            variant="link"
            disabled={pending}
            onClick={() => {
              setError(null);
              restart();
            }}
          >
            Começar de novo
          </Button>
        </form>
      ) : null}

      {step.name === "codes" ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm">
            Verificação ativada. Guarde os códigos de reserva num lugar seguro: eles aparecem só
            agora, cada um vale uma vez e servem para entrar sem o celular.
          </p>
          <ul className="grid grid-cols-2 gap-2 rounded-lg border p-3 font-mono text-sm">
            {step.backupCodes.map((backupCode) => (
              <li key={backupCode} className="break-all">
                {backupCode}
              </li>
            ))}
          </ul>
          <Button
            type="button"
            variant="outline"
            className="h-11"
            onClick={() => copyCodes(step.backupCodes)}
          >
            Copiar
          </Button>
          {copy ? (
            <p role="status" className="text-sm">
              {copy === "copied"
                ? "Códigos copiados."
                : "Não foi possível copiar. Selecione os códigos e copie à mão."}
            </p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            Para abrir o painel interno, saia e entre de novo com a senha e o código do app.
          </p>
          <SignInAgainButton auth={api} onSignedOut={onSignedOut} />
        </div>
      ) : null}

      {step.name === "blocked" ? (
        <div className="flex flex-col gap-4">
          {alert}
          <SignInAgainButton auth={api} onSignedOut={onSignedOut} />
        </div>
      ) : null}
    </section>
  );
}
