import { type BusinessDate, isBusinessDate } from "../entry/business-date";
import { err, ok, type Result } from "../errors/result";
import { decimalTextToCents } from "../money";
import type { ColumnMapping } from "./mapping";
import type { ImportDirection } from "./types";

/** Uma transação do extrato (`STMTTRN`). `fitId` e `description` vêm vazios se o banco não os põe. */
export interface OfxTransaction {
  fitId: string;
  postedOn: BusinessDate;
  amountCents: number;
  direction: ImportDirection;
  description: string;
}

/** Abertura ou fechamento de tag e o texto até a próxima: uma passada só, sem retrocesso. */
const TAG = /<(\/?)([A-Za-z0-9._]+)>([^<]*)/g;
/** O FITID vai para um índice do banco; o padrão OFX limita a 255. */
const FITID_MAX = 255;
const FIELDS = new Set(["FITID", "DTPOSTED", "TRNAMT", "MEMO", "NAME"]);
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

const INVALID = err({ code: "ofx_invalid" as const });

const text = (value: string | undefined) =>
  (value ?? "")
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name] ?? "")
    .trim();

function toTransaction(fields: Map<string, string>): OfxTransaction | null {
  const digits = /^\d{8}/.exec(fields.get("DTPOSTED")?.trim() ?? "")?.[0];
  if (!digits) return null;
  const postedOn = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
  if (!isBusinessDate(postedOn)) return null;

  // O OFX não admite separador de milhar: ponto ou vírgula é sempre o decimal.
  const amount = fields.get("TRNAMT")?.trim() ?? "";
  if (!/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(amount)) return null;
  const cents = decimalTextToCents(amount.replace(",", "."), {
    decimalSeparator: ".",
    allowNegative: true,
  });
  if (!cents.ok) return null;
  const fitId = text(fields.get("FITID"));
  if (fitId.length > FITID_MAX) return null;

  return {
    fitId,
    postedOn,
    amountCents: Math.abs(cents.value),
    direction: cents.value < 0 ? "expense" : "revenue",
    description: text(fields.get("MEMO")) || text(fields.get("NAME")),
  };
}

/**
 * Extrato OFX 1.x (SGML, elementos sem fechamento) e 2.x (XML), por varredura de tags: não há
 * DOCTYPE nem entidade a expandir. Transação que não se lê com certeza recusa o arquivo inteiro:
 * pular uma linha do extrato em silêncio esconderia dinheiro.
 */
export function parseOfx(
  source: string,
): Result<readonly OfxTransaction[], { code: "ofx_invalid" }> {
  if (!/<OFX>/i.test(source)) return INVALID;
  const transactions: OfxTransaction[] = [];
  let fields: Map<string, string> | null = null;
  for (const [, closing = "", rawName = "", value = ""] of source.matchAll(TAG)) {
    const name = rawName.toUpperCase();
    if (name === "STMTTRN") {
      if (!closing) {
        if (fields) return INVALID;
        fields = new Map();
        continue;
      }
      const transaction = fields && toTransaction(fields);
      if (!transaction) return INVALID;
      transactions.push(transaction);
      fields = null;
    } else if (fields && !closing && FIELDS.has(name)) {
      fields.set(name, value);
    }
  }
  return fields ? INVALID : ok(transactions);
}

/**
 * Mapeamento fixo das linhas de `ofxCells`, para o OFX passar pela mesma interpretação das
 * planilhas. Não é guardado no lote: não há colunas a ajustar.
 */
export const OFX_COLUMN_MAPPING: ColumnMapping = {
  headerRow: 0,
  columns: {
    date: 0,
    amount: 1,
    description: 2,
    debit: null,
    credit: null,
    type: null,
    category: null,
    paymentMethod: null,
    salesChannel: null,
    supplier: null,
    orders: null,
    paidOn: null,
  },
  direction: "by_sign",
  dateOrder: "ymd",
  decimalSeparator: ".",
};

/** Data ISO, valor com sinal e ponto decimal (só aritmética inteira) e descrição. */
export function ofxCells({
  postedOn,
  amountCents,
  direction,
  description,
}: OfxTransaction): [string, string, string] {
  const fraction = amountCents % 100;
  const whole = (amountCents - fraction) / 100;
  const sign = direction === "expense" && amountCents > 0 ? "-" : "";
  return [postedOn, `${sign}${whole}.${String(fraction).padStart(2, "0")}`, description];
}
