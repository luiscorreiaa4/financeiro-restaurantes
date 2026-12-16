import { describe, expect, it } from "vitest";
import {
  AI_COST_DEFAULTS,
  averageCostPerMessage,
  COST_ALERT_KINDS,
  evaluateCostAlerts,
} from "./cost-limits";

const evaluate = (costUsdMicros: number, processed: number) =>
  evaluateCostAlerts({ costUsdMicros, processed, limits: AI_COST_DEFAULTS });

describe("limites de custo de IA (RF21.R4, RNF08.R2, P20)", () => {
  it("padrões provisórios: US$ 5/mês, US$ 0,015/mensagem, mínimo de 30", () => {
    expect(AI_COST_DEFAULTS).toEqual({
      monthlyLimitUsdMicros: 5_000_000,
      perMessageRefUsdMicros: 15_000,
      perMessageMinMessages: 30,
    });
    expect(COST_ALERT_KINDS).toEqual(["monthly_cost", "cost_per_message"]);
  });

  it("média por mensagem arredondada; sem mensagem não há média", () => {
    expect(averageCostPerMessage(0, 0)).toBeNull();
    expect(averageCostPerMessage(500, 0)).toBeNull();
    expect(averageCostPerMessage(45_000, 3)).toBe(15_000);
    expect(averageCostPerMessage(100, 3)).toBe(33);
    expect(averageCostPerMessage(200, 3)).toBe(67);
  });

  it("empresa sem mensagem não gera alerta", () => {
    expect(evaluate(0, 0)).toEqual([]);
  });

  it("custo mensal só alerta acima do limite", () => {
    expect(evaluate(5_000_000, 0)).toEqual([]);
    expect(evaluate(5_000_001, 0)).toEqual([
      { kind: "monthly_cost", valueUsdMicros: 5_000_001, thresholdUsdMicros: 5_000_000 },
    ]);
  });

  it("custo por mensagem só alerta com 30 mensagens ou mais", () => {
    expect(evaluate(29 * 20_000, 29)).toEqual([]);
    expect(evaluate(30 * 20_000, 30)).toEqual([
      { kind: "cost_per_message", valueUsdMicros: 20_000, thresholdUsdMicros: 15_000 },
    ]);
  });

  it("média igual à referência não alerta", () => {
    expect(evaluate(30 * 15_000, 30)).toEqual([]);
  });

  it("os dois alertas saem juntos e respeitam os limites recebidos", () => {
    expect(
      evaluateCostAlerts({
        costUsdMicros: 100,
        processed: 2,
        limits: {
          monthlyLimitUsdMicros: 99,
          perMessageRefUsdMicros: 49,
          perMessageMinMessages: 2,
        },
      }),
    ).toEqual([
      { kind: "monthly_cost", valueUsdMicros: 100, thresholdUsdMicros: 99 },
      { kind: "cost_per_message", valueUsdMicros: 50, thresholdUsdMicros: 49 },
    ]);
  });
});
