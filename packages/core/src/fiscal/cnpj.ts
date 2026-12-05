import { normalizeCnpj } from "../registry/unit";

/**
 * CNPJ para comparação (sem máscara, maiúsculas; cobre o alfanumérico); vazio ou ausente vira
 * nulo. Usa o `normalizeCnpj` do cadastro de unidades.
 */
export function comparableCnpj(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = normalizeCnpj(value);
  return normalized === "" ? null : normalized;
}
