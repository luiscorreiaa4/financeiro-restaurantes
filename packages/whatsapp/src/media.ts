import { fail, MEDIA_TOO_LARGE, type MediaDownloader, ok } from "@app/core";

export interface MetaMediaDownloaderOptions {
  readonly accessToken: string;
  /** Ex.: `v21.0`. Mesma versão usada no envio. */
  readonly apiVersion: string;
  readonly fetch?: typeof fetch;
  /** Só os testes mudam isto. */
  readonly graphBaseUrl?: string;
}

/**
 * Download de mídia recebida na Cloud API (doc da Meta, conferida em 30/10/2026): primeiro um GET
 * em `/<media-id>` devolve a `url` (que vale **5 minutos**); depois um GET na `url` com o mesmo
 * token devolve os bytes. Erro de rede ou resposta fora de 2xx vira `MediaUnavailable`, e o job é
 * retentado com uma URL nova. O token nunca vai para log nem para a mensagem de erro.
 */
export function createMetaMediaDownloader(options: MetaMediaDownloaderOptions): MediaDownloader {
  const doFetch = options.fetch ?? fetch;
  const base = options.graphBaseUrl ?? "https://graph.facebook.com";
  const headers = { authorization: `Bearer ${options.accessToken}` };
  return {
    async download(mediaId, limits) {
      const maxBytes = limits?.maxBytes;
      try {
        const meta = await doFetch(`${base}/${options.apiVersion}/${encodeURIComponent(mediaId)}`, {
          headers,
        });
        if (!meta.ok) return fail("MediaUnavailable", { detail: `meta_${meta.status}` });
        const info = (await meta.json()) as {
          url?: unknown;
          mime_type?: unknown;
          file_size?: unknown;
        };
        if (typeof info.url !== "string") return fail("MediaUnavailable", { detail: "sem_url" });
        const tooLarge = () => fail("MediaUnavailable", { detail: MEDIA_TOO_LARGE });
        if (
          maxBytes !== undefined &&
          typeof info.file_size === "number" &&
          info.file_size > maxBytes
        ) {
          return tooLarge();
        }
        const file = await doFetch(info.url, { headers });
        if (!file.ok) return fail("MediaUnavailable", { detail: `download_${file.status}` });
        const declared = Number(file.headers.get("content-length"));
        if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
          await file.body?.cancel();
          return tooLarge();
        }
        const bytes = await readBody(file, maxBytes);
        if (bytes === null) return tooLarge();
        const contentType =
          file.headers.get("content-type") ??
          (typeof info.mime_type === "string" ? info.mime_type : "application/octet-stream");
        return ok({ bytes, contentType });
      } catch {
        return fail("MediaUnavailable", { detail: "rede" });
      }
    },
  };
}

/** Lê o corpo aos poucos e para (cancelando o stream) assim que passa do limite; nulo = passou. */
async function readBody(
  response: Response,
  maxBytes: number | undefined,
): Promise<Uint8Array | null> {
  if (maxBytes === undefined || response.body === null) {
    const all = new Uint8Array(await response.arrayBuffer());
    return maxBytes !== undefined && all.length > maxBytes ? null : all;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
