import type { EstimatedTax } from "@app/core/contracts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatCents, formatPermille } from "@/lib/format";
import { issueText, rbt12SourceTexts } from "@/lib/tax-estimate-text";

/**
 * Cartão "Imposto estimado" (RF27.R9, RF39.R6, R7). Só existe se o servidor mandou a chave
 * `estimatedTax` (opção ligada); mostra o valor e o percentual que ele calculou, o aviso fixo e,
 * quando algum mês ficou sem estimativa, o motivo: nunca um zero no lugar do total.
 */
export function EstimatedTaxCard({ estimate }: { estimate: EstimatedTax }) {
  const sources = rbt12SourceTexts(estimate);
  return (
    <Card role="group" aria-label="Imposto estimado" size="sm">
      <CardHeader>
        <CardTitle className="text-sm font-medium text-muted-foreground">
          Imposto estimado
        </CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-1">
        <p className="text-2xl font-semibold break-words">
          {estimate.amountCents === null ? "—" : formatCents(estimate.amountCents)}
        </p>
        {estimate.revenueSharePermille !== null && (
          <p className="text-xs text-muted-foreground">
            {formatPermille(estimate.revenueSharePermille)} da receita
          </p>
        )}
        {estimate.issues.map((issue) => (
          <p key={`${issue.month}-${issue.reason}`} className="text-xs text-destructive">
            {issueText(issue)}
          </p>
        ))}
        {sources.map((text) => (
          <p key={text} className="text-xs text-muted-foreground">
            {text}
          </p>
        ))}
        <p className="text-xs text-muted-foreground">{estimate.disclaimer}</p>
      </CardContent>
    </Card>
  );
}
