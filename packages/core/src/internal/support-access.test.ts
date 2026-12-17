import { describe, expect, it } from "vitest";
import { isGrantActive, nextGrantExpiry, SUPPORT_ACCESS_DURATION_MS } from "./support-access";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

describe("autorização de acesso do suporte (RF38.R3, C14, C15)", () => {
  it("dura 24 horas", () => {
    expect(SUPPORT_ACCESS_DURATION_MS).toBe(86_400_000);
    expect(nextGrantExpiry(NOW)).toEqual(new Date("2026-12-18T12:00:00.000Z"));
  });

  it("vale antes do vencimento e não vale no instante exato dele", () => {
    expect(isGrantActive({ expiresAt: at(1), revokedAt: null }, NOW)).toBe(true);
    expect(isGrantActive({ expiresAt: NOW, revokedAt: null }, NOW)).toBe(false);
    expect(isGrantActive({ expiresAt: at(-1), revokedAt: null }, NOW)).toBe(false);
  });

  it("revogada não vale, mesmo dentro do prazo", () => {
    expect(isGrantActive({ expiresAt: at(3_600_000), revokedAt: at(-1_000) }, NOW)).toBe(false);
  });

  it("autorizar agora vale até 24 h depois e está vigente", () => {
    const grant = { expiresAt: nextGrantExpiry(NOW), revokedAt: null };
    expect(isGrantActive(grant, NOW)).toBe(true);
    expect(isGrantActive(grant, at(SUPPORT_ACCESS_DURATION_MS - 1))).toBe(true);
    expect(isGrantActive(grant, at(SUPPORT_ACCESS_DURATION_MS))).toBe(false);
  });
});
