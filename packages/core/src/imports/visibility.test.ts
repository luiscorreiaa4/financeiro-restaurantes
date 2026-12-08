import { describe, expect, it } from "vitest";
import type { Actor } from "../permissions/permissions";
import { canSeeImportRows } from "./visibility";

const actor = (role: Actor["role"], permissions: Actor["permissions"] = []): Actor => ({
  role,
  permissions,
  units: "all",
  panelAccess: true,
});

const sees = (a: Actor, createdBy: string, hasSensitiveRows: boolean) =>
  canSeeImportRows({ userId: "u1", actor: a }, createdBy, hasSensitiveRows);

describe("canSeeImportRows", () => {
  it("quem criou vê o lote sem folha, em qualquer papel", () => {
    for (const role of ["owner", "manager", "staff", "accountant"] as const) {
      expect(sees(actor(role), "u1", false)).toBe(true);
    }
  });

  it("quem criou um lote com folha precisa continuar vendo folha", () => {
    expect(sees(actor("owner"), "u1", true)).toBe(true);
    expect(sees(actor("manager", ["VER_FOLHA"]), "u1", true)).toBe(true);
    expect(sees(actor("manager"), "u1", true)).toBe(false);
    expect(sees(actor("staff"), "u1", true)).toBe(false);
    expect(sees(actor("accountant"), "u1", true)).toBe(false);
  });

  it("de outra pessoa: só o dono e o gerente com VER_FOLHA, com ou sem folha", () => {
    for (const sensitive of [true, false]) {
      expect(sees(actor("owner"), "u2", sensitive)).toBe(true);
      expect(sees(actor("manager", ["VER_FOLHA"]), "u2", sensitive)).toBe(true);
      expect(sees(actor("manager"), "u2", sensitive)).toBe(false);
      expect(sees(actor("staff"), "u2", sensitive)).toBe(false);
      // Permissão que não vale para o papel é ignorada.
      expect(sees(actor("staff", ["VER_FOLHA"]), "u2", sensitive)).toBe(false);
      // O contador vê folha em lançamentos, mas não importa nem abre a prévia.
      expect(sees(actor("accountant"), "u2", sensitive)).toBe(false);
    }
  });
});
