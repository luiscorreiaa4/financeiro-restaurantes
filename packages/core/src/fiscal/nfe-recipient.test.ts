import { describe, expect, it } from "vitest";
import { ISSUER_CNPJ, nfeTree, RECIPIENT_CNPJ, type TreeOptions } from "./__fixtures__/nfe-tree";
import { readNfe } from "./nfe";
import { checkNfeRecipient } from "./nfe-recipient";

const TENANT = RECIPIENT_CNPJ;
const OTHER_UNIT_CNPJ = "06990590000123";

function nfe(options: TreeOptions = {}) {
  const result = readNfe(nfeTree(options));
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

const UNITS = [
  { id: "u1", cnpj: null },
  { id: "u2", cnpj: OTHER_UNIT_CNPJ },
];

function check(options: TreeOptions, over: Partial<Parameters<typeof checkNfeRecipient>[0]> = {}) {
  return checkNfeRecipient({
    nfe: nfe(options),
    tenantCnpj: TENANT,
    units: UNITS,
    senderUnitId: "u1",
    senderUnitIds: ["u1", "u2"],
    ...over,
  });
}
const failure = (result: ReturnType<typeof check>) => (result.ok ? "ok" : result.error.code);

describe("checkNfeRecipient", () => {
  it("tpNF diferente de 1 ou finNFe diferente de 1 é unsupported_purpose", () => {
    expect(failure(check({ tpNF: "0" }))).toBe("unsupported_purpose");
    expect(failure(check({ finNFe: "4" }))).toBe("unsupported_purpose");
    expect(failure(check({ finNFe: "2" }))).toBe("unsupported_purpose");
  });

  it("emitente com o CNPJ da empresa ou de unidade é outgoing", () => {
    expect(failure(check({ issuerCnpj: TENANT }))).toBe("outgoing");
    expect(failure(check({ issuerCnpj: "06.990.590/0001-23" }))).toBe("outgoing");
  });

  it("destinatário ausente ou CPF vai para a unidade atual, sem checar CNPJ", () => {
    expect(check({ model: "65", dest: null })).toEqual({
      ok: true,
      value: { unitId: "u1", missingCnpj: false },
    });
    expect(check({ model: "65", dest: { CPF: "12345678909" } })).toEqual({
      ok: true,
      value: { unitId: "u1", missingCnpj: false },
    });
  });

  it("NFC-e sem destinatário é aceita mesmo com CNPJ cadastrado", () => {
    expect(check({ model: "65", dest: null }).ok).toBe(true);
  });

  it("protocolo com cStat fora de 100 e 150 é not_authorized; 150 e ausente passam", () => {
    expect(failure(check({ cStat: "110" }))).toBe("not_authorized");
    expect(failure(check({ cStat: "101" }))).toBe("not_authorized");
    expect(check({ cStat: "150" }).ok).toBe(true);
    expect(check({ cStat: null }).ok).toBe(true);
  });

  it("destinatário com o CNPJ de unidade vai para essa unidade", () => {
    expect(check({ dest: { CNPJ: OTHER_UNIT_CNPJ } })).toEqual({
      ok: true,
      value: { unitId: "u2", missingCnpj: false },
    });
  });

  it("lançador que não acessa a unidade do CNPJ recebe unit_not_accessible", () => {
    const result = check({ dest: { CNPJ: OTHER_UNIT_CNPJ } }, { senderUnitIds: ["u1"] });
    expect(failure(result)).toBe("unit_not_accessible");
  });

  it("destinatário com o CNPJ da empresa vai para a unidade atual", () => {
    expect(check({ dest: { CNPJ: TENANT } }, { senderUnitId: "u2" })).toEqual({
      ok: true,
      value: { unitId: "u2", missingCnpj: false },
    });
  });

  it("nenhum CNPJ cadastrado usa a unidade atual e avisa", () => {
    const result = check(
      { dest: { CNPJ: "99999999000191" } },
      { tenantCnpj: null, units: [{ id: "u1", cnpj: null }] },
    );
    expect(result).toEqual({ ok: true, value: { unitId: "u1", missingCnpj: true } });
  });

  it("há CNPJ cadastrado e o destinatário não bate é recipient_mismatch", () => {
    expect(failure(check({ dest: { CNPJ: "99999999000191" } }))).toBe("recipient_mismatch");
    expect(failure(check({ dest: { CNPJ: "99999999000191" } }, { tenantCnpj: null }))).toBe(
      "recipient_mismatch",
    );
  });

  it("compara só os dígitos do CNPJ cadastrado", () => {
    expect(check({ dest: { CNPJ: TENANT } }, { tenantCnpj: "45.997.418/0001-53" }).ok).toBe(true);
  });

  it("unidade atual fora do acesso de quem enviou é unit_not_accessible em todos os caminhos", () => {
    const only = { senderUnitIds: ["u2"] };
    expect(failure(check({ model: "65", dest: null }, only))).toBe("unit_not_accessible");
    expect(failure(check({ dest: { CPF: "12345678909" } }, only))).toBe("unit_not_accessible");
    expect(failure(check({ dest: { CNPJ: TENANT } }, only))).toBe("unit_not_accessible");
    expect(
      failure(
        check(
          { dest: { CNPJ: "99999999000191" } },
          { ...only, tenantCnpj: null, units: [{ id: "u1", cnpj: null }] },
        ),
      ),
    ).toBe("unit_not_accessible");
  });

  it("modelo 55 sem destinatário também é aceito (decisão intencional)", () => {
    expect(check({ model: "55", dest: null }).ok).toBe(true);
  });

  it("duas unidades com o mesmo CNPJ: a primeira que o remetente acessa", () => {
    const units = [
      { id: "u1", cnpj: OTHER_UNIT_CNPJ },
      { id: "u2", cnpj: OTHER_UNIT_CNPJ },
    ];
    expect(
      check(
        { dest: { CNPJ: OTHER_UNIT_CNPJ } },
        { units, senderUnitIds: ["u2"], senderUnitId: "u2" },
      ),
    ).toEqual({
      ok: true,
      value: { unitId: "u2", missingCnpj: false },
    });
    expect(
      failure(
        check(
          { dest: { CNPJ: OTHER_UNIT_CNPJ } },
          { units, senderUnitIds: ["u3"], senderUnitId: "u3" },
        ),
      ),
    ).toBe("unit_not_accessible");
  });

  describe("precedência", () => {
    it("finalidade antes de saída, saída antes de não autorizada, ambas antes do destinatário", () => {
      expect(failure(check({ tpNF: "0", issuerCnpj: TENANT, cStat: "110" }))).toBe(
        "unsupported_purpose",
      );
      expect(failure(check({ issuerCnpj: TENANT, cStat: "110" }))).toBe("outgoing");
      expect(failure(check({ cStat: "110", dest: { CNPJ: "99999999000191" } }))).toBe(
        "not_authorized",
      );
      expect(failure(check({ tpNF: "0", dest: { CNPJ: "99999999000191" } }))).toBe(
        "unsupported_purpose",
      );
    });

    it("emitente da própria empresa nunca chega a virar destinatário aceito", () => {
      expect(failure(check({ issuerCnpj: ISSUER_CNPJ }, { tenantCnpj: ISSUER_CNPJ }))).toBe(
        "outgoing",
      );
    });
  });
});
