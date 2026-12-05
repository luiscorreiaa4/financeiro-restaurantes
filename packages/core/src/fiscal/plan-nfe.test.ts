import { describe, expect, it } from "vitest";
import { type CatalogPaymentMethod, type CatalogSnapshot, findSupplier } from "../entry/catalog";
import { det, nfeTree, type TreeOptions } from "./__fixtures__/nfe-tree";
import { readNfe } from "./nfe";
import { planNfeEntries } from "./plan-nfe";

const pix = (over: Partial<CatalogPaymentMethod> = {}): CatalogPaymentMethod => ({
  id: "pm-pix",
  name: "Pix",
  type: "pix",
  aliases: [],
  status: "active",
  isDefaultCard: false,
  feePercentBp: 0,
  feeFixedCents: 0,
  ...over,
});

const catalog = (over: Partial<CatalogSnapshot> = {}): CatalogSnapshot => ({
  categories: [
    { id: "c1", name: "Carnes e peixes", kind: "expense" },
    { id: "c2", name: "Bebidas", kind: "expense" },
    { id: "c3", name: "Outras despesas", kind: "expense" },
  ],
  suppliers: [],
  paymentMethods: [],
  salesChannels: [],
  units: [],
  tenantCnpj: null,
  ...over,
});

function plan(
  options: TreeOptions,
  categoryNames: (string | null)[],
  snapshot: CatalogSnapshot = catalog(),
) {
  const result = readNfe(nfeTree(options));
  if (!result.ok) throw new Error(result.error.code);
  return planNfeEntries({ nfe: result.value, categoryNames, catalog: snapshot });
}

describe("planNfeEntries", () => {
  it("itens em 2 categorias viram 2 lançamentos que somam o vNF", () => {
    const entries = plan({}, ["Carnes e peixes", "Carnes e peixes", "Bebidas"]);
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.amountCents)).toEqual([15500, 2000]);
    expect(entries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(17500);
    expect(entries[0]?.extracted).toMatchObject({
      type: "expense",
      category_hint: "Carnes e peixes",
      supplier_hint: "Frigorífico Boi Bom",
      paid_on: null,
    });
    expect(entries[0]?.occurredOn).toBe("2026-12-01");
    expect(entries[0]?.flags).toEqual([]);
  });

  it("categoria nula vira Outras despesas com category_to_review", () => {
    const entries = plan({}, [null, null, null]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.extracted.category_hint).toBe("Outras despesas");
    expect(entries[0]?.flags).toContain("category_to_review");
    expect(entries[0]?.amountCents).toBe(17500);
  });

  it("diferença de 1 centavo: total gravado é o vNF e o maior grupo leva amount_to_review", () => {
    const entries = plan({ vNF: "175.01" }, ["Carnes e peixes", "Carnes e peixes", "Bebidas"]);
    expect(entries.map((entry) => entry.amountCents)).toEqual([15501, 2000]);
    expect(entries[0]?.flags).toContain("amount_to_review");
    expect(entries[0]?.extracted.total_cents).toBe(15501);
    expect(entries[1]?.flags).not.toContain("amount_to_review");
  });

  it("soma dos itens maior que o vNF desconta do maior grupo", () => {
    const entries = plan({ vNF: "174.99" }, ["Carnes e peixes", "Carnes e peixes", "Bebidas"]);
    expect(entries.map((entry) => entry.amountCents)).toEqual([15499, 2000]);
    expect(entries[0]?.flags).toContain("amount_to_review");
  });

  it("soma igual ao vNF não marca amount_to_review", () => {
    const entries = plan({}, ["Carnes e peixes", "Bebidas", "Bebidas"]);
    expect(entries.some((entry) => entry.flags.includes("amount_to_review"))).toBe(false);
  });

  it("dois detPag: sem forma de pagamento", () => {
    const entries = plan(
      { tPags: ["17", "01"] },
      [null, null, null],
      catalog({ paymentMethods: [pix()] }),
    );
    expect(entries[0]?.extracted.payment_method_hint).toBeNull();
  });

  it("tPag 17 com uma forma Pix ativa usa o Pix", () => {
    const entries = plan(
      { tPags: ["17"] },
      [null, null, null],
      catalog({ paymentMethods: [pix()] }),
    );
    expect(entries[0]?.extracted.payment_method_hint).toBe("Pix");
  });

  it("duas formas Pix ativas, inativa ou tipo sem mapa: sem forma", () => {
    const two = catalog({ paymentMethods: [pix(), pix({ id: "pm2", name: "Pix 2" })] });
    expect(
      plan({ tPags: ["17"] }, [null, null, null], two)[0]?.extracted.payment_method_hint,
    ).toBeNull();
    const inactive = catalog({ paymentMethods: [pix({ status: "inactive" })] });
    expect(
      plan({ tPags: ["17"] }, [null, null, null], inactive)[0]?.extracted.payment_method_hint,
    ).toBeNull();
    expect(
      plan({ tPags: ["99"] }, [null, null, null], catalog({ paymentMethods: [pix()] }))[0]
        ?.extracted.payment_method_hint,
    ).toBeNull();
  });

  it("usa o nome do fornecedor já cadastrado pelo CNPJ", () => {
    const snapshot = catalog({
      suppliers: [{ id: "s1", name: "Boi Bom", aliases: [], document: "11.222.333/0001-81" }],
    });
    const entries = plan({}, [null, null, null], snapshot);
    expect(entries[0]?.extracted.supplier_hint).toBe("Boi Bom");
  });

  it("item de valor zero não vira lançamento, nem em categoria própria", () => {
    const entries = plan(
      {
        dets: [det({ name: "Brinde", vProd: "0.00" }), det({ name: "Arroz", vProd: "10.00" })],
        vNF: "10.00",
      },
      ["Carnes e peixes", "Bebidas"],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.amountCents).toBe(1000);
    expect(entries[0]?.extracted.category_hint).toBe("Bebidas");
  });

  it("transbordo: soma muito maior que o vNF zera o maior grupo, que é descartado", () => {
    const entries = plan(
      {
        dets: [det({ name: "A", vProd: "100.00" }), det({ name: "B", vProd: "50.00" })],
        vNF: "10.00",
      },
      ["Carnes e peixes", "Bebidas"],
    );
    expect(entries.map((entry) => entry.amountCents)).toEqual([1000]);
    expect(entries[0]?.extracted.category_hint).toBe("Bebidas");
    expect(entries[0]?.flags).toContain("amount_to_review");
  });

  it("homônimo com CNPJ diferente vira fornecedor novo com o CNPJ no nome e não liga ao errado", () => {
    const snapshot = catalog({
      suppliers: [
        { id: "s1", name: "Frigorífico Boi Bom", aliases: [], document: "99999999000191" },
      ],
    });
    const hint = plan({}, [null, null, null], snapshot)[0]?.extracted.supplier_hint ?? "";
    expect(hint).toBe("Frigorífico Boi Bom (11.222.333/0001-81)");
    expect(findSupplier(snapshot, hint)).toBeNull();
  });

  it("homônimo por apelido também não liga ao errado", () => {
    const snapshot = catalog({
      suppliers: [
        { id: "s1", name: "Boi", aliases: ["Frigorífico Boi Bom"], document: "99999999000191" },
      ],
    });
    const hint = plan({}, [null, null, null], snapshot)[0]?.extracted.supplier_hint ?? "";
    expect(findSupplier(snapshot, hint)).toBeNull();
  });
});
