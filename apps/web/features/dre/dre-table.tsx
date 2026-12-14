import type { DreLine, DreReport } from "@app/core/contracts";
import { formatCents, formatPermille } from "@/lib/format";

const ARROW = { up: "▲", down: "▼", flat: "–" } as const;
const DIRECTION_WORD = { up: "aumento", down: "queda", flat: "sem variação" } as const;

/** Só formata a variação que o servidor calculou. */
function changeText(line: DreLine): string {
  const { direction, changePermille } = line.change;
  if (direction === null) return "—";
  if (changePermille === null) return `${ARROW[direction]} ${DIRECTION_WORD[direction]}`;
  return `${ARROW[direction]} ${formatPermille(Math.abs(changePermille))}`;
}

function previousText(line: DreLine): string {
  return line.previousAmountCents === null ? "—" : formatCents(line.previousAmountCents);
}

/** Linhas na ordem do servidor, cada sublinha logo depois do pai. Não soma nem reordena. */
function flatten(lines: readonly DreLine[]): readonly DreLine[] {
  return lines.flatMap((line) => [line, ...(line.children ?? [])]);
}

function labelClass(line: DreLine): string {
  const indent = line.level === 1 ? "pl-6" : "";
  const weight = line.kind === "subtotal" ? "font-semibold" : "";
  const tone = line.kind === "informative" ? "text-muted-foreground" : "";
  return [indent, weight, tone].filter(Boolean).join(" ");
}

function InformativeTag({ line }: { line: DreLine }) {
  if (line.kind !== "informative") return null;
  return <span className="ml-2 rounded border px-1 text-xs">informativo</span>;
}

/**
 * Tabela no computador e cartões no celular (sem rolagem horizontal). Os dois mostram o mesmo
 * dado do servidor; a classe `md:` decide qual aparece.
 */
export function DreTable({ report }: { report: DreReport }) {
  const lines = flatten(report.lines);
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
            {lines.map((line) => (
              <tr key={`${line.level}-${line.key}`} className="border-b last:border-0">
                <th scope="row" className={`py-2 text-left font-normal ${labelClass(line)}`}>
                  {line.label}
                  <InformativeTag line={line} />
                </th>
                <td className="py-2 text-right tabular-nums">{formatCents(line.amountCents)}</td>
                <td className="py-2 text-right tabular-nums">
                  {formatPermille(line.revenueSharePermille)}
                </td>
                <td className="py-2 text-right tabular-nums">{previousText(line)}</td>
                <td className="py-2 text-right">{changeText(line)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="flex flex-col gap-2 md:hidden" aria-label="Linhas da DRE">
        {lines.map((line) => (
          <li
            key={`${line.level}-${line.key}`}
            className={`flex min-w-0 flex-col gap-1 rounded-lg border p-3 text-sm ${line.level === 1 ? "ml-4" : ""}`}
          >
            <span className={`min-w-0 break-words ${labelClass(line)}`}>
              {line.label}
              <InformativeTag line={line} />
            </span>
            <span className="text-base font-semibold tabular-nums">
              {formatCents(line.amountCents)}
            </span>
            <span className="text-xs text-muted-foreground">
              {formatPermille(line.revenueSharePermille)} da receita · mês anterior{" "}
              {previousText(line)} · {changeText(line)}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
