import { ok } from "@app/core";
import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../infra/clock";
import { createCreateAccount } from "./create-account";

describe("data de início do imposto no fuso da unidade (F1b-9, RF04.R4)", () => {
  it("unidade em Manaus cadastrada às 23h30 de Manaus usa o dia local, não o de São Paulo", async () => {
    // 2026-11-01 03:30 UTC = 31/10 23:30 em Manaus (UTC-4) e 01/11 00:30 em São Paulo (UTC-3).
    const clock = createFixedClock(new Date("2026-11-01T03:30:00Z"));
    const seen: string[] = [];
    const create = createCreateAccount({
      repo: {
        createAccount: async (account) => {
          seen.push(account.signupDate);
          return ok({ tenantId: "t1", userId: "u1" });
        },
      },
      receipts: { isReceiptLive: async () => true },
      gateway: { hashPassword: async () => "hash", openSession: async () => [] },
      clock,
      newId: () => "id",
    });

    const result = await create({
      receipt: "comprovante",
      email: "dono@exemplo.com",
      form: {
        owner: { name: "Maria da Silva", phone: "(92) 99123-4567", password: "" },
        company: { tradeName: "Cantina da Maria", segment: "restaurant" },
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
