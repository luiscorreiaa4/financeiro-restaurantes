import { mkdir, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { MediaStore, TenantFileArea } from "@app/core";
import { type FileGate, storeInGate, uuidv7 } from "@app/db";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertOwnedKey(tenantId: string, key: string): void {
  if (!UUID_RE.test(tenantId)) throw new Error("tenantId inválido para exclusão de mídia");
  const prefix = `${tenantId}/`;
  if (!key.startsWith(prefix)) throw new Error("chave de mídia fora do escopo da empresa");
  const file = key.slice(prefix.length);
  if (
    file.length === 0 ||
    file.includes("/") ||
    file.includes("\\") ||
    file.includes("..") ||
    file.includes("\0")
  ) {
    throw new Error("chave de mídia inválida para exclusão");
  }
}

/** Nome dentro da área da empresa; a barra só separa subpastas. */
function assertInside(tenantId: string, prefix: string, key: string): string {
  if (!UUID_RE.test(tenantId)) throw new Error("tenantId inválido para a limpeza");
  const root = `${prefix}${tenantId}/`;
  if (!key.startsWith(root)) throw new Error("chave fora da área da empresa");
  const inside = key.slice(root.length);
  if (/[\\\0]/.test(inside) || inside.split("/").some((part) => ["", ".", ".."].includes(part)))
    throw new Error("chave inválida para a limpeza");
  return inside;
}

/** Área da empresa em memória, para testes. `prefix` termina em barra ou é vazio. */
export function memoryTenantArea(files: Map<string, unknown>, prefix: string): TenantFileArea {
  return {
    async list(tenantId) {
      if (!UUID_RE.test(tenantId)) throw new Error("tenantId inválido para a limpeza");
      return [...files.keys()].filter((key) => key.startsWith(`${prefix}${tenantId}/`));
    },
    async purge({ tenantId, key }) {
      assertInside(tenantId, prefix, key);
      files.delete(key);
    },
  };
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Área da empresa em disco (RF37.R6). A pasta da empresa e as subpastas têm de ser reais: uma que
 * seja link levaria a limpeza para fora, então falha. Link solto é listado e removido como link.
 */
export function localTenantArea(root: string, prefix: string): TenantFileArea {
  /** O caminho, se existe e não passa por link nenhum abaixo da raiz. */
  async function realFolder(...parts: string[]): Promise<string | null> {
    const folder = resolve(root, prefix, ...parts);
    try {
      const [base, real] = await Promise.all([realpath(root), realpath(folder)]);
      if (real !== resolve(base, prefix, ...parts)) throw new Error("pasta da empresa é um link");
      return folder;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }
  async function walk(folder: string, prefixKey: string): Promise<string[]> {
    const keys: string[] = [];
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const key = prefixKey + item.name;
      if (item.isDirectory()) keys.push(...(await walk(join(folder, item.name), `${key}/`)));
      else keys.push(key);
    }
    return keys;
  }
  return {
    async list(tenantId) {
      if (!UUID_RE.test(tenantId)) throw new Error("tenantId inválido para a limpeza");
      const folder = await realFolder(tenantId);
      return folder === null ? [] : walk(folder, `${prefix}${tenantId}/`);
    },
    async purge({ tenantId, key }) {
      const parts = assertInside(tenantId, prefix, key).split("/");
      const name = parts.pop() ?? "";
      const folder = await realFolder(tenantId, ...parts);
      if (folder === null) return;
      // `unlink` tira o próprio link, nunca o destino.
      await unlink(join(folder, name)).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
    },
  };
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/csv": "csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/x-ofx": "ofx",
  "application/ofx": "ofx",
};

function extensionOf(contentType: string): string {
  return EXTENSIONS[contentType.split(";")[0]?.trim().toLowerCase() ?? ""] ?? "bin";
}

/**
 * `MediaStore` em memória, para testes. A chave é sempre prefixada pelo tenant (a mídia nunca é
 * exposta por endereço público, RF13.R1).
 */
export function createInMemoryMediaStore(): MediaStore &
  TenantFileArea & {
    readonly files: Map<string, { bytes: Uint8Array; contentType: string }>;
  } {
  const files = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    files,
    async put({ tenantId, bytes, contentType }) {
      const key = `${tenantId}/${uuidv7()}.${extensionOf(contentType)}`;
      files.set(key, { bytes, contentType });
      return { key };
    },
    async get(key) {
      return files.get(key) ?? null;
    },
    async signedUrl(key) {
      return `memory://${key}`;
    },
    async delete({ tenantId, key }) {
      assertOwnedKey(tenantId, key);
      files.delete(key);
    },
    ...memoryTenantArea(files, ""),
  };
}

/**
 * `MediaStore` em disco, só para desenvolvimento (o S3 chega na E10, com a regra de ciclo de vida
 * de 90 dias do áudio). Recusa `NODE_ENV=production` e qualquer chave que escape da pasta.
 */
export class LocalMediaStoreInProductionError extends Error {
  constructor() {
    super("O LocalMediaStore é só para desenvolvimento e não sobe com NODE_ENV=production");
    this.name = "LocalMediaStoreInProductionError";
  }
}

export function createLocalMediaStore(deps: {
  directory: string;
  nodeEnv: string;
}): MediaStore & TenantFileArea {
  if (deps.nodeEnv === "production") throw new LocalMediaStoreInProductionError();
  const root = resolve(deps.directory, "store");
  const pathFor = (key: string) => {
    const full = resolve(root, key);
    if (!full.startsWith(root + sep)) throw new Error("chave de mídia fora da pasta");
    return full;
  };
  return {
    async put({ tenantId, bytes, contentType }) {
      const key = `${tenantId}/${uuidv7()}.${extensionOf(contentType)}`;
      const path = pathFor(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      await writeFile(`${path}.type`, contentType);
      return { key };
    },
    async get(key) {
      try {
        const path = pathFor(key);
        const [bytes, contentType] = await Promise.all([
          readFile(path),
          readFile(`${path}.type`, "utf8"),
        ]);
        return { bytes: new Uint8Array(bytes), contentType };
      } catch {
        return null;
      }
    },
    async signedUrl(key) {
      return `file://${join(root, key)}`;
    },
    async delete({ tenantId, key }) {
      assertOwnedKey(tenantId, key);
      const tenantRoot = resolve(root, tenantId);
      const full = resolve(root, key);
      if (!tenantRoot.startsWith(root + sep) || !full.startsWith(tenantRoot + sep)) {
        throw new Error("chave de mídia fora do escopo da empresa");
      }
      await Promise.all([rm(full, { force: true }), rm(`${full}.type`, { force: true })]);
    },
    ...localTenantArea(root, ""),
  };
}

/** Toda gravação de mídia passa pelo dreno do encerramento (RF37.R6). */
export function createGatedMediaStore<S extends MediaStore>(
  store: S,
  gate: Pick<FileGate, "enter">,
): S {
  return {
    ...store,
    put: (input) =>
      storeInGate(
        gate,
        input.tenantId,
        () => store.put(input),
        ({ key }) => store.delete({ tenantId: input.tenantId, key }),
      ),
  };
}
