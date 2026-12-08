import { describe, expect, it } from "vitest";
import { IMPORT_ERROR_CODES, IMPORT_MAPPABLE_KINDS, importDecisionBodySchema } from "./imports";

const entryId = "01890a5d-ac96-774b-bcce-b302099a8057";
const accepts = (body: unknown) => importDecisionBodySchema.safeParse(body).success;

describe("contrato da conciliação do extrato (RF35.Obs5)", () => {
  it("`reconcile` exige o lançamento; as outras decisões o proíbem", () => {
    expect(accepts({ decision: "reconcile", entryId })).toBe(true);
    expect(accepts({ decision: "reconcile" })).toBe(false);
    for (const decision of ["import", "skip"]) {
      expect(accepts({ decision })).toBe(true);
      expect(accepts({ decision, entryId })).toBe(false);
    }
    expect(accepts({ decision: "reconcile", entryId: "x" })).toBe(false);
    expect(accepts({ decision: "skip", outro: 1 })).toBe(false);
  });

  it("extrato tem colunas a mapear (CSV) e OFX inválido tem código próprio", () => {
    expect(IMPORT_MAPPABLE_KINDS).toContain("bank_statement");
    expect(IMPORT_ERROR_CODES).toContain("ofx_invalid");
    // Todo tipo tem leitor: não há mais tipo sem suporte.
    expect(IMPORT_ERROR_CODES).not.toContain("unsupported_kind");
  });
});
