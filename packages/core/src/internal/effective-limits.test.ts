import { describe, expect, it } from "vitest";
import { WHATSAPP_QUERIES_PER_MONTH } from "../media/limits";
import { queryQuotaStatus } from "../usage/query-quota";
import { AI_COST_DEFAULTS } from "./cost-limits";
import {
  effectiveLimits,
  extendTrial,
  NO_OVERRIDES,
  TRIAL_EXTENSION_MAX_DAYS,
} from "./effective-limits";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const DAY = 86_400_000;

const defaults = { ...AI_COST_DEFAULTS, queriesPerMonth: WHATSAPP_QUERIES_PER_MONTH };

describe("limites efetivos da empresa (C11)", () => {
  it("aplica a cota do plano sem alterar as referências de custo da P20", () => {
    for (const plan of ["trial", "essential", "founder"] as const) {
      expect(effectiveLimits(null, plan).queriesPerMonth).toBe(300);
    }
    const limits = effectiveLimits(NO_OVERRIDES, "professional");
    expect(limits).toEqual({ ...AI_COST_DEFAULTS, queriesPerMonth: 1000 });
    expect(queryQuotaStatus(799, limits.queriesPerMonth).warn).toBe(false);
    expect(queryQuotaStatus(800, limits.queriesPerMonth).warn).toBe(true);
    expect(queryQuotaStatus(1000, limits.queriesPerMonth).ratioPermille).toBe(1000);
  });

  it("a sobreposição da empresa prevalece até no Profissional e com cota zero", () => {
    for (const queriesPerMonth of [0, 42]) {
      expect(effectiveLimits({ queriesPerMonth }, "professional").queriesPerMonth).toBe(
        queriesPerMonth,
      );
    }
  });

  it("sem sobreposição vale o padrão", () => {
    expect(effectiveLimits(null)).toEqual(defaults);
    expect(effectiveLimits({})).toEqual(defaults);
    expect(
      effectiveLimits({
        monthlyLimitUsdMicros: null,
        perMessageRefUsdMicros: null,
        queriesPerMonth: null,
      }),
    ).toEqual(defaults);
  });

  it("sobreposição parcial mantém os outros padrões", () => {
    expect(effectiveLimits({ monthlyLimitUsdMicros: 2_000_000 })).toEqual({
      ...defaults,
      monthlyLimitUsdMicros: 2_000_000,
    });
    expect(effectiveLimits({ queriesPerMonth: 10, perMessageRefUsdMicros: null })).toEqual({
      ...defaults,
      queriesPerMonth: 10,
    });
  });

  it("zero é um valor próprio, não cai no padrão", () => {
    expect(effectiveLimits({ queriesPerMonth: 0 }).queriesPerMonth).toBe(0);
    expect(effectiveLimits({ monthlyLimitUsdMicros: 0 }).monthlyLimitUsdMicros).toBe(0);
  });

  it("o mínimo de mensagens do alerta por mensagem não é ajustável", () => {
    const all = effectiveLimits({
      monthlyLimitUsdMicros: 1,
      perMessageRefUsdMicros: 1,
      queriesPerMonth: 1,
    });
    expect(all.perMessageMinMessages).toBe(AI_COST_DEFAULTS.perMessageMinMessages);
  });
});

describe("sem sobreposição", () => {
  it("NO_OVERRIDES tem as três chaves nulas e cai no padrão", () => {
    expect(NO_OVERRIDES).toEqual({
      monthlyLimitUsdMicros: null,
      perMessageRefUsdMicros: null,
      queriesPerMonth: null,
    });
    expect(effectiveLimits(NO_OVERRIDES)).toEqual(defaults);
  });
});

describe("estender o teste (C10)", () => {
  const extend = (current: Date | null, days: number) => extendTrial(current, NOW, days);

  it("soma os dias ao fim atual do teste", () => {
    const current = new Date(NOW.getTime() + 5 * DAY);
    expect(extend(current, 30)).toEqual({
      ok: true,
      value: new Date(NOW.getTime() + 35 * DAY),
    });
  });

  it("teste já vencido conta a partir de hoje", () => {
    const expired = new Date(NOW.getTime() - 10 * DAY);
    expect(extend(expired, 7)).toEqual({ ok: true, value: new Date(NOW.getTime() + 7 * DAY) });
  });

  it("sem data de fim conta a partir de hoje", () => {
    expect(extend(null, 1)).toEqual({ ok: true, value: new Date(NOW.getTime() + DAY) });
  });

  it("fim exatamente agora conta a partir de agora", () => {
    expect(extend(NOW, 3)).toEqual({ ok: true, value: new Date(NOW.getTime() + 3 * DAY) });
  });

  it("aceita de 1 a 90 dias", () => {
    expect(TRIAL_EXTENSION_MAX_DAYS).toBe(90);
    expect(extend(null, 1).ok).toBe(true);
    expect(extend(null, 90).ok).toBe(true);
  });

  it("data inválida (fim do teste ou agora) é erro de domínio, não data inválida", () => {
    const invalid = new Date(Number.NaN);
    expect(extend(invalid, 5)).toEqual({
      ok: false,
      error: { code: "InvalidTrialExtension", days: 5 },
    });
    expect(extendTrial(null, invalid, 5)).toEqual({
      ok: false,
      error: { code: "InvalidTrialExtension", days: 5 },
    });
  });

  it("0, 91, negativo e fracionado são erro de domínio", () => {
    for (const days of [0, 91, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(extend(null, days), String(days)).toEqual({
        ok: false,
        error: { code: "InvalidTrialExtension", days },
      });
    }
  });
});
