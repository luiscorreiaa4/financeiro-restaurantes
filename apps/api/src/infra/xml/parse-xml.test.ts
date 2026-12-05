import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readNfe } from "@app/core";
import { describe, expect, it } from "vitest";
import { parseXml } from "./parse-xml";

const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(fileURLToPath(new URL(`../../../test/fixtures/nfe/${name}`, import.meta.url))),
  );
const bytes = (text: string) => new TextEncoder().encode(text);

describe("parseXml (RF31, segurança)", () => {
  it("XML com DOCTYPE e entidade é recusado antes da biblioteca (XXE)", () => {
    expect(parseXml(fixture("evil-doctype.xml"))).toEqual({
      ok: false,
      error: { code: "xml_doctype" },
    });
    expect(parseXml(bytes('<?xml version="1.0"?><!doctype a><a/>'))).toEqual({
      ok: false,
      error: { code: "xml_doctype" },
    });
  });

  it("XML quebrado ou bytes inválidos viram xml_invalid", () => {
    expect(parseXml(bytes("<a><b></a>"))).toEqual({ ok: false, error: { code: "xml_invalid" } });
    expect(parseXml(bytes("isto não é xml"))).toEqual({
      ok: false,
      error: { code: "xml_invalid" },
    });
    expect(parseXml(Uint8Array.from([0xff, 0xfe, 0x00, 0x3c]))).toEqual({
      ok: false,
      error: { code: "xml_invalid" },
    });
  });

  it("valores continuam texto: '0010.50' não vira número", () => {
    const result = parseXml(bytes("<a><vProd>0010.50</vProd><q>3</q></a>"));
    expect(result).toEqual({ ok: true, value: { a: { vProd: "0010.50", q: "3" } } });
  });

  it("remove o BOM, o namespace e decodifica as entidades predefinidas", () => {
    const withBom = Uint8Array.from([
      0xef,
      0xbb,
      0xbf,
      ...bytes('<n:a xmlns:n="u"><n:b>A &amp; B</n:b></n:a>'),
    ]);
    expect(parseXml(withBom)).toEqual({ ok: true, value: { a: { b: "A & B" } } });
  });

  it("det, dup e detPag são sempre listas, mesmo com um só elemento", () => {
    const result = parseXml(
      bytes("<a><det><x>1</x></det><dup><y>2</y></dup><detPag><z>3</z></detPag></a>"),
    );
    expect(result).toEqual({
      ok: true,
      value: { a: { det: [{ x: "1" }], dup: [{ y: "2" }], detPag: [{ z: "3" }] } },
    });
  });
});

describe("parseXml + readNfe nas fixtures (RF31.CA01)", () => {
  function read(name: string) {
    const tree = parseXml(fixture(name));
    expect(tree.ok).toBe(true);
    return readNfe(tree.ok ? tree.value : null);
  }

  it("nota simples", () => {
    const nfe = read("nfe-simples.xml");
    expect(nfe.ok && nfe.value.totalCents).toBe(10000);
    expect(nfe.ok && nfe.value.issuer).toEqual({
      cnpj: "12345678000190",
      name: "FORNECEDOR EXEMPLO & FILHOS LTDA",
    });
    expect(nfe.ok && nfe.value.items).toHaveLength(1);
  });

  it("nota com frete, desconto e duplicatas: valores exatos e total igual ao vNF", () => {
    const nfe = read("nfe-frete-desconto.xml");
    expect(nfe.ok && nfe.value.items.map((item) => item.valueCents)).toEqual([9000, 5500, 20050]);
    expect(nfe.ok && nfe.value.totalCents).toBe(34550);
    expect(nfe.ok && nfe.value.installments.map((item) => item.amountCents)).toEqual([
      17275, 17275,
    ]);
    expect(nfe.ok && nfe.value.issuedOn).toBe("2026-01-15");
    expect(nfe.ok && nfe.value.paymentTypes).toEqual(["17"]);
  });

  it("nota de saída é lida normalmente (a recusa é do checkNfeRecipient)", () => {
    const nfe = read("nfe-saida.xml");
    expect(nfe.ok && nfe.value.issuer.cnpj).toBe("98765432000110");
  });
});
