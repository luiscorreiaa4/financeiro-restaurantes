import { describe, expect, it } from "vitest";
import { isWithinServiceWindow, userMessageSentAt } from "./service-window";

const now = new Date("2026-12-23T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const DAY = 24 * 60 * 60 * 1000;

describe("janela de conversa (RF11.R10)", () => {
  it("fica aberta até completar 24 horas", () => {
    expect(isWithinServiceWindow(ago(0), now)).toBe(true);
    expect(isWithinServiceWindow(ago(DAY - 1), now)).toBe(true);
  });

  it("fecha ao completar 24 horas", () => {
    expect(isWithinServiceWindow(ago(DAY), now)).toBe(false);
    expect(isWithinServiceWindow(ago(DAY + 1), now)).toBe(false);
  });

  it("sem mensagem da pessoa está fechada", () => {
    expect(isWithinServiceWindow(null, now)).toBe(false);
  });
});

describe("instante da mensagem da pessoa (RF11.R10)", () => {
  const received = new Date("2026-12-23T12:00:00Z");
  const seconds = (date: Date) => String(date.getTime() / 1000);
  const at = (ms: number) => new Date(received.getTime() + ms);

  it("usa o instante do evento, não o da chegada ao banco", () => {
    const sent = at(-23 * 60 * 60 * 1000);
    expect(userMessageSentAt({ type: "text", timestamp: seconds(sent) }, received)).toEqual(sent);
  });

  it.each([
    "text",
    "audio",
    "image",
    "video",
    "document",
    "sticker",
    "location",
    "contacts",
    "interactive",
    "button",
    "order",
    "reaction",
    "unsupported",
  ])("conteúdo enviado pela pessoa conta: %s", (type) => {
    expect(userMessageSentAt({ type, timestamp: seconds(received) }, received)).toEqual(received);
  });

  it.each(["system", "request_welcome", "tipo_novo_da_meta", null])(
    "evento que não prova ação da pessoa não conta: %s",
    (type) => {
      expect(userMessageSentAt({ type, timestamp: seconds(received) }, received)).toBeNull();
    },
  );

  it.each([null, "", "abc", "-1", "1e9", "99999999999999999999"])(
    "sem instante válido não conta: %s",
    (timestamp) => {
      expect(userMessageSentAt({ type: "text", timestamp }, received)).toBeNull();
    },
  );

  it("instante à frente da chegada além da folga de relógio não conta", () => {
    const future = seconds(at(60 * 60 * 1000));
    expect(userMessageSentAt({ type: "text", timestamp: future }, received)).toBeNull();
  });

  it("dentro da folga de relógio nunca passa da chegada", () => {
    const skewed = seconds(at(60 * 1000));
    expect(userMessageSentAt({ type: "text", timestamp: skewed }, received)).toEqual(received);
  });

  it("a janela também recusa instante futuro além da folga", () => {
    expect(isWithinServiceWindow(at(60 * 60 * 1000), received)).toBe(false);
    expect(isWithinServiceWindow(at(60 * 1000), received)).toBe(true);
  });
});
