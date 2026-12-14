import {
  importDetailResponseSchema,
  importListResponseSchema,
  importNfeRefusalSchema,
  importRowsResponseSchema,
  importUploadResponseSchema,
} from "@app/core/contracts";
import { describe, expect, it } from "vitest";
// @ts-expect-error módulo .mjs sem tipos
import { answerImports, resetImports } from "../../e2e/fake-imports.mjs";

// A API falsa do E2E (e2e/fake-imports.mjs) repete o contrato à mão: este teste a mantém fiel a ele.
describe("API falsa das importações", () => {
  it("responde dentro do contrato de @app/core/contracts", () => {
    resetImports();
    const q =
      "/api/imports?kind=nfe_xml&unitId=0190a000-0000-7000-8000-0000000000a1&fileName=nota-ok.xml";
    const ok = answerImports("POST", q, Buffer.from("x"), { role: "staff", requestId: "r1" });
    const parsed = importUploadResponseSchema.safeParse(ok.body);
    expect(parsed.success ? null : parsed.error.issues).toBeNull();
    const dup = answerImports("POST", q.replace("nota-ok", "nota-repetida"), Buffer.from("x"), {
      role: "staff",
      requestId: "r2",
    });
    const p2 = importNfeRefusalSchema.safeParse(dup.body);
    expect(p2.success ? null : p2.error.issues).toBeNull();
    for (const id of [
      "0190a800-0000-7000-8000-000000000002",
      "0190a800-0000-7000-8000-000000000003",
    ]) {
      for (const role of ["owner", "manager"]) {
        const d = answerImports("GET", `/api/imports/${id}`, {}, { role });
        const p3 = importDetailResponseSchema.safeParse(d.body);
        expect(p3.success ? null : p3.error.issues, `${id} ${role}`).toBeNull();
      }
    }
    const l = answerImports("GET", "/api/imports", {}, { role: "owner" });
    expect(importListResponseSchema.safeParse(l.body).success).toBe(true);
    const r = answerImports(
      "GET",
      "/api/imports/0190a800-0000-7000-8000-000000000002/rows",
      {},
      { role: "owner" },
    );
    expect(importRowsResponseSchema.safeParse(r.body).success).toBe(true);
  });
});
