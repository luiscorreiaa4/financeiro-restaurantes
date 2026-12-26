"use client";

import type {
  FullExportCreateResponse,
  FullExportErrorCode,
  FullExportPackage,
} from "@app/core/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiError } from "@/lib/api/client";
import { formatInstant } from "@/lib/format";
import {
  isAbortError,
  type MappedSubscriptionError,
  mapFullExportError,
  shouldPreserveExportKey,
} from "./subscription-api";
import { readUrlId, type SubscriptionScope, writeUrlIds } from "./use-subscription";

/** Intervalo da consulta enquanto o pacote está na fila ou sendo gerado. */
const POLL_MS = 3000;
/**
 * [PROVISÓRIO – F9 D3] Tempo em que a parte continua travada depois de a navegação começar. A tela
 * não sabe quando o download começa, e emitir outro link da mesma parte derrubaria o que está em
 * curso (410 na API).
 */
const DOWNLOAD_START_MS = 5000;

const TOUCH_TARGET_CLASS = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const NUMBER = new Intl.NumberFormat("pt-BR");

const STATUS_TEXT: Record<FullExportPackage["status"], string> = {
  queued: "O pacote está na fila.",
  generating: "O pacote está sendo gerado.",
  ready: "O pacote está pronto para baixar.",
  failed: "O pacote não foi gerado.",
};

const FAILURE_TEXT: Record<FullExportErrorCode, string> = {
  forbidden: "Você deixou de ter permissão para gerar este pacote.",
  generation_failed: "Não foi possível gerar o pacote. Peça outro para tentar de novo.",
  delivery_unavailable: "A entrega deste pacote não está disponível.",
};

type Navigate = (url: string) => void;

function assignLocation(url: string): void {
  window.location.assign(url);
}

const isPending = (pkg: FullExportPackage | undefined) =>
  pkg?.status === "queued" || pkg?.status === "generating";

/** Recusa da API (4xx): repetir a consulta não muda a resposta. */
const isRefusal = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;

/**
 * Traduz o erro. Um 403 diz que a situação da conta ou o papel mudou com a página aberta (D90, por
 * exemplo): a visão é relida, e é ela que decide o que continua na tela.
 */
function useExportErrors(scope: SubscriptionScope) {
  const queryClient = useQueryClient();
  return useCallback(
    (error: unknown): MappedSubscriptionError => {
      if (error instanceof ApiError && error.status === 403) {
        void queryClient.invalidateQueries({ queryKey: scope.queryKey("view") });
      }
      return mapFullExportError(error);
    },
    [scope, queryClient],
  );
}

function ErrorText({ children }: { children: string }) {
  return (
    <p role="alert" className="text-sm break-words text-destructive">
      {children}
    </p>
  );
}

/** Uma parte do pacote. O link é emitido no clique, usado na hora e esquecido. */
function PartItem({
  scope,
  packageId,
  part,
  total,
  pending,
  navigate,
  onExpired,
}: {
  scope: SubscriptionScope;
  packageId: string;
  part: FullExportPackage["parts"][number];
  total: number;
  pending: boolean;
  navigate: Navigate;
  onExpired: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const explain = useExportErrors(scope);
  // Trava síncrona: dois cliques no mesmo instante chegam antes de o React desabilitar o botão.
  const sending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const release = useCallback(() => {
    clearTimeout(timer.current);
    sending.current = false;
    setBusy(false);
  }, []);
  useEffect(() => release, [release]);

  async function download() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    const { signal } = scope;
    try {
      const { url } = await scope.exports.link(packageId, part.id);
      if (signal.aborted) return;
      navigate(url);
      timer.current = setTimeout(release, DOWNLOAD_START_MS);
    } catch (e) {
      if (signal.aborted || isAbortError(e)) return;
      release();
      setError(explain(e).message);
      // Parte vencida ou que sumiu: a releitura mostra o que ainda dá para baixar.
      if (e instanceof ApiError && (e.status === 410 || e.status === 404)) onExpired();
    }
  }

  // A posição do servidor começa em zero.
  const number = part.position + 1;
  const validity = part.expiresAt === null ? null : formatInstant(part.expiresAt);
  return (
    <li className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
      <div className="min-w-0 space-y-0.5 text-sm">
        <p className="font-medium text-foreground">
          Parte {number} de {total}
        </p>
        <p className="text-muted-foreground">
          {NUMBER.format(part.rowCount)} {part.rowCount === 1 ? "linha" : "linhas"}
        </p>
        <p className="text-muted-foreground">
          {part.available
            ? `Disponível até ${validity}`
            : pending
              ? "Em preparo"
              : validity === null
                ? "Indisponível"
                : `Indisponível (validade: ${validity})`}
        </p>
        {error !== null && <ErrorText>{error}</ErrorText>}
      </div>
      {part.available && (
        <Button
          type="button"
          variant="outline"
          className={TOUCH_TARGET_CLASS}
          disabled={busy}
          aria-label={`Baixar parte ${number}`}
          onClick={() => void download()}
        >
          {busy ? "Iniciando…" : "Baixar"}
        </Button>
      )}
    </li>
  );
}

/** Situação e partes de um pacote. Consulta de novo só enquanto ele está na fila ou gerando. */
function PackageDetails({
  scope,
  packageId,
  navigate,
  onNotFound,
  finished,
}: {
  scope: SubscriptionScope;
  packageId: string;
  navigate: Navigate;
  /** Mostrado depois das partes quando não há mais o que esperar (pronto ou falhou). */
  finished?: ReactNode;
  /** 404 na sessão completa: o pacote não é da pessoa ou não existe mais. */
  onNotFound?: () => void;
}) {
  const explain = useExportErrors(scope);
  const query = useQuery({
    queryKey: scope.queryKey("package", packageId),
    queryFn: () => scope.exports.get(packageId),
    // O dado muda por fora (o worker): o staleTime padrão do painel não vale aqui.
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) =>
      isPending(state.data) && !isRefusal(state.error) ? POLL_MS : false,
  });
  const { error } = query;
  const refused = isRefusal(error);
  const notFound = refused && error.status === 404;

  // Reage uma vez a cada recusa: 404 devolve a tela ao pedido; 403 relê a visão da conta.
  useEffect(() => {
    if (notFound) onNotFound?.();
    else if (refused) explain(error);
  }, [error, refused, notFound, onNotFound, explain]);

  if (notFound && onNotFound) return null;
  if (error !== null && (refused || query.data === undefined)) {
    return (
      <div className="flex flex-col items-start gap-2">
        <ErrorText>{mapFullExportError(error).message}</ErrorText>
        <Button
          type="button"
          variant="outline"
          className={TOUCH_TARGET_CLASS}
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Tentar de novo
        </Button>
      </div>
    );
  }
  if (query.data === undefined) {
    return <p className="text-sm text-muted-foreground">Consultando o pacote…</p>;
  }

  const pkg = query.data;
  return (
    <div className="min-w-0 space-y-3">
      <p aria-live="polite" className="text-sm break-words text-foreground">
        {pkg.errorCode === null ? STATUS_TEXT[pkg.status] : FAILURE_TEXT[pkg.errorCode]}
      </p>
      {error !== null && (
        <p className="text-sm text-muted-foreground">
          Não foi possível atualizar a situação agora. Vamos tentar de novo.
        </p>
      )}
      {pkg.status !== "failed" && (
        <ul className="flex flex-col gap-2">
          {pkg.parts.map((part) => (
            <PartItem
              key={part.id}
              scope={scope}
              packageId={pkg.id}
              part={part}
              total={pkg.parts.length}
              pending={isPending(pkg)}
              navigate={navigate}
              onExpired={() => void query.refetch()}
            />
          ))}
        </ul>
      )}
      {!isPending(pkg) && finished}
    </div>
  );
}

/** Pedido do dono: botão, acompanhamento e outro pedido depois que o anterior termina. */
function RequestedPackage({ scope, navigate }: { scope: SubscriptionScope; navigate: Navigate }) {
  const [packageId, setPackageId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const explain = useExportErrors(scope);
  const sending = useRef(false);
  const area = useRef<HTMLDivElement>(null);

  /** Espera o pedido em curso, seja deste botão ou do que estava aqui antes de o bloco remontar. */
  const follow = useCallback(
    async (running: Promise<FullExportCreateResponse>) => {
      sending.current = true;
      setBusy(true);
      setError(null);
      const { signal, exportAttempt: attempt } = scope;
      try {
        const { id } = await running;
        if (signal.aborted) return;
        attempt.key = null;
        writeUrlIds({ pacote: id });
        setPackageId(id);
        // O botão clicado some: o foco fica no bloco, que passa a mostrar a situação.
        area.current?.focus();
      } catch (e) {
        if (signal.aborted || isAbortError(e)) return;
        if (!shouldPreserveExportKey(e)) attempt.key = null;
        setError(explain(e).message);
      } finally {
        if (!signal.aborted) {
          sending.current = false;
          setBusy(false);
        }
      }
    },
    [scope, explain],
  );

  // Lido depois de montar: na troca de empresa a URL nova só vale a partir daí.
  useEffect(() => {
    const id = readUrlId("pacote");
    if (id === null) writeUrlIds({ pacote: null });
    else setPackageId(id);
    // A tela de erro da assinatura desmonta o bloco sem encerrar o pedido.
    if (scope.exportAttempt.running !== null) void follow(scope.exportAttempt.running);
    return () => {
      sending.current = false;
      setBusy(false);
    };
  }, [scope, follow]);

  const forget = useCallback(() => {
    writeUrlIds({ pacote: null });
    setPackageId(null);
    setError("Este pacote não está mais disponível. Peça outro.");
    area.current?.focus();
  }, []);

  function request() {
    // Trava síncrona: dois cliques no mesmo instante chegam antes de o React desabilitar o botão.
    if (sending.current) return;
    const { exportAttempt: attempt } = scope;
    // Só troca depois de um pedido que teve resposta: rede e 5xx reenviam a mesma chave.
    attempt.key ??= crypto.randomUUID();
    const running = scope.exports.create(attempt.key).finally(() => {
      if (attempt.running === running) attempt.running = null;
    });
    attempt.running = running;
    void follow(running);
  }

  const button = (label: string, variant: "default" | "outline") => (
    <Button
      type="button"
      variant={variant}
      className={TOUCH_TARGET_CLASS}
      disabled={busy}
      onClick={request}
    >
      {busy ? "Pedindo…" : label}
    </Button>
  );

  return (
    <div ref={area} tabIndex={-1} className="min-w-0 space-y-3 outline-none">
      {packageId === null ? (
        button("Pedir pacote completo", "default")
      ) : (
        <PackageDetails
          key={packageId}
          scope={scope}
          packageId={packageId}
          navigate={navigate}
          onNotFound={forget}
          finished={button("Pedir outro pacote", "outline")}
        />
      )}
      {error !== null && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

/**
 * Portabilidade integral do dono (RF37.Obs4, RF29.Obs3), nas duas famílias de rotas. Com
 * `deliveryPackageId` mostra só a entrega automática de depois de D90 (RF37.R6): sem pedido, e sem
 * olhar o pacote que estiver na URL. A URL do link nunca é guardada, mostrada nem registrada.
 */
export function FullExport({
  scope,
  deliveryPackageId,
  headingLevel = "h2",
  navigate = assignLocation,
}: {
  scope: SubscriptionScope;
  deliveryPackageId?: string;
  headingLevel?: "h2" | "h3";
  /** Só os testes trocam a navegação até o download. */
  navigate?: Navigate;
}) {
  const headingId = useId();
  const Heading = headingLevel;
  const delivery = deliveryPackageId !== undefined;
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <Card className="min-w-0">
        <CardHeader className="min-w-0">
          <CardTitle>
            <Heading id={headingId} className="font-heading text-base leading-snug font-medium">
              {delivery ? "Entrega dos dados" : "Exportação completa dos dados"}
            </Heading>
          </CardTitle>
          <CardDescription className="break-words">
            {delivery
              ? "Arquivos preparados para você depois do cancelamento. Baixe todas as partes dentro da validade."
              : "Todos os lançamentos e o histórico, de todas as unidades, em planilhas CSV dentro de arquivos ZIP."}
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0">
          {delivery ? (
            <PackageDetails
              key={deliveryPackageId}
              scope={scope}
              packageId={deliveryPackageId}
              navigate={navigate}
            />
          ) : (
            <RequestedPackage scope={scope} navigate={navigate} />
          )}
        </CardContent>
      </Card>
    </section>
  );
}
