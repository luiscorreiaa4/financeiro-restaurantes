import { taxSettingsResponseSchema, taxSettingsUpdateSchema } from "@app/core/contracts";
import { beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error módulo .mjs sem tipos
import { answerSettings, resetSettings, taxConfigFor } from "../../../e2e/fake-settings.mjs";

// A API falsa do E2E (e2e/fake-settings.mjs) repete à mão o contrato de /api/settings/tax: este
// teste a mantém fiel a ele e à regra "só o dono" (`tax:configure`).

type Company = { role: string; tenantId: string; accountStatus: string };
const company = (role: string, accountStatus = "active"): Company => ({
  role,
  accountStatus,
  tenantId: "0190b000-0000-7000-8000-0000000000aa",
});

const call = (method: string, body: unknown, who: Company) =>
  answerSettings(method, "/api/settings/tax", body, who) as { status: number; body: unknown };

const SIMPLES = {
  enabled: true,
  regime: "simples_nacional",
  validFrom: "2026-12-01",
  params: { rbt12Cents: 24_000_000 },
};

beforeEach(() => resetSettings());

describe("API falsa de /api/settings/tax", () => {
  it("o GET e o PUT do dono respondem dentro do contrato, e o corpo do PUT cabe no contrato de envio", () => {
    expect(taxSettingsUpdateSchema.safeParse(SIMPLES).success).toBe(true);
    const owner = company("owner");
    const empty = call("GET", {}, owner);
    expect(empty.status).toBe(200);
    expect(taxSettingsResponseSchema.parse(empty.body)).toMatchObject({
      enabled: false,
      current: null,
    });
    const saved = call("PUT", SIMPLES, owner);
    expect(saved.status).toBe(200);
    expect(taxSettingsResponseSchema.parse(saved.body)).toMatchObject({
      enabled: true,
      current: { regime: "simples_nacional", validFrom: "2026-12-01" },
    });
    expect(taxConfigFor(owner.tenantId)).toMatchObject({ enabled: true });
  });

  it("espelha o 422 do servidor: sem regime e sem o parâmetro exigido", () => {
    const owner = company("owner");
    expect(call("PUT", { ...SIMPLES, regime: "not_sure" }, owner)).toEqual({
      status: 422,
      body: { code: "tax_settings_invalid", reason: "regime_required" },
    });
    expect(call("PUT", { ...SIMPLES, params: {} }, owner)).toEqual({
      status: 422,
      body: { code: "tax_settings_invalid", reason: "params_missing", missing: ["rbt12Cents"] },
    });
    expect(taxConfigFor(owner.tenantId)).toBeNull();
  });

  it("só o dono lê e grava; conta somente leitura não grava", () => {
    for (const role of ["manager", "staff", "accountant"]) {
      expect(call("GET", {}, company(role)).status).toBe(403);
      expect(call("PUT", SIMPLES, company(role)).status).toBe(403);
    }
    expect(call("PUT", SIMPLES, company("owner", "read_only"))).toEqual({
      status: 403,
      body: { code: "account_read_only" },
    });
    expect(taxConfigFor(company("owner").tenantId)).toBeNull();
  });
});
