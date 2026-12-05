import { describe, expect, it } from "vitest";
import type { CatalogSnapshot, CatalogSupplier } from "./catalog";
import { resolveSupplierByDocument } from "./supplier-document";

const ISSUER = { cnpj: "11222333000181", name: "Frigorífico Boi Bom" };

const supplier = (over: Partial<CatalogSupplier>): CatalogSupplier => ({
  id: "s1",
  name: "Boi Bom",
  aliases: [],
  document: null,
  ...over,
});

const catalog = (suppliers: CatalogSupplier[]): CatalogSnapshot => ({
  categories: [],
  suppliers,
  paymentMethods: [],
  salesChannels: [],
  units: [],
  tenantCnpj: null,
});

describe("resolveSupplierByDocument", () => {
  it("acha pelo CNPJ, mesmo com máscara e nome diferente", () => {
    const result = resolveSupplierByDocument(
      catalog([supplier({ name: "Outro nome", document: "11.222.333/0001-81" })]),
      ISSUER,
    );
    expect(result).toEqual({ kind: "existing", supplierId: "s1", setDocument: false });
  });

  it("sem CNPJ cadastrado, acha pelo nome normalizado e pede para gravar o CNPJ", () => {
    const result = resolveSupplierByDocument(
      catalog([supplier({ name: "FRIGORIFICO  boi bom" })]),
      ISSUER,
    );
    expect(result).toEqual({ kind: "existing", supplierId: "s1", setDocument: true });
  });

  it("acha pelo apelido sem CNPJ", () => {
    const result = resolveSupplierByDocument(
      catalog([supplier({ name: "Boi", aliases: ["Frigorífico Boi Bom"] })]),
      ISSUER,
    );
    expect(result).toEqual({ kind: "existing", supplierId: "s1", setDocument: true });
  });

  it("fornecedor mesclado é ignorado", () => {
    const result = resolveSupplierByDocument(
      catalog([supplier({ document: "11222333000181", mergedIntoId: "s9" })]),
      ISSUER,
    );
    expect(result.kind).toBe("new");
  });

  it("mesmo nome (ou apelido) com outro CNPJ vira novo com o CNPJ formatado no nome", () => {
    const expected = {
      kind: "new",
      name: "Frigorífico Boi Bom (11.222.333/0001-81)",
      document: "11222333000181",
    };
    const same = supplier({ name: "Frigorífico Boi Bom", document: "99999999000191" });
    expect(resolveSupplierByDocument(catalog([same]), ISSUER)).toEqual(expected);
    const alias = supplier({
      name: "Boi",
      aliases: ["frigorifico boi bom"],
      document: "99999999000191",
    });
    expect(resolveSupplierByDocument(catalog([alias]), ISSUER)).toEqual(expected);
  });

  it("CNPJ de fornecedor mesclado segue até o destino", () => {
    const merged = supplier({
      id: "a",
      name: "Antigo",
      document: "11222333000181",
      mergedIntoId: "b",
    });
    const target = supplier({ id: "b", name: "Destino", document: null });
    expect(resolveSupplierByDocument(catalog([merged, target]), ISSUER)).toEqual({
      kind: "existing",
      supplierId: "b",
      setDocument: true,
    });
    const withDoc = supplier({ id: "b", name: "Destino", document: "22333444000155" });
    expect(resolveSupplierByDocument(catalog([merged, withDoc]), ISSUER)).toEqual({
      kind: "existing",
      supplierId: "b",
      setDocument: false,
    });
  });

  it("cadeia de mesclagem em ciclo não trava e cai em novo", () => {
    const a = supplier({ id: "a", name: "A", document: "11222333000181", mergedIntoId: "b" });
    const b = supplier({ id: "b", name: "B", mergedIntoId: "a" });
    const result = resolveSupplierByDocument(catalog([a, b]), {
      cnpj: "11222333000181",
      name: "Z",
    });
    expect(result.kind).toBe("new");
  });

  it("o CNPJ vence o nome quando há dois candidatos", () => {
    const result = resolveSupplierByDocument(
      catalog([
        supplier({ id: "s1", name: "Frigorífico Boi Bom" }),
        supplier({ id: "s2", name: "Outro", document: "11222333000181" }),
      ]),
      ISSUER,
    );
    expect(result).toEqual({ kind: "existing", supplierId: "s2", setDocument: false });
  });

  it("fornecedor novo leva o nome e o CNPJ do emitente", () => {
    expect(resolveSupplierByDocument(catalog([]), ISSUER)).toEqual({
      kind: "new",
      name: "Frigorífico Boi Bom",
      document: "11222333000181",
    });
  });
});
