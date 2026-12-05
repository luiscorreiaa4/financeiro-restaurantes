import type { BusinessDate } from "../entry/business-date";
import { isBusinessDate } from "../entry/business-date";
import { err, ok, type Result } from "../errors/result";
import { type AccessKey, isValidAccessKey } from "../media/nfce";
import { decimalTextToCents } from "../money/decimal-text";
import { comparableCnpj } from "./cnpj";

export interface NfeItem {
  readonly description: string;
  readonly ncm: string | null;
  /** Quantidade comercial como texto do XML (nunca vira número aqui). */
  readonly quantity: string;
  readonly unit: string;
  /** vProd - vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST + vFCPST. */
  readonly valueCents: number;
}

export interface NfeInstallment {
  readonly number: string;
  readonly dueOn: BusinessDate;
  readonly amountCents: number;
}

export interface NfeDocument {
  readonly accessKey: AccessKey;
  readonly model: "55" | "65";
  readonly issuedOn: BusinessDate;
  readonly issuer: { readonly cnpj: string; readonly name: string };
  readonly recipient: { readonly cnpj: string } | { readonly cpf: string } | null;
  readonly items: readonly NfeItem[];
  readonly totalCents: number;
  readonly installments: readonly NfeInstallment[];
  /** tPag de cada detPag, na ordem do XML. */
  readonly paymentTypes: readonly string[];
  /** cStat do protocolo de autorização, ou nulo quando o XML não traz protocolo. */
  readonly protocolStatus: string | null;
  /** tpNF: 1 = saída. */
  readonly operation: string;
  /** finNFe: 1 = normal. */
  readonly purpose: string;
}

/** Máximo de itens (`det`) do leiaute da NF-e. */
const MAX_ITEMS = 990;
/** Tamanho dos campos do leiaute que vão para a IA e para o banco: o excedente é cortado. */
const MAX_DESCRIPTION = 120;
const MAX_ISSUER_NAME = 60;

export type NfeReadError =
  | "not_nfe"
  | "invalid_access_key"
  | "invalid_amount"
  | "no_items"
  | "too_many_items";

type Fail = { readonly code: NfeReadError };
const fail = (code: NfeReadError) => err<Fail>({ code });

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const child = (node: unknown, key: string): unknown => (isNode(node) ? node[key] : undefined);

const path = (node: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((current, key) => child(current, key), node);

/** Texto de uma folha, aparado; nulo se ausente, vazio ou não for texto. */
function text(node: unknown, ...keys: string[]): string | null {
  const value = path(node, ...keys);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** Lista mesmo quando o leitor entregou um objeto só (nó que apareceu uma vez). */
function list(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Valor do XML (ponto decimal) em centavos, só por texto. Vírgula e sinal são recusados. */
function cents(value: string): number | null {
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const result = decimalTextToCents(value, { decimalSeparator: ".", allowNegative: false });
  return result.ok ? result.value : null;
}

/** Campo opcional de valor: ausente = 0; presente e ruim = nulo. */
function optionalCents(value: string | null): number | null {
  return value === null ? 0 : cents(value);
}

function itemValue(det: unknown): number | null {
  const vProd = text(det, "prod", "vProd");
  if (vProd === null) return null;
  const icms = path(det, "imposto", "ICMS");
  const icmsGroup = isNode(icms) ? Object.values(icms).find(isNode) : undefined;
  const plus = [
    text(det, "prod", "vFrete"),
    text(det, "prod", "vSeg"),
    text(det, "prod", "vOutro"),
    text(det, "imposto", "IPI", "IPITrib", "vIPI"),
    text(icmsGroup, "vICMSST"),
    text(icmsGroup, "vFCPST"),
  ];
  const base = cents(vProd);
  const discount = optionalCents(text(det, "prod", "vDesc"));
  if (base === null || discount === null) return null;
  let total = base - discount;
  for (const raw of plus) {
    const value = optionalCents(raw);
    if (value === null) return null;
    total += value;
  }
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * Lê a árvore que o leitor de XML entrega (tudo texto, sem namespace, atributos com "@_").
 * Não confia em nada: o que faltar ou vier fora de formato vira erro nomeado, nunca exceção.
 * Valor é sempre texto → centavos (`decimalTextToCents`), nunca `Number` (RNF13). Emitente com
 * CPF (produtor rural) conta como `not_nfe` por ora: o fornecedor é identificado por CNPJ.
 */
export function readNfe(tree: unknown): Result<NfeDocument, Fail> {
  const nfe = path(tree, "nfeProc") ?? tree;
  const infNFe = path(nfe, "NFe", "infNFe");
  if (!isNode(infNFe)) return fail("not_nfe");

  const rawId = text(infNFe, "@_Id");
  const key = rawId === null ? "" : rawId.replace(/^NFe/, "");
  if (!isValidAccessKey(key)) return fail("invalid_access_key");

  const model = text(infNFe, "ide", "mod");
  if (model !== "55" && model !== "65") return fail("not_nfe");

  const issuedRaw = (text(infNFe, "ide", "dhEmi") ?? text(infNFe, "ide", "dEmi") ?? "").slice(
    0,
    10,
  );
  if (!isBusinessDate(issuedRaw)) return fail("not_nfe");

  const issuerCnpj = comparableCnpj(text(infNFe, "emit", "CNPJ"));
  const issuerName = text(infNFe, "emit", "xNome");
  if (issuerCnpj === null || issuerName === null) return fail("not_nfe");

  // A chave carrega o modelo (posições 21-22) e o CNPJ do emitente (7-20): se não batem com o
  // conteúdo, o XML foi montado ou adulterado. Não confere o dígito verificador do CNPJ.
  if (key.slice(20, 22) !== model || key.slice(6, 20) !== issuerCnpj) {
    return fail("invalid_access_key");
  }

  const destCnpj = comparableCnpj(text(infNFe, "dest", "CNPJ"));
  const destCpf = text(infNFe, "dest", "CPF");
  const recipient =
    destCnpj !== null ? { cnpj: destCnpj } : destCpf !== null ? { cpf: destCpf } : null;

  const dets = list(infNFe.det);
  if (dets.length === 0) return fail("no_items");
  if (dets.length > MAX_ITEMS) return fail("too_many_items");
  const items: NfeItem[] = [];
  for (const det of dets) {
    const description = text(det, "prod", "xProd")?.slice(0, MAX_DESCRIPTION)?.trim() ?? null;
    if (description === null) return fail("not_nfe");
    const valueCents = itemValue(det);
    if (valueCents === null) return fail("invalid_amount");
    items.push({
      description,
      ncm: text(det, "prod", "NCM"),
      quantity: text(det, "prod", "qCom") ?? "",
      unit: text(det, "prod", "uCom") ?? "",
      valueCents,
    });
  }

  const vNF = text(infNFe, "total", "ICMSTot", "vNF");
  const totalCents = vNF === null ? null : cents(vNF);
  // Nota de valor zero (ou só de itens zerados) não gera lançamento nenhum.
  if (totalCents === null || totalCents === 0) return fail("invalid_amount");
  if (items.every((item) => item.valueCents === 0)) return fail("invalid_amount");

  const installments: NfeInstallment[] = [];
  for (const [index, dup] of list(path(infNFe, "cobr", "dup")).entries()) {
    const dueOn = text(dup, "dVenc") ?? "";
    const vDup = text(dup, "vDup");
    const amountCents = vDup === null ? null : cents(vDup);
    if (amountCents === null || !isBusinessDate(dueOn)) return fail("invalid_amount");
    installments.push({ number: text(dup, "nDup") ?? String(index + 1), dueOn, amountCents });
  }

  const paymentTypes = list(path(infNFe, "pag", "detPag"))
    .map((detPag) => text(detPag, "tPag"))
    .filter((type): type is string => type !== null);

  return ok({
    accessKey: key,
    model,
    issuedOn: issuedRaw,
    issuer: { cnpj: issuerCnpj, name: issuerName.slice(0, MAX_ISSUER_NAME).trim() },
    recipient,
    items,
    totalCents,
    installments,
    paymentTypes,
    protocolStatus: text(nfe, "protNFe", "infProt", "cStat"),
    operation: text(infNFe, "ide", "tpNF") ?? "",
    purpose: text(infNFe, "ide", "finNFe") ?? "",
  });
}
