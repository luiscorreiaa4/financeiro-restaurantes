import { describe, expect, it } from "vitest";
import {
  det,
  ISSUER_CNPJ,
  keyFor,
  nfeTree,
  RECIPIENT_CNPJ,
  VALID_KEY,
} from "./__fixtures__/nfe-tree";
import { readNfe } from "./nfe";

function read(tree: unknown) {
  const result = readNfe(tree);
  if (!result.ok) throw new Error(`esperava ok, veio ${result.error.code}`);
  return result.value;
}
const code = (tree: unknown) => {
  const result = readNfe(tree);
  return result.ok ? "ok" : result.error.code;
};

type NfeProc = { nfeProc: { NFe: { infNFe: { ide: Record<string, unknown> } } } };

describe("readNfe", () => {
  it("lê nota de 3 itens com frete e desconto, com valores exatos", () => {
    const nfe = read(nfeTree());
    expect(nfe.accessKey).toBe(VALID_KEY);
    expect(nfe.model).toBe("55");
    expect(nfe.issuedOn).toBe("2026-12-01");
    expect(nfe.issuer).toEqual({ cnpj: ISSUER_CNPJ, name: "Frigorífico Boi Bom" });
    expect(nfe.recipient).toEqual({ cnpj: RECIPIENT_CNPJ });
    expect(nfe.totalCents).toBe(17500);
    expect(nfe.items.map((item) => item.valueCents)).toEqual([10000, 5500, 2000]);
    expect(nfe.items[1]).toMatchObject({ description: "Alcatra", unit: "KG", quantity: "2.0000" });
    expect(nfe.items[0]?.ncm).toBe("02013000");
    expect(nfe.protocolStatus).toBe("100");
    expect(nfe.operation).toBe("1");
    expect(nfe.purpose).toBe("1");
  });

  it("soma IPI, ICMS-ST e FCP-ST ao valor do item", () => {
    const tree = nfeTree({
      dets: [det({ name: "X", vProd: "10.00", vIPI: "1.25", vICMSST: "0.75" })],
      vNF: "12.00",
    });
    expect(read(tree).items[0]?.valueCents).toBe(1200);
  });

  it("aceita modelo 65, destinatário CPF e sem protocolo", () => {
    const nfe = read(nfeTree({ model: "65", dest: { CPF: "12345678909" }, cStat: null }));
    expect(nfe.model).toBe("65");
    expect(nfe.recipient).toEqual({ cpf: "12345678909" });
    expect(nfe.protocolStatus).toBeNull();
    expect(read(nfeTree({ dest: null })).recipient).toBeNull();
  });

  it("lê duplicatas e tipos de pagamento", () => {
    const nfe = read(
      nfeTree({
        dups: [
          { nDup: "001", dVenc: "2026-12-30", vDup: "87.50" },
          { nDup: "002", dVenc: "2027-01-30", vDup: "87.50" },
        ],
        tPags: ["15"],
      }),
    );
    expect(nfe.installments).toEqual([
      { number: "001", dueOn: "2026-12-30", amountCents: 8750 },
      { number: "002", dueOn: "2027-01-30", amountCents: 8750 },
    ]);
    expect(nfe.paymentTypes).toEqual(["15"]);
  });

  it("usa dEmi quando não há dhEmi", () => {
    const tree = nfeTree() as NfeProc;
    const ide = tree.nfeProc.NFe.infNFe.ide;
    ide.dhEmi = undefined;
    ide.dEmi = "2026-11-30";
    expect(read(tree).issuedOn).toBe("2026-11-30");
  });

  it("aceita árvore sem o envelope nfeProc", () => {
    const tree = nfeTree() as NfeProc;
    expect(read({ NFe: tree.nfeProc.NFe }).protocolStatus).toBeNull();
  });

  it("sem infNFe é not_nfe", () => {
    expect(code({ html: {} })).toBe("not_nfe");
    expect(code(null)).toBe("not_nfe");
    expect(code("texto")).toBe("not_nfe");
    expect(code({ nfeProc: { NFe: {} } })).toBe("not_nfe");
  });

  it("chave com dígito errado ou com letras é invalid_access_key", () => {
    const wrong = `${VALID_KEY.slice(0, 43)}${(Number(VALID_KEY[43]) + 1) % 10}`;
    expect(code(nfeTree({ key: wrong }))).toBe("invalid_access_key");
    expect(code(nfeTree({ key: `A${VALID_KEY.slice(1)}` }))).toBe("invalid_access_key");
  });

  it("valor que não é número é invalid_amount, inclusive vírgula e notação científica", () => {
    expect(code(nfeTree({ dets: [det({ name: "X", vProd: "abc" })] }))).toBe("invalid_amount");
    expect(code(nfeTree({ dets: [det({ name: "X", vProd: "1,50" })] }))).toBe("invalid_amount");
    expect(code(nfeTree({ dets: [det({ name: "X", vProd: "1e5" })] }))).toBe("invalid_amount");
    expect(code(nfeTree({ vNF: "x" }))).toBe("invalid_amount");
    expect(code(nfeTree({ dets: [det({ name: "X", vProd: "5.00", vDesc: "9.00" })] }))).toBe(
      "invalid_amount",
    );
  });

  it("chave que não confere com o modelo ou com o CNPJ do emitente é invalid_access_key", () => {
    expect(code(nfeTree({ model: "65", key: keyFor("55", ISSUER_CNPJ) }))).toBe(
      "invalid_access_key",
    );
    expect(code(nfeTree({ key: keyFor("55", RECIPIENT_CNPJ) }))).toBe("invalid_access_key");
    expect(code(nfeTree({ model: "65" }))).toBe("ok");
  });

  it("vNF zero ou todos os itens zerados é invalid_amount", () => {
    expect(code(nfeTree({ vNF: "0.00" }))).toBe("invalid_amount");
    expect(code(nfeTree({ dets: [det({ name: "X", vProd: "0.00" })], vNF: "10.00" }))).toBe(
      "invalid_amount",
    );
    expect(
      code(
        nfeTree({
          dets: [det({ name: "X", vProd: "0.00" }), det({ name: "Y", vProd: "3.00" })],
          vNF: "3.00",
        }),
      ),
    ).toBe("ok");
  });

  it("mais de 990 itens (máximo do leiaute) é too_many_items; 990 passa", () => {
    const many = (count: number) =>
      Array.from({ length: count }, () => det({ name: "Item", vProd: "1.00" }));
    expect(code(nfeTree({ dets: many(991), vNF: "991.00" }))).toBe("too_many_items");
    expect(code(nfeTree({ dets: many(990), vNF: "990.00" }))).toBe("ok");
  });

  it("trunca descrição de item em 120 caracteres e nome do emitente em 60", () => {
    const nfe = read(
      nfeTree({
        dets: [det({ name: "A".repeat(500), vProd: "10.00" })],
        vNF: "10.00",
        issuerName: "B".repeat(200),
      }),
    );
    expect(nfe.items[0]?.description).toHaveLength(120);
    expect(nfe.issuer.name).toHaveLength(60);
  });

  it("sem itens é no_items", () => {
    expect(code(nfeTree({ dets: [] }))).toBe("no_items");
  });
});
