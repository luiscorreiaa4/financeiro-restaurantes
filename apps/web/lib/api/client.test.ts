import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ApiError, createApiClient } from "./client";

const healthSchema = z.object({ ok: z.boolean() });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("cliente da API", () => {
  it("devolve o dado validado quando a API responde 200 com corpo no contrato", async () => {
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async () => jsonResponse({ ok: true }),
    });

    await expect(api.get("/api/health", healthSchema)).resolves.toEqual({ ok: true });
  });

  it("chama baseUrl + caminho enviando os cookies da sessão", async () => {
    let called: { url: string; init?: RequestInit } | undefined;
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async (url, init) => {
        called = { url: String(url), init };
        return jsonResponse({ ok: true });
      },
    });

    await api.get("/api/health", healthSchema);

    expect(called?.url).toBe("http://api.local/api/health");
    expect(called?.init?.credentials).toBe("include");
  });

  it("put envia JSON com o método PUT e valida a resposta", async () => {
    let called: { url: string; init?: RequestInit } | undefined;
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async (url, init) => {
        called = { url: String(url), init };
        return jsonResponse({ ok: true });
      },
    });

    await expect(api.put("/api/settings/tax", { enabled: true }, healthSchema)).resolves.toEqual({
      ok: true,
    });

    expect(called?.url).toBe("http://api.local/api/settings/tax");
    expect(called?.init?.method).toBe("PUT");
    expect(called?.init?.body).toBe(JSON.stringify({ enabled: true }));
  });

  it("lança ApiError com o status quando a API responde erro", async () => {
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async () => jsonResponse({ error: "boom" }, 500),
    });

    await expect(api.get("/api/health", healthSchema)).rejects.toMatchObject({
      name: "ApiError",
      status: 500,
    });
  });

  it("lança ApiError quando o corpo foge do contrato", async () => {
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async () => jsonResponse({ ok: "sim" }),
    });

    await expect(api.get("/api/health", healthSchema)).rejects.toBeInstanceOf(ApiError);
  });

  it("lança ApiError com status 0 quando a API está fora do ar", async () => {
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });

    await expect(api.get("/api/health", healthSchema)).rejects.toMatchObject({
      name: "ApiError",
      status: 0,
    });
  });
});

describe("cliente da API: POST", () => {
  it("envia JSON com cookies e valida a resposta", async () => {
    let called: { url: string; init?: RequestInit } | undefined;
    const api = createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        called = { url: String(url), init };
        return jsonResponse({ ok: true });
      },
    });

    await expect(api.post("/api/x", { a: 1 }, healthSchema)).resolves.toEqual({ ok: true });

    expect(called?.url).toBe("/api/x");
    expect(called?.init?.method).toBe("POST");
    expect(called?.init?.credentials).toBe("include");
    expect(called?.init?.body).toBe('{"a":1}');
  });

  it("erro da API vira ApiError com o corpo {code, message}", async () => {
    const api = createApiClient({
      baseUrl: "",
      fetch: async () => jsonResponse({ code: "INVALID_OTP", message: "Código inválido." }, 400),
    });

    await expect(api.post("/api/x", {}, healthSchema)).rejects.toMatchObject({
      status: 400,
      body: { code: "INVALID_OTP" },
    });
  });
});

describe("cliente da API: PATCH", () => {
  it("envia JSON com o método PATCH e valida a resposta", async () => {
    let called: { url: string; init?: RequestInit } | undefined;
    const api = createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        called = { url: String(url), init };
        return jsonResponse({ ok: true });
      },
    });

    await expect(api.patch("/api/x", { a: 1 }, healthSchema)).resolves.toEqual({ ok: true });

    expect(called?.init?.method).toBe("PATCH");
    expect(called?.init?.credentials).toBe("include");
    expect(called?.init?.body).toBe('{"a":1}');
  });
  it("envia X-Context quando contextHeader devolve valor", async () => {
    let headers: Headers | undefined;
    const api = createApiClient({
      baseUrl: "http://api.local",
      contextHeader: () => "t1.all",
      fetch: async (_url, init) => {
        headers = new Headers(init?.headers);
        return jsonResponse({ ok: true });
      },
    });

    await api.get("/api/health", healthSchema);

    expect(headers?.get("x-context")).toBe("t1.all");
  });

  it("não envia X-Context quando contextHeader devolve null", async () => {
    let headers: Headers | undefined;
    const api = createApiClient({
      baseUrl: "http://api.local",
      contextHeader: () => null,
      fetch: async (_url, init) => {
        headers = new Headers(init?.headers);
        return jsonResponse({ ok: true });
      },
    });

    await api.post("/api/x", {}, healthSchema);

    expect(headers?.has("x-context")).toBe(false);
  });

  it("onError recebe o ApiError do 401 e o erro continua sendo lançado", async () => {
    const seen: ApiError[] = [];
    const api = createApiClient({
      baseUrl: "http://api.local",
      onError: (e) => seen.push(e),
      fetch: async () => jsonResponse({ code: "UNAUTHORIZED" }, 401),
    });

    await expect(api.get("/api/me", healthSchema)).rejects.toMatchObject({ status: 401 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.status).toBe(401);
  });
});

describe("cliente da API: DELETE com corpo", () => {
  it("delete envia o corpo em JSON, o método DELETE e o X-Context", async () => {
    let called: { url: string; init?: RequestInit } | undefined;
    const api = createApiClient({
      baseUrl: "http://api.local",
      contextHeader: () => "t1.all",
      fetch: async (url, init) => {
        called = { url: String(url), init };
        return jsonResponse({ ok: true });
      },
    });

    await api.delete("/api/entries/1", { reason: "duplicado" }, healthSchema);

    expect(called?.url).toBe("http://api.local/api/entries/1");
    expect(called?.init?.method).toBe("DELETE");
    expect(called?.init?.body).toBe(JSON.stringify({ reason: "duplicado" }));
    const headers = called?.init?.headers as Headers;
    expect(headers.get("x-context")).toBe("t1.all");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("delete com resposta fora do contrato vira ApiError", async () => {
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async () => jsonResponse({ ok: "sim" }),
    });
    await expect(api.delete("/api/entries/1", {}, healthSchema)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("cliente da API: envio binário", () => {
  it("postBinary manda o Blob sem JSON.stringify, com octet-stream e os cabeçalhos dados", async () => {
    let called: { url: string; init?: RequestInit } | undefined;
    const api = createApiClient({
      baseUrl: "http://api.local",
      fetch: async (url, init) => {
        called = { url: String(url), init };
        return jsonResponse({ ok: true }, 202);
      },
    });
    const file = new Blob(["a,b\n1,2"]);

    await expect(
      api.postBinary(
        "/api/imports?kind=sales_report",
        file,
        { headers: { "X-Client-Request-Id": "k1" } },
        healthSchema,
      ),
    ).resolves.toEqual({ ok: true });

    expect(called?.url).toBe("http://api.local/api/imports?kind=sales_report");
    expect(called?.init?.method).toBe("POST");
    expect(called?.init?.credentials).toBe("include");
    expect(called?.init?.body).toBe(file);
    const headers = new Headers(called?.init?.headers);
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("x-client-request-id")).toBe("k1");
  });

  it("postBinary leva X-Context", async () => {
    let headers: Headers | undefined;
    const api = createApiClient({
      baseUrl: "",
      contextHeader: () => "t1.all",
      fetch: async (_url, init) => {
        headers = new Headers(init?.headers);
        return jsonResponse({ ok: true });
      },
    });

    await api.postBinary("/api/imports", new Blob(["x"]), {}, healthSchema);

    expect(headers?.get("x-context")).toBe("t1.all");
  });

  it("erro 413 vira ApiError com body {code:'file_too_large'}", async () => {
    const seen: ApiError[] = [];
    const api = createApiClient({
      baseUrl: "",
      onError: (e) => seen.push(e),
      fetch: async () => jsonResponse({ code: "file_too_large" }, 413),
    });

    await expect(
      api.postBinary("/api/imports", new Blob(["x"]), {}, healthSchema),
    ).rejects.toMatchObject({ name: "ApiError", status: 413, body: { code: "file_too_large" } });
    expect(seen).toHaveLength(1);
  });

  it("resposta fora do schema vira ApiError", async () => {
    const api = createApiClient({
      baseUrl: "",
      fetch: async () => jsonResponse({ ok: "sim" }, 202),
    });

    await expect(
      api.postBinary("/api/imports", new Blob(["x"]), {}, healthSchema),
    ).rejects.toBeInstanceOf(ApiError);
  });
});
