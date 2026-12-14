import { describe, expect, it } from "vitest";
import type { FullMe } from "@/lib/api/me-contract";
import { filterCompanies, startsAtCompanyList } from "./filter-companies";

type Company = FullMe["companies"][number];

function company(name: string, cnpj: string | null, extra: Partial<Company> = {}): Company {
  return {
    tenantId: name,
    name,
    cnpj,
    role: "accountant",
    accountStatus: "active",
    startUnitId: "all",
    ...extra,
  };
}

const companies = [
  company("Pizzaria São João", "12345678000190"),
  company("Bar 22", "98765432000110"),
  company("Café Central", null),
  company("Cantina Alfa", "12ABC34501DE35"),
];
const names = (term: string) => filterCompanies(companies, term).map((c) => c.name);

describe("filterCompanies", () => {
  it("acha por nome sem acento e sem caixa", () => {
    expect(names("sao joao")).toEqual(["Pizzaria São João"]);
    expect(names("CAFE")).toEqual(["Café Central"]);
  });

  it("acha por CNPJ com ou sem pontuação, inteiro ou em parte", () => {
    expect(names("12.345.678/0001-90")).toEqual(["Pizzaria São João"]);
    expect(names("98765432")).toEqual(["Bar 22"]);
  });

  it("acha CNPJ com letras, em qualquer caixa", () => {
    expect(names("12.abc.345/01de-35")).toEqual(["Cantina Alfa"]);
  });

  it("nome com número continua achando pelo nome", () => {
    expect(names("bar 22")).toEqual(["Bar 22"]);
  });

  it("termo vazio devolve todas na ordem recebida", () => {
    expect(filterCompanies(companies, "  ")).toEqual(companies);
  });

  it("termo que não casa devolve nenhuma", () => {
    expect(names("zzz")).toEqual([]);
  });
});

describe("startsAtCompanyList (RF36.R4)", () => {
  const two = [company("A", null), company("B", null)];

  it("contador de duas empresas começa na lista", () => {
    expect(startsAtCompanyList(two)).toBe(true);
  });

  it("contador de uma empresa só não", () => {
    expect(startsAtCompanyList([company("A", null)])).toBe(false);
  });

  it("dono de duas empresas não", () => {
    expect(startsAtCompanyList(two.map((c) => ({ ...c, role: "owner" as const })))).toBe(false);
  });
});
