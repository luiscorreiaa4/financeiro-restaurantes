import { describe, expect, it } from "vitest";
import { parseDreParams, serializeDreParams } from "./dre-params";

const TODAY = "2026-12-14";

describe("parâmetros da DRE", () => {
  it("lê mês e detalhe válidos", () => {
    const p = parseDreParams(new URLSearchParams("month=2026-10&detail=categories"), TODAY);
    expect(p).toEqual({ month: "2026-10", detail: "categories" });
  });

  it("mês inválido ou ausente cai no mês corrente de America/Sao_Paulo (today do servidor)", () => {
    for (const q of ["", "month=2026-13", "month=abc", "month=0000-01", "month=2026-1"]) {
      expect(parseDreParams(new URLSearchParams(q), TODAY).month).toBe("2026-12");
    }
  });

  it("detalhe inválido volta a grupos", () => {
    expect(parseDreParams(new URLSearchParams("detail=tudo"), TODAY).detail).toBe("groups");
  });

  it("serializa e lê de volta o mesmo estado", () => {
    const p = { month: "2026-02", detail: "categories" } as const;
    expect(parseDreParams(new URLSearchParams(serializeDreParams(p)), TODAY)).toEqual(p);
  });
});
