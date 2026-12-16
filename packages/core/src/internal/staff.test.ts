import { describe, expect, it } from "vitest";
import {
  hasFreshSecondFactor,
  INTERNAL_SESSION_MAX_AGE_MS,
  isInternalStaff,
  parseStaffEmails,
} from "./staff";

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

describe("equipe interna (RF38.Obs1)", () => {
  it("lista de e-mails: apara, põe em minúsculas e ignora vazios", () => {
    const staff = parseStaffEmails(" A@x.com, ,b@x.com ");
    expect([...staff]).toEqual(["a@x.com", "b@x.com"]);
  });

  it("sem variável ou vazia: ninguém é da equipe", () => {
    expect(parseStaffEmails(undefined).size).toBe(0);
    expect(parseStaffEmails("").size).toBe(0);
    expect(parseStaffEmails(" , ").size).toBe(0);
    expect(isInternalStaff("", parseStaffEmails(" , "))).toBe(false);
  });

  it("confere o e-mail normalizado", () => {
    const staff = parseStaffEmails("luis@x.com");
    expect(isInternalStaff(" Luis@X.com ", staff)).toBe(true);
    expect(isInternalStaff("outro@x.com", staff)).toBe(false);
  });
});

describe("sessão interna de 12 h", () => {
  const now = new Date("2026-12-16T15:00:00.000Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("a validade é de 12 h", () => {
    expect(INTERNAL_SESSION_MAX_AGE_MS).toBe(12 * HOUR);
  });

  it("sem segundo fator não vale", () => {
    expect(hasFreshSecondFactor(null, now)).toBe(false);
  });

  it("vale com 11h59 e vence em 12 h", () => {
    expect(hasFreshSecondFactor(ago(11 * HOUR + 59 * MINUTE), now)).toBe(true);
    expect(hasFreshSecondFactor(ago(12 * HOUR), now)).toBe(false);
    expect(hasFreshSecondFactor(ago(12 * HOUR + MINUTE), now)).toBe(false);
  });

  it("data no futuro não vale", () => {
    expect(hasFreshSecondFactor(now, now)).toBe(true);
    expect(hasFreshSecondFactor(ago(-1), now)).toBe(false);
    expect(hasFreshSecondFactor(ago(-HOUR), now)).toBe(false);
  });

  it("data inválida não vale", () => {
    expect(hasFreshSecondFactor(new Date("x"), now)).toBe(false);
  });
});
