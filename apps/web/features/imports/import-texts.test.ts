import {
  IMPORT_ERROR_CODES,
  IMPORT_ROW_ERROR_CODES,
  NFE_IMPORT_ERROR_CODES,
} from "@app/core/contracts";
import { describe, expect, it } from "vitest";
import {
  IMPORT_ACTION_ERROR_TEXTS,
  IMPORT_DECISION_LABELS,
  IMPORT_ERROR_TEXTS,
  IMPORT_KIND_LABELS,
  IMPORT_ROW_ERROR_TEXTS,
  IMPORT_ROW_STATUS_LABELS,
  IMPORT_STATUS_LABELS,
  importErrorText,
} from "./import-texts";

const GENERIC = "Não foi possível concluir. Tente de novo.";

describe("textos das importações", () => {
  it("todo código do contrato tem texto não vazio", () => {
    for (const code of IMPORT_ERROR_CODES) {
      expect(IMPORT_ERROR_TEXTS[code].trim(), code).not.toBe("");
    }
    for (const code of NFE_IMPORT_ERROR_CODES) {
      expect(IMPORT_ERROR_TEXTS[code].trim(), code).not.toBe("");
    }
    for (const code of IMPORT_ROW_ERROR_CODES) {
      expect(IMPORT_ROW_ERROR_TEXTS[code].trim(), code).not.toBe("");
    }
    for (const text of Object.values(IMPORT_ACTION_ERROR_TEXTS)) {
      expect(text.trim()).not.toBe("");
    }
  });

  it("código desconhecido cai no texto genérico", () => {
    expect(importErrorText("codigo_que_nao_existe")).toBe(GENERIC);
  });

  it("código conhecido devolve o texto próprio", () => {
    expect(importErrorText("mapping_needed")).toBe(IMPORT_ERROR_TEXTS.mapping_needed);
    expect(importErrorText("import_has_restricted")).toBe(
      IMPORT_ACTION_ERROR_TEXTS.import_has_restricted,
    );
  });

  it("rótulos de tipo, situação e decisão são os do plano", () => {
    expect(IMPORT_KIND_LABELS).toEqual({
      spreadsheet_entries: "Planilha de lançamentos",
      sales_report: "Relatório de vendas",
      bank_statement: "Extrato bancário (OFX ou CSV)",
      nfe_xml: "Nota fiscal (XML)",
    });
    expect(IMPORT_STATUS_LABELS).toEqual({
      analyzing: "Analisando",
      awaiting_confirmation: "Aguardando confirmação",
      importing: "Gravando",
      completed: "Concluída",
      failed: "Falhou",
      undone: "Desfeita",
    });
    expect(IMPORT_ROW_STATUS_LABELS).toEqual({
      ok: "Ok",
      duplicate: "Duplicada",
      error: "Com erro",
    });
    expect(IMPORT_DECISION_LABELS).toEqual({
      import: "Importar",
      skip: "Não importar",
      reconcile: "Conciliar",
    });
  });
});
