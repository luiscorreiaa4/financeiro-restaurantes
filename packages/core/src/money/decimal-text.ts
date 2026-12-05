import type { Result } from "../errors/result";
import { err, ok } from "../errors/result";

export type InvalidDecimal = { readonly code: "invalid_decimal" };

export interface DecimalTextOptions {
  /** Separador decimal do texto; o outro é tratado como milhar e descartado. */
  readonly decimalSeparator: "." | ",";
  readonly allowNegative: boolean;
}

const INVALID = err<InvalidDecimal>({ code: "invalid_decimal" });

/**
 * Converte texto decimal (planilha, XML) em centavos, só com texto e `bigint` (RNF13): nunca
 * `Number` nem `parseFloat` sobre o valor. Aceita sinal, "R$", espaços e milhar com o outro
 * separador. Mais de 2 casas arredondam meio para cima, por texto ("12.339999999999998" → 1234).
 * Notação científica, letras e separadores repetidos são recusados.
 */
export function decimalTextToCents(
  text: string,
  options: DecimalTextOptions,
): Result<number, InvalidDecimal> {
  const thousands = options.decimalSeparator === "." ? "," : ".";
  let rest = text.replace(/\s+/g, "").replace(/^([+-]?)R\$/i, "$1");

  let negative = false;
  if (rest.startsWith("-") || rest.startsWith("+")) {
    negative = rest.startsWith("-");
    rest = rest.slice(1);
  }
  if (negative && !options.allowNegative) return INVALID;

  const parts = rest.split(options.decimalSeparator);
  if (parts.length > 2) return INVALID;
  const [whole = "", fraction = ""] = parts;

  const wholeDigits = whole.replaceAll(thousands, "");
  if (!/^\d*$/.test(wholeDigits) || !/^\d*$/.test(fraction)) return INVALID;
  if (wholeDigits === "" && fraction === "") return INVALID;

  let total = BigInt(wholeDigits || "0") * 100n + BigInt(fraction.slice(0, 2).padEnd(2, "0"));
  const third = fraction.charAt(2);
  if (third !== "" && third >= "5") total += 1n;

  if (total > BigInt(Number.MAX_SAFE_INTEGER)) return INVALID;
  const value = Number(total);
  return ok(negative && value !== 0 ? -value : value);
}
