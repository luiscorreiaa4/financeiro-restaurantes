// DRE gerencial do mês (F12, RF28). Dinheiro em centavos inteiros; contas em BigInt
// e percentual em permille, com as mesmas funções dos indicadores do dashboard, para
// que o Resultado Operacional bata com o do dashboard por construção (RF28.CA01).

import {
  DRE_RESTRICTED_DEDUCTION_LABEL,
  DRE_RESTRICTED_PAYROLL_LABEL,
  type DreDetail,
  type DreLine,
  type DreReport,
} from "../contracts/reports";
import { changeOf, dreGroupLabel, ratioPermille } from "./indicators";

export type { DreDetail };

/**
 * [PROVISÓRIO – DD-52] Quantos meses anteriores seguidos uma categoria precisa ter
 * lançamento para entrar na lista de recorrentes sem lançamento no mês (RF28.R2).
 */
export const RECURRING_LOOKBACK_MONTHS = 3;

export interface DreBucket {
  key: string;
  label: string;
  amountCents: number;
  children?: readonly { key: string; label: string; amountCents: number }[];
}

export interface DreSums {
  /** key = sales_channel_id | "none". */
  revenueByChannel: readonly DreBucket[];
  feesCents: number;
  /** Por categoria; a chave "restricted_deduction" não leva nome. */
  deductions: readonly DreBucket[];
  /** key = dre_group | "restricted" | "uncategorized" | "other". */
  operating: readonly DreBucket[];
  investmentsCents: number;
}

export interface BuildDreInput {
  month: string;
  detail: DreDetail;
  current: DreSums;
  previous: DreSums | null;
  recurringMissing: readonly { label: string; restricted: boolean }[];
}

const RESTRICTED_LABEL = DRE_RESTRICTED_PAYROLL_LABEL;
const RESTRICTED_DEDUCTION_LABEL = DRE_RESTRICTED_DEDUCTION_LABEL;
const FEES_LABEL = "Taxas sobre as vendas";
const NO_CHANNEL_LABEL = "Sem canal";
const UNCATEGORIZED_LABEL = "Sem categoria";

// Ordem fixa dos grupos (RF28.R2). O balde restrito entra no lugar de Pessoal. O adaptador do
// banco usa a mesma lista para decidir o que é "other".
export const DRE_OPERATING_GROUPS = [
  "cmv",
  "pessoal",
  "ocupacao",
  "utilidades",
  "operacionais",
  "marketing",
  "financeiras",
] as const;
const GROUP_ORDER = DRE_OPERATING_GROUPS;
const KNOWN_OPERATING = new Set<string>([...GROUP_ORDER, "restricted", "uncategorized", "other"]);

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function add(...values: readonly number[]): number {
  const total = values.reduce((acc, value) => acc + BigInt(value), 0n);
  if (total > MAX_SAFE || total < -MAX_SAFE) {
    throw new RangeError("Resultado fora do intervalo de inteiros seguros");
  }
  return Number(total);
}

function negate(value: number): number {
  return value === 0 ? 0 : -value;
}

interface Child {
  key: string;
  label: string;
  amountCents: number;
}

interface Group {
  amountCents: number;
  children: Child[];
}

interface Computed {
  grossCents: number;
  channels: Child[];
  deductionsCents: number;
  deductionChildren: Child[];
  feesCents: number;
  groups: Map<string, Group>;
  operatingCents: number;
  netCents: number;
  grossProfitCents: number;
  resultCents: number;
  investmentsCents: number;
}

function mergeChildren(target: Child[], extra: readonly Child[]): void {
  for (const child of extra) {
    const existing = target.find((item) => item.key === child.key);
    if (existing) existing.amountCents = add(existing.amountCents, child.amountCents);
    else target.push({ ...child });
  }
}

/**
 * `foldPayroll`: com o balde restrito em qualquer dos dois meses, o grupo pessoal some dentro dele
 * nos dois (falha fechado: nem a linha nem os nomes de pessoal saem).
 */
function compute(sums: DreSums, foldPayroll: boolean): Computed {
  const channels: Child[] = [];
  mergeChildren(
    channels,
    sums.revenueByChannel.map((bucket) => ({
      key: bucket.key,
      label: bucket.key === "none" ? NO_CHANNEL_LABEL : bucket.label,
      amountCents: bucket.amountCents,
    })),
  );
  const grossCents = add(...channels.map((child) => child.amountCents));

  const deductionChildren: Child[] = [];
  mergeChildren(
    deductionChildren,
    sums.deductions.map((bucket) => ({
      key: bucket.key,
      label: bucket.key === "restricted_deduction" ? RESTRICTED_DEDUCTION_LABEL : bucket.label,
      amountCents: bucket.amountCents,
    })),
  );
  const deductionsCents = add(
    sums.feesCents,
    ...deductionChildren.map((child) => child.amountCents),
  );

  // Grupo desconhecido vira "Outros" (mesma regra do dreGroupLabel); nada some da conta.
  const groups = new Map<string, Group>();
  for (const bucket of sums.operating) {
    const key = KNOWN_OPERATING.has(bucket.key) ? bucket.key : "other";
    const group = groups.get(key) ?? { amountCents: 0, children: [] };
    group.amountCents = add(group.amountCents, bucket.amountCents);
    mergeChildren(group.children, bucket.children ?? []);
    groups.set(key, group);
  }
  const payroll = groups.get("pessoal");
  if (foldPayroll && payroll) {
    const restricted = groups.get("restricted") ?? { amountCents: 0, children: [] };
    restricted.amountCents = add(restricted.amountCents, payroll.amountCents);
    groups.set("restricted", restricted);
    groups.delete("pessoal");
  }
  const operatingCents = add(...[...groups.values()].map((group) => group.amountCents));

  const netCents = add(grossCents, negate(deductionsCents));
  const cmvCents = groups.get("cmv")?.amountCents ?? 0;
  return {
    grossCents,
    channels,
    deductionsCents,
    deductionChildren,
    feesCents: sums.feesCents,
    groups,
    operatingCents,
    netCents,
    grossProfitCents: add(netCents, negate(cmvCents)),
    resultCents: add(netCents, negate(operatingCents)),
    investmentsCents: sums.investmentsCents,
  };
}

interface LineSpec {
  key: string;
  label: string;
  kind: DreLine["kind"];
  amount: number;
  previous: number | null;
  children?: DreLine[] | undefined;
}

export function buildDre(input: BuildDreInput): DreReport {
  const hasRestricted = (sums: DreSums | null) =>
    sums?.operating.some((bucket) => bucket.key === "restricted") ?? false;
  const foldPayroll = hasRestricted(input.current) || hasRestricted(input.previous);
  const current = compute(input.current, foldPayroll);
  const previous = input.previous ? compute(input.previous, foldPayroll) : null;
  const gross = current.grossCents;

  function metrics(amount: number, previousAmount: number | null) {
    return {
      amountCents: amount,
      revenueSharePermille: ratioPermille(amount, gross),
      previousAmountCents: previousAmount,
      change: changeOf(amount, previousAmount, "money"),
    };
  }

  function childLines(children: readonly Child[], previousChildren: readonly Child[] | undefined) {
    // União das chaves: filho que só existia no mês anterior aparece com 0, para a soma bater com o pai.
    const onlyPrevious = (previousChildren ?? [])
      .filter((item) => !children.some((child) => child.key === item.key))
      .map((item) => ({ ...item, amountCents: 0 }));
    return [...children, ...onlyPrevious].map<DreLine>((child) => {
      const previousAmount = previousChildren
        ? (previousChildren.find((item) => item.key === child.key)?.amountCents ?? 0)
        : null;
      return {
        key: child.key,
        label: child.label,
        kind: child.key === "restricted_deduction" ? "restricted" : "line",
        level: 1,
        ...metrics(child.amountCents, previousAmount),
      };
    });
  }

  function line(spec: LineSpec): DreLine {
    const result: DreLine = {
      key: spec.key,
      label: spec.label,
      kind: spec.kind,
      level: 0,
      ...metrics(spec.amount, spec.previous),
    };
    if (spec.children) result.children = spec.children;
    return result;
  }

  const lines: DreLine[] = [];

  lines.push(
    line({
      key: "revenue",
      label: dreGroupLabel("receita_bruta"),
      kind: "line",
      amount: gross,
      previous: previous ? previous.grossCents : null,
      children: childLines(current.channels, previous?.channels),
    }),
  );

  const feesChildren: Child[] =
    current.feesCents !== 0 || (previous?.feesCents ?? 0) !== 0
      ? [{ key: "fees", label: FEES_LABEL, amountCents: current.feesCents }]
      : [];
  const previousDeductionChildren = previous
    ? [
        { key: "fees", label: FEES_LABEL, amountCents: previous.feesCents },
        ...previous.deductionChildren,
      ]
    : undefined;
  lines.push(
    line({
      key: "deductions",
      label: dreGroupLabel("deducoes"),
      kind: "line",
      amount: current.deductionsCents,
      previous: previous ? previous.deductionsCents : null,
      children: childLines(
        [...feesChildren, ...current.deductionChildren],
        previousDeductionChildren,
      ),
    }),
  );

  lines.push(
    line({
      key: "net_revenue",
      label: "Receita líquida",
      kind: "subtotal",
      amount: current.netCents,
      previous: previous ? previous.netCents : null,
    }),
  );

  function groupLine(key: string, label: string, kind: DreLine["kind"]): DreLine {
    const group = current.groups.get(key);
    const previousGroup = previous?.groups.get(key);
    const withChildren = input.detail === "categories" && kind !== "restricted" && group;
    return line({
      key,
      label,
      kind,
      amount: group?.amountCents ?? 0,
      previous: previous ? (previousGroup?.amountCents ?? 0) : null,
      children: withChildren
        ? childLines(group.children, previous ? (previousGroup?.children ?? []) : undefined)
        : undefined,
    });
  }

  function hasValue(key: string): boolean {
    return (
      (current.groups.get(key)?.amountCents ?? 0) !== 0 ||
      (previous?.groups.get(key)?.amountCents ?? 0) !== 0
    );
  }

  for (const key of GROUP_ORDER) {
    if (key === "pessoal") {
      if (foldPayroll) {
        lines.push(groupLine("restricted", RESTRICTED_LABEL, "restricted"));
        continue;
      }
    }
    lines.push(groupLine(key, dreGroupLabel(key), "line"));
    if (key === "cmv") {
      lines.push(
        line({
          key: "gross_profit",
          label: "Lucro bruto",
          kind: "subtotal",
          amount: current.grossProfitCents,
          previous: previous ? previous.grossProfitCents : null,
        }),
      );
    }
  }

  if (hasValue("other")) lines.push(groupLine("other", dreGroupLabel("other"), "line"));
  if (hasValue("uncategorized")) {
    lines.push(groupLine("uncategorized", UNCATEGORIZED_LABEL, "line"));
  }

  lines.push(
    line({
      key: "result",
      label: "Resultado operacional",
      kind: "subtotal",
      amount: current.resultCents,
      previous: previous ? previous.resultCents : null,
    }),
    line({
      key: "investments",
      label: "Investimentos do mês",
      kind: "informative",
      amount: current.investmentsCents,
      previous: previous ? previous.investmentsCents : null,
    }),
  );

  // Equivale ao entryCount === 0 do dashboard: todo lançamento cai em algum balde.
  const isEmpty =
    gross === 0 &&
    current.deductionsCents === 0 &&
    current.operatingCents === 0 &&
    current.investmentsCents === 0;

  return {
    month: input.month,
    detail: input.detail,
    isEmpty,
    lines,
    recurringMissing: recurringMissing(input.recurringMissing),
  };
}

/** Categorias restritas viram uma entrada só, sem nome (DD-41). */
function recurringMissing(
  items: readonly { label: string; restricted: boolean }[],
): DreReport["recurringMissing"] {
  const open = items.filter((item) => !item.restricted).map((item) => ({ ...item }));
  return items.some((item) => item.restricted)
    ? [...open, { label: RESTRICTED_LABEL, restricted: true }]
    : open;
}
