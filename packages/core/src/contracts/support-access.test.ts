import { describe, expect, it } from "vitest";
import {
  supportAccessStateSchema,
  supportEntriesQuerySchema,
  supportEntriesSchema,
} from "./support-access";

const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const AT = "2026-12-17T12:00:00.000Z";

const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

const item = {
  id: ID,
  occurredOn: "2026-12-10",
  type: "expense",
  description: "Gás",
  categoryName: null,
  unitName: "Centro",
  paymentMethodName: "Pix",
  amountCents: 12_345,
};
const page = {
  items: [item],
  totals: { revenueCents: 0, expenseCents: 12_345 },
  nextCursor: null,
};

describe("leitura de lançamentos pelo suporte: consulta (C14)", () => {
  const query = { month: "2026-12", reason: "Cliente pediu ajuda com o gás" };

  it("mês e motivo são obrigatórios; limite tem padrão e teto", () => {
    expect(supportEntriesQuerySchema.parse(query)).toEqual({ ...query, limit: 50 });
    expect(supportEntriesQuerySchema.parse({ ...query, cursor: "abc", limit: "10" })).toEqual({
      ...query,
      cursor: "abc",
      limit: 10,
    });
    expect(accepts(supportEntriesQuerySchema, { ...query, limit: "101" })).toBe(false);
    expect(accepts(supportEntriesQuerySchema, { reason: query.reason })).toBe(false);
    expect(accepts(supportEntriesQuerySchema, { month: query.month })).toBe(false);
  });

  it("motivo aparado, de 1 a 200 caracteres", () => {
    expect(supportEntriesQuerySchema.parse({ ...query, reason: "  ajuda  " }).reason).toBe("ajuda");
    for (const reason of ["", "   ", "x".repeat(201)]) {
      expect(accepts(supportEntriesQuerySchema, { ...query, reason }), reason).toBe(false);
    }
    expect(accepts(supportEntriesQuerySchema, { ...query, reason: "x".repeat(200) })).toBe(true);
  });

  it("motivo sem caractere de controle (NUL, quebra de linha, tabulação, DEL), depois do trim", () => {
    for (const reason of ["a\u0000b", "\u0000x", "a\nb", "a\tb", "a\u007fb", "a\u001fb"]) {
      expect(accepts(supportEntriesQuerySchema, { ...query, reason }), reason).toBe(false);
    }
    expect(accepts(supportEntriesQuerySchema, { ...query, reason: "dúvida – caixa" })).toBe(true);
  });

  it("mês AAAA-MM existente e parâmetro desconhecido recusado", () => {
    for (const month of ["2026-13", "2026-1", "2026-12-01"]) {
      expect(accepts(supportEntriesQuerySchema, { ...query, month }), month).toBe(false);
    }
    expect(accepts(supportEntriesQuerySchema, { ...query, outro: "1" })).toBe(false);
    expect(accepts(supportEntriesQuerySchema, { ...query, cursor: "" })).toBe(false);
  });
});

describe("leitura de lançamentos pelo suporte: resposta (C14)", () => {
  it("aceita a página com totais do servidor em centavos", () => {
    expect(accepts(supportEntriesSchema, page)).toBe(true);
    expect(accepts(supportEntriesSchema, { ...page, nextCursor: "abc" })).toBe(true);
    expect(accepts(supportEntriesSchema, { ...page, items: [] })).toBe(true);
  });

  it("dinheiro é inteiro em centavos", () => {
    for (const bad of [1.5, -1, "10"]) {
      expect(
        accepts(supportEntriesSchema, { ...page, items: [{ ...item, amountCents: bad }] }),
      ).toBe(false);
      expect(
        accepts(supportEntriesSchema, { ...page, totals: { ...page.totals, expenseCents: bad } }),
      ).toBe(false);
    }
  });

  it("recusa campo extra em todos os níveis e dado fora do recorte", () => {
    const extra = { extra: 1 };
    expect(accepts(supportEntriesSchema, { ...page, ...extra })).toBe(false);
    expect(accepts(supportEntriesSchema, { ...page, items: [{ ...item, ...extra }] })).toBe(false);
    expect(accepts(supportEntriesSchema, { ...page, totals: { ...page.totals, ...extra } })).toBe(
      false,
    );
    for (const field of ["supplierName", "createdBy", "notes", "categoryId", "sensitive"]) {
      expect(
        accepts(supportEntriesSchema, { ...page, items: [{ ...item, [field]: "x" }] }),
        field,
      ).toBe(false);
    }
  });

  it("tipo, data e campos anuláveis", () => {
    expect(accepts(supportEntriesSchema, { ...page, items: [{ ...item, type: "payroll" }] })).toBe(
      false,
    );
    expect(
      accepts(supportEntriesSchema, { ...page, items: [{ ...item, occurredOn: "10/12/2026" }] }),
    ).toBe(false);
    expect(accepts(supportEntriesSchema, { ...page, items: [{ ...item, unitName: null }] })).toBe(
      false,
    );
    expect(
      accepts(supportEntriesSchema, {
        ...page,
        items: [{ ...item, paymentMethodName: undefined }],
      }),
    ).toBe(false);
  });
});

describe("acesso do suporte visto pelo dono (C15)", () => {
  const view = { staffName: "Ana", reason: "Ajuda com o gás", month: "2026-12", viewedAt: AT };

  it("sem autorização e com autorização vigente", () => {
    expect(accepts(supportAccessStateSchema, { grant: null, views: [] })).toBe(true);
    expect(accepts(supportAccessStateSchema, { grant: { expiresAt: AT }, views: [view] })).toBe(
      true,
    );
  });

  it("recusa campo extra e dado mal formado", () => {
    expect(accepts(supportAccessStateSchema, { grant: null, views: [], extra: 1 })).toBe(false);
    expect(accepts(supportAccessStateSchema, { grant: { expiresAt: AT, x: 1 }, views: [] })).toBe(
      false,
    );
    expect(accepts(supportAccessStateSchema, { grant: null, views: [{ ...view, extra: 1 }] })).toBe(
      false,
    );
    expect(
      accepts(supportAccessStateSchema, { grant: null, views: [{ ...view, month: "2026-13" }] }),
    ).toBe(false);
    expect(accepts(supportAccessStateSchema, { views: [] })).toBe(false);
  });
});
