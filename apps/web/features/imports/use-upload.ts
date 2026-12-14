"use client";

import { DOCUMENT_MAX_BYTES, type ImportKind } from "@app/core";
import type { ImportItem, ImportNfeRefusal } from "@app/core/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { tenantKey } from "@/lib/query/keys";
import { apiErrorCode } from "./api-error-code";
import { type ImportsScope, nfeRefusalOf } from "./use-imports";

export type UploadInput = { kind: ImportKind; unitId: string; file: File };

export type UploadOutcome =
  /** Planilha, relatório ou extrato na fila de análise (202). */
  | { kind: "queued"; item: ImportItem }
  /** XML registrado na própria requisição (201, ou 200 na repetição). */
  | { kind: "nfe_ok"; item: ImportItem; missingCnpj: boolean }
  /** XML recusado: o código e, no duplicado, quando e por quem foi registrado. */
  | { kind: "nfe_refused"; refusal: ImportNfeRefusal }
  /** `code`: o da API, `network` se ela não respondeu, ou `file_too_large`/`empty_file` da tela. */
  | { kind: "error"; code: string };

/**
 * Envia o arquivo inteiro (corpo bruto) com uma chave de tentativa por pedido exato
 * (`escrita-idempotente.md`): erro de rede, 5xx, 503 e 409 `already_submitted` reenviam a mesma;
 * a chave só troca depois de um pedido que a API registrou (lote enfileirado, XML registrado ou
 * recusado). Trava síncrona contra duplo clique: a segunda chamada devolve o envio em andamento.
 */
export function useUpload(scope: ImportsScope) {
  const queryClient = useQueryClient();
  const attempt = useRef<{ key: string; signature: string } | null>(null);
  const inflight = useRef<Promise<UploadOutcome> | null>(null);
  const [pending, setPending] = useState(false);

  async function run({ kind, unitId, file }: UploadInput): Promise<UploadOutcome> {
    if (file.size > DOCUMENT_MAX_BYTES) return { kind: "error", code: "file_too_large" };
    if (file.size === 0) return { kind: "error", code: "empty_file" };

    const signature = JSON.stringify([kind, unitId, file.name, file.size, file.lastModified]);
    if (attempt.current === null || attempt.current.signature !== signature) {
      attempt.current = { key: crypto.randomUUID(), signature };
    }
    const done = async (outcome: UploadOutcome): Promise<UploadOutcome> => {
      attempt.current = null;
      // O lote novo entra na lista; o XML registrado também cria lançamentos.
      const lists = [
        queryClient.invalidateQueries({ queryKey: tenantKey(scope.ctx, "imports"), exact: true }),
      ];
      if (outcome.kind === "nfe_ok") {
        lists.push(queryClient.invalidateQueries({ queryKey: tenantKey(scope.ctx, "entries") }));
      }
      await Promise.all(lists);
      return outcome;
    };

    try {
      const response = await scope.api.upload(
        { kind, unitId, fileName: file.name },
        file,
        attempt.current.key,
      );
      if (response.item.status === "failed") {
        // Repetição de um pedido que a API já gravou como falho: a chave foi usada.
        return await done({ kind: "error", code: response.item.errorCode ?? "job_failed" });
      }
      if (response.item.kind === "nfe_xml") {
        return await done({
          kind: "nfe_ok",
          item: response.item,
          missingCnpj: response.missingCnpj,
        });
      }
      return await done({ kind: "queued", item: response.item });
    } catch (e) {
      const refusal = nfeRefusalOf(e);
      if (refusal !== null) return await done({ kind: "nfe_refused", refusal });
      return { kind: "error", code: apiErrorCode(e) };
    }
  }

  function send(input: UploadInput): Promise<UploadOutcome> {
    if (inflight.current !== null) return inflight.current;
    setPending(true);
    const promise = run(input).finally(() => {
      inflight.current = null;
      setPending(false);
    });
    inflight.current = promise;
    return promise;
  }

  return { send, pending };
}
