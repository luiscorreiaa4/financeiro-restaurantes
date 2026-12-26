"use client";

import type { OwnedSubscriptionList } from "@app/core/contracts";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api/client";
import { listOwnedSubscriptions } from "./subscription-api";
import { OwnedSubscription } from "./subscription-screen";
import { createOwnedListClient, readUrlId, writeUrlIds } from "./use-subscription";

type OwnedItem = OwnedSubscriptionList["items"][number];

const STATUS_LABELS: Record<OwnedItem["accountStatus"], string> = {
  active: "Ativa",
  read_only: "Somente leitura",
  canceled: "Cancelada",
};

const TOUCH_TARGET_CLASS = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";

const LOST_ACCESS =
  "Você não tem mais acesso a essa empresa por aqui: ela voltou a ter unidade ativa ou o seu vínculo mudou.";
const CHANGED = "A situação dessa empresa mudou. Abra de novo para ver como ela está agora.";
const LOST_PACKAGE = "Este pacote não está mais disponível. Peça outro.";

type State = {
  /** `null` enquanto a lista é lida. */
  items: readonly OwnedItem[] | null;
  failed: boolean;
  selectedId: string | null;
  notice: string | null;
  /** O que reabrir quando a lista chegar: o vínculo da URL ou o que perdeu só o pacote. */
  resume: { id: string; notice: string | null } | null;
  /** Vínculo que um 404 fechou; se ele não for reaberto, a pessoa é avisada. */
  closedId: string | null;
};

const INITIAL: State = {
  items: null,
  failed: false,
  selectedId: null,
  notice: null,
  resume: null,
  closedId: null,
};

/** A lista nova decide: o vínculo aberto (ou a reabrir) só continua se ainda estiver nela. */
function withList(state: State, items: readonly OwnedItem[]): State {
  const wanted = state.selectedId ?? state.resume?.id ?? null;
  const base = { ...INITIAL, items };
  const listed = (id: string) => items.some((item) => item.membershipId === id);
  if (wanted !== null && listed(wanted)) {
    return { ...base, selectedId: wanted, notice: state.resume?.notice ?? state.notice };
  }
  const goneId = state.closedId ?? state.selectedId;
  if (goneId === null) return { ...base, notice: state.notice };
  // Ainda na lista: a pessoa não perdeu a empresa. Não reabre sozinho, para não entrar em laço.
  return { ...base, notice: listed(goneId) ? CHANGED : LOST_ACCESS };
}

/**
 * Empresas em que a pessoa é dona e que estão sem unidade ativa (RNF02.R8, DD-55), fora do seletor
 * da casca. A escolhida abre assinatura, faturas e pacote pelo vínculo, sem virar contexto: nada de
 * `fr_ctx`, `/api/context` ou `X-Context`. Quem decide quem é elegível é a API; sem empresa elegível
 * o bloco não existe.
 */
export function OwnedSubscriptions() {
  const [state, setState] = useState<State>(INITIAL);
  const [reading, setReading] = useState(0);
  const { items, selectedId, notice } = state;
  const reload = () => setReading((count) => count + 1);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reading` é o pedido de reler a lista.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    listOwnedSubscriptions(createOwnedListClient(signal)).then(
      (list) => {
        if (!signal.aborted) setState((current) => withList(current, list.items));
      },
      (error: unknown) => {
        if (signal.aborted) return;
        // 403: nenhum vínculo da pessoa serve. É o mesmo que lista vazia.
        const refused = error instanceof ApiError && error.status === 403;
        setState((current) =>
          refused ? withList(current, []) : { ...current, failed: current.items === null },
        );
      },
    );
    return () => controller.abort();
  }, [reading]);

  // O vínculo da URL é retomado uma vez, depois de montar. Id que não é UUID nem chega aqui.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const id = readUrlId("vinculo");
    if (id !== null) setState((current) => ({ ...current, resume: { id, notice: null } }));
  }, []);

  // Sem vínculo aberto, a URL não guarda vínculo nem pacote.
  useEffect(() => {
    if (items !== null && selectedId === null) writeUrlIds({ vinculo: null, pacote: null });
  }, [items, selectedId]);

  // Foco previsível: no bloco da empresa que a pessoa abriu, ou no aviso que apareceu.
  const panel = useRef<HTMLDivElement>(null);
  const chosen = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: roda quando o vínculo aberto muda.
  useEffect(() => {
    if (chosen.current) panel.current?.focus();
    chosen.current = false;
  }, [selectedId]);
  const noticeText = useRef<HTMLParagraphElement>(null);
  const announced = useRef<string | null>(null);
  useEffect(() => {
    if (notice !== null && announced.current !== notice) noticeText.current?.focus();
    announced.current = notice;
  }, [notice]);

  function choose(id: string) {
    if (id === selectedId) {
      panel.current?.focus();
      return;
    }
    chosen.current = true;
    // O pacote na URL é do vínculo anterior.
    writeUrlIds({ vinculo: id, pacote: null });
    setState((current) => ({ ...current, selectedId: id, notice: null }));
  }

  /**
   * 404 em qualquer operação do vínculo aberto: some tudo já e a lista é relida. Se o que sumiu pode
   * ter sido só o pacote da URL, ele sai da URL e o vínculo reabre uma vez, se ainda estiver na lista.
   */
  function close(id: string) {
    const hadPackage = readUrlId("pacote") !== null;
    writeUrlIds(hadPackage ? { pacote: null } : { vinculo: null, pacote: null });
    setState({
      ...INITIAL,
      closedId: id,
      resume: hadPackage ? { id, notice: LOST_PACKAGE } : null,
    });
    reload();
  }

  if (items === null) {
    if (!state.failed) return null;
    return (
      <div role="alert" className="flex max-w-2xl flex-col items-start gap-2 text-sm">
        <p>Não foi possível verificar se você tem empresas sem unidade ativa.</p>
        <Button
          type="button"
          variant="outline"
          className={TOUCH_TARGET_CLASS}
          onClick={() => {
            setState((current) => ({ ...current, failed: false }));
            reload();
          }}
        >
          Tentar de novo
        </Button>
      </div>
    );
  }

  const noticeBlock =
    notice === null ? null : (
      <p
        ref={noticeText}
        role="alert"
        tabIndex={-1}
        className="rounded-lg border p-3 text-sm break-words outline-none"
      >
        {notice}
      </p>
    );
  if (items.length === 0) return noticeBlock;

  const selected = items.find((item) => item.membershipId === selectedId);
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">Suas empresas sem unidade ativa</h2>
        <p className="text-sm text-muted-foreground">
          Escolha uma empresa para ver a assinatura e os dados dela.
        </p>
      </div>
      {noticeBlock}
      <ul className="flex max-w-2xl flex-col gap-2">
        {items.map((item) => (
          <li
            key={item.membershipId}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-sm font-medium break-words">{item.tenantName}</span>
              <Badge variant="outline" className="w-fit">
                {STATUS_LABELS[item.accountStatus]}
              </Badge>
            </div>
            <Button
              type="button"
              variant="outline"
              className={TOUCH_TARGET_CLASS}
              aria-label={`Abrir assinatura de ${item.tenantName}`}
              aria-pressed={item.membershipId === selectedId}
              onClick={() => choose(item.membershipId)}
            >
              Abrir
            </Button>
          </li>
        ))}
      </ul>
      {selected !== undefined && (
        // `key`: trocar de vínculo desmonta tudo do anterior antes de mostrar o próximo.
        // biome-ignore lint/a11y/useSemanticElements: agrupa o bloco da empresa para receber o foco.
        <div
          key={selected.membershipId}
          ref={panel}
          role="group"
          aria-label={selected.tenantName}
          tabIndex={-1}
          className="min-w-0 border-t pt-4 outline-none"
        >
          <OwnedSubscription
            membershipId={selected.membershipId}
            tenantName={selected.tenantName}
            onChanged={reload}
            onNotFound={() => close(selected.membershipId)}
          />
        </div>
      )}
    </section>
  );
}
