import { describe, expect, it } from "vitest";
import { decodeText } from "./decode";

// O core compila sem os tipos do DOM nem do Node.
declare const TextEncoder: new () => { encode(text: string): Uint8Array };

const utf8 = (text: string) => new TextEncoder().encode(text);

describe("decodeText", () => {
  it("lê UTF-8", () => {
    expect(decodeText(utf8("Açougue"))).toBe("Açougue");
  });

  it("tira o BOM do começo", () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("data;valor")]))).toBe(
      "data;valor",
    );
  });

  it("cai para Windows-1252 quando não é UTF-8 válido", () => {
    // "Açougue" gravado pelo Excel em ANSI: ç = 0xE7
    const bytes = new Uint8Array([0x41, 0xe7, 0x6f, 0x75, 0x67, 0x75, 0x65]);
    expect(decodeText(bytes)).toBe("Açougue");
  });
});
