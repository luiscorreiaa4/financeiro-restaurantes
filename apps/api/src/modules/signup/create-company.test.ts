import { type BusinessDate, err } from "@app/core";
import { describe, expect, it } from "vitest";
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
