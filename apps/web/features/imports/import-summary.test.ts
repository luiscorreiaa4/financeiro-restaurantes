import { describe, expect, it } from "vitest";
import { undoDeadline } from "./import-summary";

describe("undoDeadline (RF35.Obs1)", () => {
  it("soma 30 dias à conclusão", () => {
    expect(undoDeadline("2026-12-10T12:00:00.000Z")).toBe("09/01/2027");
  });

  it("conta o dia em America/Sao_Paulo, não em UTC", () => {
    // 01:00 UTC é 22:00 do dia 9 em São Paulo: 9 de dezembro + 30 dias.
    expect(undoDeadline("2026-12-10T01:00:00.000Z")).toBe("08/01/2027");
    // 02:30 UTC de 1º de março ainda é 28 de fevereiro em São Paulo.
    expect(undoDeadline("2026-03-01T02:30:00.000Z")).toBe("30/03/2026");
  });

  it("atravessa fim de mês e de ano", () => {
    expect(undoDeadline("2026-01-31T15:00:00.000Z")).toBe("02/03/2026");
    expect(undoDeadline("2026-12-31T15:00:00.000Z")).toBe("30/01/2027");
  });
});
