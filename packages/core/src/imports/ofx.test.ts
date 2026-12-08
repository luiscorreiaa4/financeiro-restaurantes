import { describe, expect, it } from "vitest";
import { OFX_COLUMN_MAPPING, ofxCells, parseOfx } from "./ofx";

/** OFX 1.x (SGML): cabeçalho em linhas e elementos sem tag de fechamento. Dados sintéticos. */
const SGML = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
ENCODING:USASCII
CHARSET:1252

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>BRL
<BANKTRANLIST>
<DTSTART>20261101
<DTEND>20261130
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261103120000[-3:BRT]
<TRNAMT>-45.10
<FITID>2026110300001
<MEMO>Pagamento fornecedor &amp; frete
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20261104
<TRNAMT>1250.00
<FITID>2026110400002
<NAME>REPASSE CARTAO
</STMTTRN>
</BANKTRANLIST>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>
`;

/** OFX 2.x (XML). */
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<?OFX OFXHEADER="200" VERSION="220"?>
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261105</DTPOSTED><TRNAMT>-0.99</TRNAMT><FITID>A1</FITID><NAME>Tarifa</NAME><MEMO>Tarifa de pacote</MEMO></STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
`;

const one = (amount: string, extra = "<FITID>F1</FITID>", date = "20261105") =>
  `<OFX><BANKTRANLIST><STMTTRN><DTPOSTED>${date}</DTPOSTED><TRNAMT>${amount}</TRNAMT>${extra}</STMTTRN></BANKTRANLIST></OFX>`;

const transactions = (text: string) => {
  const result = parseOfx(text);
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
};

describe("leitor de OFX (RF35, extrato bancário)", () => {
  it("lê o SGML sem fechamento de tag: data, valor em centavos, direção e FITID", () => {
    expect(transactions(SGML)).toEqual([
      {
        fitId: "2026110300001",
        postedOn: "2026-11-03",
        amountCents: 4510,
        direction: "expense",
        description: "Pagamento fornecedor & frete",
      },
      {
        fitId: "2026110400002",
        postedOn: "2026-11-04",
        amountCents: 125000,
        direction: "revenue",
        description: "REPASSE CARTAO",
      },
    ]);
  });

  it("lê o XML, e o MEMO vale antes do NAME", () => {
    expect(transactions(XML)).toEqual([
      {
        fitId: "A1",
        postedOn: "2026-11-05",
        amountCents: 99,
        direction: "expense",
        description: "Tarifa de pacote",
      },
    ]);
  });

  it("aceita vírgula decimal, como alguns bancos gravam", () => {
    expect(transactions(one("-45,10"))[0]).toMatchObject({ amountCents: 4510 });
    expect(transactions(one("+7,5"))[0]).toMatchObject({
      amountCents: 750,
      direction: "revenue",
    });
  });

  it("transação sem FITID e sem texto vem com os dois vazios", () => {
    expect(transactions(one("10", ""))[0]).toMatchObject({ fitId: "", description: "" });
  });

  it("extrato sem transação dá lista vazia", () => {
    expect(transactions("OFXHEADER:100\n<OFX><BANKTRANLIST></BANKTRANLIST></OFX>")).toEqual([]);
  });

  it.each([
    ["texto que não é OFX", "data;valor\n01/11/2026;10"],
    ["arquivo vazio", ""],
    ["valor ilegível", one("dez")],
    ["valor com milhar, que o OFX não admite", one("1,234.56")],
    ["valor ausente", one("")],
    ["data impossível", one("10", "<FITID>x</FITID>", "20261340")],
    ["data curta", one("10", "<FITID>x</FITID>", "2026")],
    ["transação cortada no meio", "<OFX><STMTTRN><DTPOSTED>20261105<TRNAMT>-1.00"],
  ])("recusa %s em vez de adivinhar", (_, text) => {
    expect(parseOfx(text)).toEqual({ ok: false, error: { code: "ofx_invalid" } });
  });
});

describe("transação do OFX virando linha de importação", () => {
  const base = { fitId: "1", postedOn: "2026-11-03", description: "Tarifa" };

  it("data ISO, valor com sinal e ponto decimal sem ponto flutuante, e descrição", () => {
    const cells = (amountCents: number, direction: "revenue" | "expense") =>
      ofxCells({ ...base, amountCents, direction })[1];
    expect(ofxCells({ ...base, amountCents: 4510, direction: "expense" })).toEqual([
      "2026-11-03",
      "-45.10",
      "Tarifa",
    ]);
    expect(cells(5, "revenue")).toBe("0.05");
    expect(cells(5, "expense")).toBe("-0.05");
    expect(cells(125000, "revenue")).toBe("1250.00");
    expect(cells(0, "revenue")).toBe("0.00");
    expect(cells(900_000_000_000_007, "revenue")).toBe("9000000000000.07");
  });

  it("o mapeamento fixo lê as três colunas pelo sinal", () => {
    expect(OFX_COLUMN_MAPPING).toMatchObject({
      columns: { date: 0, amount: 1, description: 2 },
      direction: "by_sign",
      dateOrder: "ymd",
      decimalSeparator: ".",
    });
  });
});

describe("tamanho do FITID", () => {
  it("até 255 caracteres entra; acima disso o arquivo é recusado", () => {
    expect(parseOfx(one("10", `<FITID>${"9".repeat(255)}</FITID>`)).ok).toBe(true);
    expect(parseOfx(one("10", `<FITID>${"9".repeat(256)}</FITID>`))).toEqual({
      ok: false,
      error: { code: "ofx_invalid" },
    });
  });
});
