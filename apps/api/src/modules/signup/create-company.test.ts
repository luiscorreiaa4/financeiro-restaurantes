import { type BusinessDate, err, ok } from "@app/core";
import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../infra/clock";
import { createCreateCompany } from "./create-company";

describe("celular em 'Criar outra empresa' (DD-51 j)", () => {
  it("quando a conta muda durante a gravação, responde como celular diferente", async () => {
    const create = createCreateCompany({
      repo: { createCompany: async () => err("contact_changed") },
      users: { findUserPhone: async () => "+5582996585647" },
      clock: {
        now: () => new Date("2026-12-10T12:00:00Z"),
        today: () => "2026-12-10" as BusinessDate,
      },
      newId: () => "id",
    });

    const result = await create({
      userId: "u1",
      email: "dona@exemplo.com",
      form: {
        owner: { phone: "(82) 99658-5647" },
        company: { tradeName: "Bar do Zé", segment: "bar" },
        unit: { name: "Centro", city: "Maceió", uf: "AL" },
        terms: { accepted: true },
      },
      ip: undefined,
      userAgent: undefined,
    });

    expect(result).toEqual({
      ok: false,
      error: { kind: "invalid_fields", fields: { "owner.phone": "phone_mismatch" } },
    });
  });
});

describe("data de início do imposto no fuso da unidade (F1b-9, RF04.R4)", () => {
  it("unidade em Manaus criada às 23h30 de Manaus usa o dia local, não o de São Paulo", async () => {
    // 2026-11-01 03:30 UTC = 31/10 23:30 em Manaus (UTC-4) e 01/11 00:30 em São Paulo (UTC-3).
    const clock = createFixedClock(new Date("2026-11-01T03:30:00Z"));
    const seen: string[] = [];
    const create = createCreateCompany({
      repo: {
        createCompany: async (company) => {
          seen.push(company.signupDate);
          return ok({ tenantId: "t1" });
        },
      },
      users: { findUserPhone: async () => "+5592991234567" },
      clock,
      newId: () => "id",
    });

    const result = await create({
      userId: "u1",
      email: "dona@exemplo.com",
      form: {
        owner: { phone: "(92) 99123-4567" },
        company: { tradeName: "Bar do Zé", segment: "bar" },
        unit: { name: "Centro", city: "Manaus", uf: "AM" },
        terms: { accepted: true },
      },
      ip: undefined,
      userAgent: undefined,
    });

    expect(result.ok).toBe(true);
    expect(seen).toEqual(["2026-10-31"]);
  });
});
