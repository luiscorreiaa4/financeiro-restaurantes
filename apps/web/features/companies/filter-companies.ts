import { normalizeCnpj } from "@app/core";
import type { FullMe } from "@/lib/api/me-contract";

type Companies = FullMe["companies"];

function plain(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Busca por nome (sem acento nem caixa) ou CNPJ, com ou sem pontuação (RF36, "Pesquisa"). */
export function filterCompanies(companies: Companies, term: string): Companies {
  const text = plain(term.trim());
  if (text === "") return companies;
  const raw = normalizeCnpj(term);
  // Só vira busca por CNPJ com algum dígito: um nome como "Sul" não casa um CNPJ com letras.
  const cnpj = /\d/.test(raw) && /^[0-9A-Z]+$/.test(raw) ? raw : null;
  return companies.filter(
    (c) => plain(c.name).includes(text) || (cnpj !== null && c.cnpj?.includes(cnpj) === true),
  );
}

/** A lista de empresas é a tela inicial de quem é contador em duas ou mais (RF36.R4). */
export function startsAtCompanyList(companies: Companies): boolean {
  return companies.filter((c) => c.role === "accountant").length >= 2;
}
