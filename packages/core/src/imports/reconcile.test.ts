import { describe, expect, it } from "vitest";
import {
  RECONCILE_MAX_CANDIDATES,
  RECONCILE_NEAR_MAX_CENTS,
  RECONCILE_WINDOW_DAYS,
  type ReconcileCandidate,
  type ReconcileLine,
  reconcile,
} from "./reconcile";

function line(position: number, overrides: Partial<ReconcileLine> = {}): ReconcileLine {
  return {
    position,
    occurredOn: "2026-11-10",
    amountCents: 10_000,
    direction: "revenue",
    ...overrides,
  };
}

function candidate(
  entryId: string,
  overrides: Partial<ReconcileCandidate> = {},
): ReconcileCandidate {
  return {
    entryId,
    settledOn: "2026-11-10",
    comparableCents: 10_000,
    direction: "revenue",
    ...overrides,
  };
}

describe("reconcile", () => {
  it("usa 3 dias de janela e 500 centavos de diferença máxima", () => {
    expect(RECONCILE_WINDOW_DAYS).toBe(3);
    expect(RECONCILE_NEAR_MAX_CENTS).toBe(500);
  });

  it("marca como próximo o crédito 1 centavo diferente do líquido da venda", () => {
    const result = reconcile(
      [line(1, { amountCents: 9_699 })],
      [candidate("a", { comparableCents: 9_700 })],
    );
    expect(result).toEqual([{ position: 1, kind: "near", entryId: "a", differenceCents: 1 }]);
  });

  it("deixa ambígua a linha com dois lançamentos iguais", () => {
    const result = reconcile([line(1)], [candidate("b"), candidate("a")]);
    expect(result).toEqual([{ position: 1, kind: "ambiguous", candidateIds: ["a", "b"] }]);
  });

  it("casa o lançamento disputado só com a linha de data mais próxima", () => {
    const result = reconcile(
      [line(1, { occurredOn: "2026-11-12" }), line(2, { occurredOn: "2026-11-11" })],
      [candidate("a")],
    );
    expect(result).toEqual([
      { position: 1, kind: "none" },
      { position: 2, kind: "exact", entryId: "a" },
    ]);
  });

  it("desempata o lançamento disputado pela menor posição", () => {
    const result = reconcile([line(2), line(1)], [candidate("a")]);
    expect(result).toEqual([
      { position: 2, kind: "none" },
      { position: 1, kind: "exact", entryId: "a" },
    ]);
  });

  it("não escolhe sozinho entre dois próximos com diferenças diferentes", () => {
    const result = reconcile(
      [line(1)],
      [candidate("a", { comparableCents: 10_100 }), candidate("b", { comparableCents: 9_700 })],
    );
    expect(result).toEqual([{ position: 1, kind: "ambiguous", candidateIds: ["a", "b"] }]);
  });

  it("prefere o exato quando há também um próximo", () => {
    const result = reconcile(
      [line(1)],
      [candidate("a", { comparableCents: 10_100 }), candidate("b")],
    );
    expect(result).toEqual([{ position: 1, kind: "exact", entryId: "b" }]);
  });

  it("mantém ambígua a linha com dois exatos mesmo que outra linha tome um deles", () => {
    const result = reconcile(
      [line(1), line(2, { occurredOn: "2026-11-13" })],
      [candidate("a"), candidate("b", { settledOn: "2026-11-08" })],
    );
    // A linha 2 (13/11) só alcança "a" (10/11); sobra "b" para a pessoa decidir na linha 1.
    expect(result).toEqual([
      { position: 1, kind: "ambiguous", candidateIds: ["b"] },
      { position: 2, kind: "exact", entryId: "a" },
    ]);
  });

  it("leva para a fase próxima a ambígua que ficou sem nenhum exato", () => {
    const result = reconcile(
      [line(1), line(2, { occurredOn: "2026-11-07" }), line(3, { occurredOn: "2026-11-13" })],
      [
        candidate("a", { settledOn: "2026-11-07" }),
        candidate("b"),
        candidate("c", { settledOn: "2026-11-09", comparableCents: 10_100 }),
      ],
    );
    expect(result).toEqual([
      { position: 1, kind: "near", entryId: "c", differenceCents: 100 },
      { position: 2, kind: "exact", entryId: "a" },
      { position: 3, kind: "exact", entryId: "b" },
    ]);
  });

  it("leva para a fase próxima a linha que perdeu a disputa do exato", () => {
    const result = reconcile(
      [line(1), line(2)],
      [candidate("a"), candidate("c", { comparableCents: 10_100 })],
    );
    expect(result).toEqual([
      { position: 1, kind: "exact", entryId: "a" },
      { position: 2, kind: "near", entryId: "c", differenceCents: 100 },
    ]);
  });

  it("mantém ambígua a linha com dois próximos mesmo que outra linha tome um deles", () => {
    const result = reconcile(
      [line(1), line(2, { occurredOn: "2026-11-13" })],
      [
        candidate("a", { comparableCents: 10_100 }),
        candidate("b", { settledOn: "2026-11-08", comparableCents: 10_100 }),
      ],
    );
    expect(result).toEqual([
      { position: 1, kind: "ambiguous", candidateIds: ["b"] },
      { position: 2, kind: "near", entryId: "a", differenceCents: 100 },
    ]);
  });

  it("não usa como próximo o lançamento já casado como exato", () => {
    const result = reconcile([line(1, { amountCents: 10_100 }), line(2)], [candidate("a")]);
    expect(result).toEqual([
      { position: 1, kind: "none" },
      { position: 2, kind: "exact", entryId: "a" },
    ]);
  });

  it("não casa como próximo o lançamento reservado por uma linha ambígua", () => {
    const result = reconcile(
      [line(1, { amountCents: 10_100 }), line(2)],
      [candidate("a"), candidate("b")],
    );
    expect(result).toEqual([
      { position: 1, kind: "none" },
      { position: 2, kind: "ambiguous", candidateIds: ["a", "b"] },
    ]);
  });

  it("deixa ambíguas todas as linhas que disputam os mesmos dois lançamentos", () => {
    const result = reconcile([line(1), line(2)], [candidate("a"), candidate("b")]);
    expect(result).toEqual([
      { position: 1, kind: "ambiguous", candidateIds: ["a", "b"] },
      { position: 2, kind: "ambiguous", candidateIds: ["a", "b"] },
    ]);
  });

  it("casa o próximo de menor diferença quando duas linhas disputam o mesmo lançamento", () => {
    const result = reconcile(
      [line(1, { amountCents: 10_200 }), line(2, { amountCents: 10_050 })],
      [candidate("a")],
    );
    expect(result).toEqual([
      { position: 1, kind: "none" },
      { position: 2, kind: "near", entryId: "a", differenceCents: 50 },
    ]);
  });

  it.each([
    ["no mesmo dia", "2026-11-10"],
    ["3 dias antes", "2026-11-07"],
  ])("casa o lançamento liquidado %s", (_label, settledOn) => {
    const result = reconcile([line(1)], [candidate("a", { settledOn })]);
    expect(result).toEqual([{ position: 1, kind: "exact", entryId: "a" }]);
  });

  it.each([
    ["4 dias antes", "2026-11-06"],
    ["1 dia depois", "2026-11-11"],
  ])("ignora o lançamento liquidado %s", (_label, settledOn) => {
    const result = reconcile([line(1)], [candidate("a", { settledOn })]);
    expect(result).toEqual([{ position: 1, kind: "none" }]);
  });

  it("não casa receita com despesa", () => {
    const result = reconcile([line(1)], [candidate("a", { direction: "expense" })]);
    expect(result).toEqual([{ position: 1, kind: "none" }]);
  });

  it("aceita diferença de 500 centavos como próximo", () => {
    const result = reconcile([line(1)], [candidate("a", { comparableCents: 10_500 })]);
    expect(result).toEqual([{ position: 1, kind: "near", entryId: "a", differenceCents: 500 }]);
  });

  it("recusa diferença de 501 centavos", () => {
    const result = reconcile([line(1)], [candidate("a", { comparableCents: 10_501 })]);
    expect(result).toEqual([{ position: 1, kind: "none" }]);
  });

  it("desempata o próximo pela menor distância em dias antes da posição", () => {
    const result = reconcile(
      [
        line(1, { occurredOn: "2026-11-12", amountCents: 10_100 }),
        line(2, { occurredOn: "2026-11-11", amountCents: 10_100 }),
      ],
      [candidate("a")],
    );
    expect(result).toEqual([
      { position: 1, kind: "none" },
      { position: 2, kind: "near", entryId: "a", differenceCents: 100 },
    ]);
  });

  it.each([
    ["na linha", "data inválida", "2026-11-10"],
    ["no lançamento", "2026-11-10", ""],
    ["nos dois", "", ""],
    ["que não existe no calendário", "2026-11-10", "2026-10-41"],
  ])("não casa com data inválida %s", (_label, occurredOn, settledOn) => {
    const result = reconcile([line(1, { occurredOn })], [candidate("a", { settledOn })]);
    expect(result).toEqual([{ position: 1, kind: "none" }]);
  });

  it("conta uma vez o lançamento repetido entre os candidatos", () => {
    const result = reconcile([line(1)], [candidate("a"), candidate("a")]);
    expect(result).toEqual([{ position: 1, kind: "exact", entryId: "a" }]);
  });

  const ids = (count: number) =>
    Array.from({ length: count }, (_, index) => `e${String(index).padStart(4, "0")}`);

  it("lista no máximo 20 candidatos por linha", () => {
    expect(RECONCILE_MAX_CANDIDATES).toBe(20);
    const result = reconcile(
      [line(1)],
      ids(25)
        .reverse()
        .map((id) => candidate(id)),
    );
    expect(result).toEqual([{ position: 1, kind: "ambiguous", candidateIds: ids(20) }]);
  });

  it("fica com os 20 melhores por diferença, dias e id", () => {
    const result = reconcile(
      [line(1)],
      [
        ...ids(25).map((id) => candidate(id, { settledOn: "2026-11-09", comparableCents: 10_200 })),
        candidate("x-mesmo-dia", { comparableCents: 9_800 }),
        candidate("z-menor-diferenca", { settledOn: "2026-11-07", comparableCents: 9_900 }),
      ],
    );
    expect(result).toEqual([
      {
        position: 1,
        kind: "ambiguous",
        candidateIds: [...ids(18), "x-mesmo-dia", "z-menor-diferenca"],
      },
    ]);
  });

  it("reserva também os exatos que passam do limite de uma ambígua", () => {
    const result = reconcile(
      [line(1), line(2, { amountCents: 10_100 })],
      ids(21).map((id) => candidate(id)),
    );
    expect(result).toEqual([
      { position: 1, kind: "ambiguous", candidateIds: ids(20) },
      { position: 2, kind: "none" },
    ]);
  });

  it.each([
    ["exatos", 10_000],
    ["próximos", 10_100],
  ])(
    "termina rápido com 5.000 linhas e 5.000 lançamentos %s",
    (_label, amountCents) => {
      const lines = Array.from({ length: 5_000 }, (_, index) => line(index + 1, { amountCents }));
      const candidates = ids(5_000).map((id) => candidate(id));
      const startedAt = Date.now();
      const result = reconcile(lines, candidates);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(result).toHaveLength(5_000);
      expect(
        result.every((item) => item.kind === "ambiguous" && item.candidateIds.length === 20),
      ).toBe(true);
    },
    120_000,
  );

  it("dá o mesmo resultado com linhas e lançamentos em qualquer ordem", () => {
    const lines = [
      line(1),
      line(2, { occurredOn: "2026-11-13" }),
      line(3, { amountCents: 20_000 }),
      line(4, { amountCents: 30_100 }),
    ];
    const candidates = [
      candidate("a"),
      candidate("b", { settledOn: "2026-11-08" }),
      candidate("c", { comparableCents: 20_000 }),
      candidate("d", { comparableCents: 20_000 }),
      candidate("e", { comparableCents: 30_000 }),
      candidate("f", { comparableCents: 30_300 }),
    ];
    const expected = reconcile(lines, candidates);
    expect(reconcile(lines, [...candidates].reverse())).toEqual(expected);
    expect(reconcile(lines, [...candidates.slice(3), ...candidates.slice(0, 3)])).toEqual(expected);
    for (const shuffled of [[...lines].reverse(), [...lines.slice(2), ...lines.slice(0, 2)]]) {
      const result = reconcile(shuffled, [...candidates].reverse());
      expect(result.map((item) => item.position)).toEqual(shuffled.map((item) => item.position));
      expect([...result].sort((x, y) => x.position - y.position)).toEqual(expected);
    }
  });
});
