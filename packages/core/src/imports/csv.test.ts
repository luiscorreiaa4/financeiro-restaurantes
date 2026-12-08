import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv";

describe("parseCsv", () => {
  it("separa por ponto e vírgula e mantém a vírgula decimal", () => {
    expect(parseCsv("data;descrição;valor\r\n01/11/2026;Carne;1.234,50\r\n")).toEqual([
      ["data", "descrição", "valor"],
      ["01/11/2026", "Carne", "1.234,50"],
    ]);
  });

  it("separa por vírgula quando o cabeçalho usa vírgula", () => {
    expect(parseCsv('date,amount\n2026-11-01,"1,50"')).toEqual([
      ["date", "amount"],
      ["2026-11-01", "1,50"],
    ]);
  });

  it("separa por tabulação", () => {
    expect(parseCsv("data\tvalor\n01/11/2026\t10,00")).toEqual([
      ["data", "valor"],
      ["01/11/2026", "10,00"],
    ]);
  });

  it("aceita quebra de linha, separador e aspas dentro de aspas", () => {
    expect(parseCsv('a;b\n"linha 1\r\nlinha 2";"diz ""oi""; tchau"')).toEqual([
      ["a", "b"],
      ["linha 1\r\nlinha 2", 'diz "oi"; tchau'],
    ]);
  });

  it("detecta o separador na primeira linha não vazia", () => {
    expect(parseCsv("\n\ndata;valor\n1;2")).toEqual([[""], [""], ["data", "valor"], ["1", "2"]]);
  });

  it("não cria linha extra pela quebra final e devolve vazio para arquivo vazio", () => {
    expect(parseCsv("a;b\n")).toEqual([["a", "b"]]);
    expect(parseCsv("")).toEqual([]);
  });
});

describe("parseCsv: tetos de linhas e colunas", () => {
  it("recusa depressa o arquivo só de quebras de linha", () => {
    const text = "\n".repeat(10_000_000);
    const startedAt = Date.now();
    expect(parseCsv(text)).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it("aceita 100.000 linhas e recusa a seguinte, vazias incluídas", () => {
    expect(parseCsv("a\n".repeat(100_000))).toHaveLength(100_000);
    expect(parseCsv(`${"a\n".repeat(100_000)}b`)).toBeNull();
    expect(parseCsv("\n".repeat(100_001))).toBeNull();
  });

  it("aceita 256 colunas e recusa a 257ª", () => {
    expect(parseCsv(`a${";a".repeat(255)}`)?.[0]).toHaveLength(256);
    expect(parseCsv(`a${";a".repeat(256)}`)).toBeNull();
    expect(parseCsv(`x\n${";".repeat(256)}\n`)).toBeNull();
  });
});
