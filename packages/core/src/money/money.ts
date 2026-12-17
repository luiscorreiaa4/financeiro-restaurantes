import type { DomainError } from "../errors/domain-errors";
import { fail } from "../errors/domain-errors";
import type { Result } from "../errors/result";
import { ok } from "../errors/result";

declare const moneyBrand: unique symbol;

/**
 * Dinheiro em centavos: inteiro seguro, nunca negativo. Nunca float.
 * Só se cria por `money()`, que valida.
 */
export type Money = number & { readonly [moneyBrand]: "Money" };

export const ZERO = 0 as Money;

/**
 * Teto de negócio do valor de um lançamento: R$ 100 milhões, em centavos (F3c-3, decisão do
 * Luís e do Matheus em 16/11/2026). Vale para o painel e para o canal; o teto técnico do
 * dinheiro segue sendo o inteiro seguro (somas e totais não passam por este teto).
 */
export const MAX_ENTRY_CENTS = 10_000_000_000;

export function money(
  cents: number,
): Result<Money, Extract<DomainError, { code: "InvalidAmount" }>> {
  if (!Number.isSafeInteger(cents) || cents < 0) return fail("InvalidAmount", { value: cents });
  return ok(cents as Money);
}

export function add(
  a: Money,
  b: Money,
): Result<Money, Extract<DomainError, { code: "MoneyOverflow" }>> {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) return fail("MoneyOverflow");
  return ok(sum as Money);
}

/** Resultado negativo é rejeitado (dinheiro não é negativo neste domínio). */
export function subtract(
  a: Money,
  b: Money,
): Result<Money, Extract<DomainError, { code: "InvalidAmount" }>> {
  return money(a - b);
}

/**
 * Multiplica por pontos-base (320 = 3,20%) com aritmética inteira (bigint) e
 * arredondamento **meio para cima** (half-up): 0,5 centavo sobe para 1.
 * Como o dinheiro nunca é negativo, não há ambiguidade de sinal.
 */
export function mulBasisPoints(
  amount: Money,
  basisPoints: number,
): Result<Money, Extract<DomainError, { code: "InvalidFeeRate" | "MoneyOverflow" }>> {
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0) {
    return fail("InvalidFeeRate", { value: basisPoints });
  }
  const scaled = BigInt(amount) * BigInt(basisPoints);
  const rounded = (scaled + 5000n) / 10000n;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) return fail("MoneyOverflow");
  return ok(Number(rounded) as Money);
}

/** "R$ 1.234,56". Só na borda; feito com bigint para não depender de float. */
export function formatBRL(amount: Money): string {
  const cents = BigInt(amount);
  const reais = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const rest = (cents % 100n).toString().padStart(2, "0");
  return `R$ ${reais},${rest}`;
}

const USD_INPUT = /^(?:US\$|\$)?\s*(\d[\d.]*)(?:,(\d+))?$/i;
const USD_INPUT_DOT_DECIMAL = /^(?:US\$|\$)?\s*(\d+)(?:\.(\d+))?$/i;

/**
 * Lê o que a equipe digita num limite de custo em dólar ("5", "2,50", "0,015", "US$ 1.234,56") e
 * devolve micro-dólar inteiro, só com texto e bigint (nunca float). Com vírgula, o ponto é milhar;
 * sem vírgula, um ponto só é o separador decimal ("0.015"). No máximo 6 casas; nunca negativo.
 */
export function parseUsdMicrosInput(
  text: string,
): Result<number, Extract<DomainError, { code: "InvalidAmount" }>> {
  const typed = text.trim();
  const invalid = () => fail("InvalidAmount", { value: Number.NaN });
  let whole: string;
  let fraction = "";
  if (typed.includes(",")) {
    const match = USD_INPUT.exec(typed);
    if (match === null) return invalid();
    whole = (match[1] as string).replaceAll(".", "");
    fraction = match[2] ?? "";
  } else if (typed.split(".").length > 2) {
    const match = USD_INPUT.exec(typed);
    if (match === null) return invalid();
    whole = (match[1] as string).replaceAll(".", "");
  } else {
    const match = USD_INPUT_DOT_DECIMAL.exec(typed);
    if (match === null) return invalid();
    whole = match[1] as string;
    fraction = match[2] ?? "";
  }
  if (whole === "" || fraction.length > 6) return invalid();
  const micros = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return invalid();
  return ok(Number(micros));
}

/** "US$ 0,0150": custo de IA em micro-dólar inteiro (1 US$ = 1.000.000), meio para cima. */
export function formatUsdMicros(micros: number, decimals: 2 | 4): string {
  if (!Number.isSafeInteger(micros) || micros < 0) {
    throw new RangeError("micro-dólares devem ser inteiro seguro e não negativo");
  }
  const step = 10n ** BigInt(6 - decimals);
  const scale = 10n ** BigInt(decimals);
  const units = (BigInt(micros) + step / 2n) / step;
  const whole = (units / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const fraction = (units % scale).toString().padStart(decimals, "0");
  return `US$ ${whole},${fraction}`;
}
