import { describe, expect, it } from "vitest";
import { validateAccountantProfile } from "./accountant-profile";

describe("perfil do contador: escritório e CRC (RF36)", () => {
  it("perfil: '  ' vira null, 120 passa, 121 falha", () => {
    expect(validateAccountantProfile({ office: "  ", crc: null })).toEqual({
      ok: true,
      value: { office: null, crc: null },
    });
    expect(validateAccountantProfile({ office: "a".repeat(120), crc: null })).toEqual({
      ok: true,
      value: { office: "a".repeat(120), crc: null },
    });
    expect(validateAccountantProfile({ office: "a".repeat(121), crc: null })).toEqual({
      ok: false,
      error: { code: "InvalidAccountingOffice" },
    });
  });

  it("CRC: 20 passa, 21 falha", () => {
    expect(validateAccountantProfile({ office: null, crc: "1".repeat(20) })).toEqual({
      ok: true,
      value: { office: null, crc: "1".repeat(20) },
    });
    expect(validateAccountantProfile({ office: null, crc: "1".repeat(21) })).toEqual({
      ok: false,
      error: { code: "InvalidCrc" },
    });
  });

  it("apara as pontas antes de medir o limite", () => {
    expect(
      validateAccountantProfile({
        office: `  ${"a".repeat(120)}  `,
        crc: "  SP-123456/O-7  ",
      }),
    ).toEqual({ ok: true, value: { office: "a".repeat(120), crc: "SP-123456/O-7" } });
  });
});
