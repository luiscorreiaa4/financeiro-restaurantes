// Tipos do que fake-subscription-contract.test.ts usa (o tsconfig do web não tem allowJs).
import type { PlanCatalog, QuoteInput } from "@app/core";

/** Catálogo simulado, com preços e tetos. */
export const FAKE_CATALOG: PlanCatalog;
/** Catálogo sem preço nem teto, como o de produção hoje (P03). */
export const EMPTY_CATALOG: PlanCatalog;

/** Mesma forma do resultado de `quotePlan`. */
export function fakeQuote(input: QuoteInput, catalog: PlanCatalog): unknown;

/** Vínculos das personas novas em empresas sem unidade ativa. */
export const OWNED_IDS: {
  readonly orion: string;
  readonly cedro: string;
  readonly orionOfSession: string;
};

/** Vínculo da persona com uma empresa em que há unidade ativa. */
export function membershipIdFor(tenantId: string): string;
