import { describe, expect, it } from "vitest";
import { type ApiClient, ApiError } from "@/lib/api/client";
import { importsApi } from "./imports-api";
import { entrySummaryFixture, importFixture, importId } from "./imports-test-helpers";

type Call = { method: string; path: string; body?: unknown; options?: unknown };

/** Cliente falso: registra a chamada e devolve o que foi preparado, sem validar o schema. */
function recordingClient(response: unknown = {}) {
  const calls: Call[] = [];
  const answer = <T>(call: Call) => {
    calls.push(call);
    return Promise.resolve(response as T);
  };
  const client: ApiClient = {
    get: (path) => answer({ method: "GET", path }),
    post: (path, body) => answer({ method: "POST", path, body }),
    patch: (path, body) => answer({ method: "PATCH", path, body }),
    put: (path, body) => answer({ method: "PUT", path, body }),
    delete: (path, body) => answer({ method: "DELETE", path, body }),
    postBinary: (path, body, options) => answer({ method: "POST", path, body, options }),
  };
  return { client, calls };
}

const ID = importId(1);

describe("cliente das importações (/api/imports*)", () => {
  it("lista sem cursor e com cursor", async () => {
    const { client, calls } = recordingClient();
    const api = importsApi(client);
    await api.list();
    await api.list(importId(7));
    expect(calls.map((c) => c.path)).toEqual([
      "/api/imports",
      `/api/imports?cursor=${importId(7)}`,
    ]);
  });

  it("detalhe e linhas levam status e cursor só quando informados (cursor 0 vale)", async () => {
    const { client, calls } = recordingClient();
    const api = importsApi(client);
    await api.detail(ID);
    await api.rows(ID, {});
    await api.rows(ID, { status: "error", cursor: 0 });
    await api.rows(ID, { status: "duplicate", cursor: 50 });
    expect(calls.map((c) => c.path)).toEqual([
      `/api/imports/${ID}`,
      `/api/imports/${ID}/rows`,
      `/api/imports/${ID}/rows?status=error&cursor=0`,
      `/api/imports/${ID}/rows?status=duplicate&cursor=50`,
    ]);
  });

  it("envio do arquivo vai em postBinary com a query e a chave de tentativa", async () => {
    const { client, calls } = recordingClient();
    const file = new Blob(["a;b"], { type: "text/csv" });
    await importsApi(client).upload(
      { kind: "sales_report", unitId: importId(900), fileName: "vendas de dezembro.csv" },
      file,
      "0193a1b2-0000-4000-8000-000000000001",
    );
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.method).toBe("POST");
    expect(call?.path).toBe(
      `/api/imports?kind=sales_report&unitId=${importId(900)}&fileName=vendas+de+dezembro.csv`,
    );
    expect(call?.body).toBe(file);
    expect(call?.options).toEqual({
      headers: { "X-Client-Request-Id": "0193a1b2-0000-4000-8000-000000000001" },
    });
  });

  it("mapeamento, decisão, confirmação e desfazer usam o método e o corpo da API", async () => {
    const { client, calls } = recordingClient({ item: importFixture() });
    const api = importsApi(client);
    const body = { decision: "reconcile", entryId: importId(5) } as const;
    await api.decide(ID, 3, body);
    await api.confirm(ID, { expectedVersion: 2 });
    await api.undo(ID);
    expect(calls).toEqual([
      { method: "PATCH", path: `/api/imports/${ID}/rows/3`, body },
      { method: "POST", path: `/api/imports/${ID}/confirm`, body: { expectedVersion: 2 } },
      { method: "POST", path: `/api/imports/${ID}/undo`, body: {} },
    ]);
  });

  it("entrySummary lê o lançamento por id e devolve null no 404", async () => {
    const { client, calls } = recordingClient(entrySummaryFixture());
    await expect(importsApi(client).entrySummary(importId(500))).resolves.toMatchObject({
      description: "Gás de cozinha",
    });
    expect(calls[0]).toMatchObject({ method: "GET", path: `/api/entries/${importId(500)}` });

    const missing: ApiClient = {
      ...client,
      get: () => Promise.reject(new ApiError("nada", 404, { code: "not_found" })),
    };
    await expect(importsApi(missing).entrySummary(importId(500))).resolves.toBeNull();
  });

  it("entrySummary repassa erro que não é 404", async () => {
    const { client } = recordingClient();
    const broken: ApiClient = {
      ...client,
      get: () => Promise.reject(new ApiError("fora", 500, { code: "internal" })),
    };
    await expect(importsApi(broken).entrySummary(importId(500))).rejects.toMatchObject({
      status: 500,
    });
  });
});
