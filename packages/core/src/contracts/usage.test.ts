import { describe, expect, it } from "vitest";
import { queryQuotaSchema } from "./usage";

const valid = { used: 240, quota: 300, ratioPermille: 800, warn: true };

describe("contrato da cota de consultas (RF21.Obs1)", () => {
  it("aceita o formato da API", () => {
    expect(queryQuotaSchema.parse(valid)).toEqual(valid);
    expect(queryQuotaSchema.safeParse({ ...valid, used: 0, ratioPermille: 0 }).success).toBe(true);
  });

  it("recusa campo a mais: o dono vê apenas a cota, nenhum dado de custo", () => {
    expect(queryQuotaSchema.safeParse({ ...valid, costUsdMicros: 5 }).success).toBe(false);
    expect(queryQuotaSchema.safeParse({ ...valid, tenantId: "x" }).success).toBe(false);
  });

  it("recusa campo faltando, fracionário, negativo ou razão acima de 1000", () => {
    for (const field of Object.keys(valid)) {
      const { [field]: _removed, ...rest } = valid as Record<string, unknown>;
      expect(queryQuotaSchema.safeParse(rest).success, field).toBe(false);
    }
    expect(queryQuotaSchema.safeParse({ ...valid, used: 1.5 }).success).toBe(false);
    expect(queryQuotaSchema.safeParse({ ...valid, quota: -1 }).success).toBe(false);
    expect(queryQuotaSchema.safeParse({ ...valid, used: -1 }).success).toBe(false);
    expect(queryQuotaSchema.safeParse({ ...valid, ratioPermille: 1001 }).success).toBe(false);
    expect(queryQuotaSchema.safeParse({ ...valid, warn: "true" }).success).toBe(false);
  });
});
