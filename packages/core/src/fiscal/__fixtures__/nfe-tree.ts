/**
 * Árvores no formato que o `fast-xml-parser` entrega: tudo texto, sem prefixo de namespace,
 * atributos com "@_", `det`, `dup` e `detPag` sempre em lista. Dados sintéticos.
 */
export type Tree = Record<string, unknown>;

/** Chave de 44 dígitos com dígito verificador válido (módulo 11, pesos 2 a 9). */
export function makeAccessKey(first43: string): string {
  let weight = 2;
  let sum = 0;
  for (let index = first43.length - 1; index >= 0; index--) {
    sum += Number(first43[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return first43 + String(remainder < 2 ? 0 : 11 - remainder);
}

export const ISSUER_CNPJ = "11222333000181";
export const RECIPIENT_CNPJ = "45997418000153";
/** Chave coerente com o conteúdo: UF 35, 2612, CNPJ do emitente, modelo, série, número. */
export function keyFor(model: string, issuerCnpj: string): string {
  return makeAccessKey(`352612${issuerCnpj.replace(/\D/g, "")}${model}001000000123100000123`);
}

export const VALID_KEY = keyFor("55", ISSUER_CNPJ);

export interface DetOptions {
  readonly name: string;
  readonly ncm?: string;
  readonly qty?: string;
  readonly unit?: string;
  readonly vProd: string;
  readonly vDesc?: string;
  readonly vFrete?: string;
  readonly vIPI?: string;
  readonly vICMSST?: string;
}

export function det(options: DetOptions): Tree {
  const prod: Tree = {
    xProd: options.name,
    NCM: options.ncm ?? "02013000",
    qCom: options.qty ?? "2.0000",
    uCom: options.unit ?? "KG",
    vProd: options.vProd,
  };
  if (options.vDesc !== undefined) prod.vDesc = options.vDesc;
  if (options.vFrete !== undefined) prod.vFrete = options.vFrete;
  const imposto: Tree = {};
  if (options.vIPI !== undefined) imposto.IPI = { IPITrib: { vIPI: options.vIPI } };
  if (options.vICMSST !== undefined) imposto.ICMS = { ICMS10: { vICMSST: options.vICMSST } };
  return { prod, imposto };
}

export interface TreeOptions {
  readonly key?: string;
  readonly model?: string;
  readonly dhEmi?: string;
  readonly tpNF?: string;
  readonly finNFe?: string;
  readonly issuerCnpj?: string;
  readonly issuerName?: string;
  readonly dest?: Tree | null;
  readonly dets?: readonly Tree[];
  readonly vNF?: string;
  readonly dups?: readonly Tree[];
  readonly tPags?: readonly string[];
  readonly cStat?: string | null;
}

export function nfeTree(options: TreeOptions = {}): Tree {
  const dets = options.dets ?? [
    det({ name: "Contrafile", vProd: "100.00" }),
    det({ name: "Alcatra", vProd: "50.50", vFrete: "5.00", vDesc: "0.50" }),
    det({ name: "Refrigerante", vProd: "20.00", ncm: "22021000" }),
  ];
  const dest =
    options.dest === undefined ? { CNPJ: RECIPIENT_CNPJ, xNome: "Restaurante" } : options.dest;
  const infNFe: Tree = {
    "@_Id": `NFe${options.key ?? keyFor(options.model ?? "55", options.issuerCnpj ?? ISSUER_CNPJ)}`,
    ide: {
      mod: options.model ?? "55",
      dhEmi: options.dhEmi ?? "2026-12-01T10:30:00-03:00",
      tpNF: options.tpNF ?? "1",
      finNFe: options.finNFe ?? "1",
    },
    emit: {
      CNPJ: options.issuerCnpj ?? ISSUER_CNPJ,
      xNome: options.issuerName ?? "Frigorífico Boi Bom",
    },
    det: dets,
    total: { ICMSTot: { vNF: options.vNF ?? "175.00" } },
  };
  if (dest !== null) infNFe.dest = dest;
  if (options.dups) infNFe.cobr = { dup: options.dups };
  if (options.tPags) infNFe.pag = { detPag: options.tPags.map((tPag) => ({ tPag })) };
  const nfe: Tree = { NFe: { infNFe } };
  if (options.cStat !== null) {
    nfe.protNFe = { infProt: { cStat: options.cStat ?? "100" } };
  }
  return { nfeProc: nfe };
}
