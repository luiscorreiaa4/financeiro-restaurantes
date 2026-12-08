import { describe, expect, it } from "vitest";
import { lateDuplicates, markDuplicates, matchDuplicates } from "./duplicates";

const line = { occurredOn: "2026-11-01", amountCents: 1000, description: "Gás" };

describe("duplicidade na importação (RF35.Obs2)", () => {
  it("um lançamento existente absorve só uma linha do arquivo", () => {
    const rows = [
      { position: 2, ...line },
      { position: 1, ...line },
    ];
    expect([...markDuplicates(rows, [line])]).toEqual([1]);
    expect(markDuplicates(rows, [line, line]).size).toBe(2);
  });

  it("compara a descrição sem caixa nem acento", () => {
    const rows = [{ position: 1, ...line, description: "  GAS " }];
    expect(markDuplicates(rows, [line]).has(1)).toBe(true);
  });

  it("data, valor ou descrição diferente não é duplicata", () => {
    const rows = [
      { position: 1, ...line, occurredOn: "2026-11-02" },
      { position: 2, ...line, amountCents: 1001 },
      { position: 3, ...line, description: "Luz" },
    ];
    expect(markDuplicates(rows, [line]).size).toBe(0);
  });
});

describe("duplicidade conferida na gravação", () => {
  const ok = (position: number) => ({ position, ...line, status: "ok" as const });
  const duplicate = (position: number) => ({ position, ...line, status: "duplicate" as const });

  it("aponta a linha que passou a coincidir com um lançamento novo", () => {
    expect([...lateDuplicates([ok(1), ok(2)], [line])]).toEqual([1]);
    expect(lateDuplicates([ok(1)], []).size).toBe(0);
  });

  it("a linha que já era duplicata absorve o existente dela, em qualquer posição", () => {
    expect(lateDuplicates([ok(1), duplicate(2)], [line]).size).toBe(0);
    expect([...lateDuplicates([ok(1), duplicate(2)], [line, line])]).toEqual([1]);
  });
});

describe("qual lançamento cada linha consumiu", () => {
  const row = (position: number, status: "ok" | "duplicate" = "ok") => ({
    position,
    ...line,
    status,
  });
  const entry = (entryId: string) => ({ entryId, ...line });
  const consumed = (rows: ReturnType<typeof row>[], existing: ReturnType<typeof entry>[]) =>
    [...matchDuplicates(rows, existing)].map(([position, found]) => [position, found.entryId]);

  it("cada existente vai para uma linha só", () => {
    expect(consumed([row(1), row(2)], [entry("a")])).toEqual([[1, "a"]]);
  });

  it("a linha que já era duplicata fica com o primeiro existente e não entra no resultado", () => {
    expect(consumed([row(1), row(2, "duplicate")], [entry("a"), entry("b")])).toEqual([[1, "b"]]);
    expect(consumed([row(1), row(2, "duplicate")], [entry("a")])).toEqual([]);
  });
});
