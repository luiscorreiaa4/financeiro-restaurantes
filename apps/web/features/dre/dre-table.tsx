import type { DreLine, DreReport, EstimatedTax } from "@app/core/contracts";
import { formatCents, formatPermille } from "@/lib/format";
import { issueText, rbt12SourceTexts } from "@/lib/tax-estimate-text";

const ARROW = { up: "▲", down: "▼", flat: "–" } as const;
const DIRECTION_WORD = { up: "aumento", down: "queda", flat: "sem variação" } as const;

/** Linha pronta para exibir: texto já formatado (a tela só formata o que o servidor mandou). */
type Row = {
  key: string;
  label: string;
  kind: DreLine["kind"];
  level: 0 | 1;
  amount: string;
  share: string;
  previous: string;
  change: string;
};

/** Só formata a variação que o servidor calculou. */
function changeText(line: DreLine): string {
  const { direction, changePermille } = line.change;
  if (direction === null) return "—";
  if (changePermille === null) return `${ARROW[direction]} ${DIRECTION_WORD[direction]}`;
  return `${ARROW[direction]} ${formatPermille(Math.abs(changePermille))}`;
}

function rowOf(line: DreLine): Row {
  return {
    key: line.key,
    label: line.label,
    kind: line.kind,
    level: line.level,
    amount: formatCents(line.amountCents),
    share: formatPermille(line.revenueSharePermille),
    previous: line.previousAmountCents === null ? "—" : formatCents(line.previousAmountCents),
    change: changeText(line),
  };
}

const ESTIMATED_TAX_LABEL = "Impostos sobre faturamento (estimado)";

/**
 * Linhas do imposto estimado (RF39.R6): informativa, fora da soma, com os componentes do mês como
 * sublinhas. Total nulo (mês sem regra ou sem parâmetro) mostra traço, nunca zero.
 */
function estimateRows(estimate: EstimatedTax): readonly Row[] {
  const rows: Row[] = [
    {
      key: "estimated_tax",
      label: ESTIMATED_TAX_LABEL,
      kind: "informative",
      level: 0,
      amount: estimate.amountCents === null ? "—" : formatCents(estimate.amountCents),
      share: formatPermille(estimate.revenueSharePermille),
      previous: "—",
      change: "—",
    },
  ];
  // A DRE é de um mês só: os componentes são os desse mês.
  for (const component of estimate.months[0]?.components ?? []) {
    rows.push({
      key: `estimated_tax_${component.label}`,
      label: component.label,
      kind: "informative",
      level: 1,
      amount: formatCents(component.amountCents),
      share: "—",
      previous: "—",
      change: "—",
    });
  }
  return rows;
}

/**
 * Linhas na ordem do servidor, cada sublinha logo depois do pai. Não soma nem reordena. O imposto
 * estimado entra logo abaixo das Deduções, antes da Receita líquida (RF28.R2, DD-52).
 */
function displayRows(report: DreReport): readonly Row[] {
  const rows: Row[] = [];
  const estimated = report.estimatedTax === undefined ? [] : estimateRows(report.estimatedTax);
  let placed = estimated.length === 0;
  for (const line of report.lines) {
    if (!placed && line.key === "net_revenue") {
      rows.push(...estimated);
      placed = true;
    }
    rows.push(rowOf(line), ...(line.children ?? []).map(rowOf));
  }
  if (!placed) rows.push(...estimated);
  return rows;
}

function labelClass(row: Row): string {
  const indent = row.level === 1 ? "pl-6" : "";
  const weight = row.kind === "subtotal" ? "font-semibold" : "";
  const tone = row.kind === "informative" ? "text-muted-foreground" : "";
  return [indent, weight, tone].filter(Boolean).join(" ");
}

function InformativeTag({ row }: { row: Row }) {
  if (row.kind !== "informative" || row.level === 1) return null;
  return <span className="ml-2 rounded border px-1 text-xs">informativo</span>;
}

/** Motivos por mês, origem do RBT12 e o aviso fixo do imposto (RF39.R7), abaixo das linhas. */
function EstimateNotes({ estimate }: { estimate: EstimatedTax }) {
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {estimate.issues.map((issue) => (
        <p key={`${issue.month}-${issue.reason}`} className="text-destructive">
          {issueText(issue)}
        </p>
      ))}
      {rbt12SourceTexts(estimate).map((text) => (
        <p key={text}>{text}</p>
      ))}
      <p>{estimate.disclaimer}</p>
    </div>
  );
}

/**
 * Tabela no computador e cartões no celular (sem rolagem horizontal). Os dois mostram o mesmo
 * dado do servidor; a classe `md:` decide qual aparece.
 */
export function DreTable({ report }: { report: DreReport }) {
  const rows = displayRows(report);
  return (
    <>
      <div className="hidden md:block">
        <table className="w-full text-sm">
          <caption className="sr-only">DRE gerencial de {report.month}</caption>
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th scope="col" className="py-2 font-medium">
                Linha
              </th>
              <th scope="col" className="py-2 text-right font-medium">
                Valor
              </th>
              <th scope="col" className="py-2 text-right font-medium">
                % da receita
              </th>
              <th scope="col" className="py-2 text-right font-medium">
                Mês anterior
              </th>
              <th scope="col" className="py-2 text-right font-medium">
                Variação
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.level}-${row.key}`} className="border-b last:border-0">
                <th scope="row" className={`py-2 text-left font-normal ${labelClass(row)}`}>
                  {row.label}
                  <InformativeTag row={row} />
                </th>
                <td className="py-2 text-right tabular-nums">{row.amount}</td>
                <td className="py-2 text-right tabular-nums">{row.share}</td>
                <td className="py-2 text-right tabular-nums">{row.previous}</td>
                <td className="py-2 text-right">{row.change}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="flex flex-col gap-2 md:hidden" aria-label="Linhas da DRE">
        {rows.map((row) => (
          <li
            key={`${row.level}-${row.key}`}
            className={`flex min-w-0 flex-col gap-1 rounded-lg border p-3 text-sm ${row.level === 1 ? "ml-4" : ""}`}
          >
            <span className={`min-w-0 break-words ${labelClass(row)}`}>
              {row.label}
              <InformativeTag row={row} />
            </span>
            <span className="text-base font-semibold tabular-nums">{row.amount}</span>
            <span className="text-xs text-muted-foreground">
              {row.share} da receita · mês anterior {row.previous} · {row.change}
            </span>
          </li>
        ))}
      </ul>
      {report.estimatedTax !== undefined && <EstimateNotes estimate={report.estimatedTax} />}
    </>
  );
}
