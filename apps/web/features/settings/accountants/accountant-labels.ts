import type { AccountantItem } from "@app/core/contracts";
import { ApiError } from "@/lib/api/client";

export const ACCOUNTANT_STATUS_LABELS: Record<AccountantItem["status"], string> = {
  invited: "Convidado",
  active: "Ativo",
  deactivated: "Revogado",
};

/** Texto do aviso (RF36.CA03, DD-04): o dono só envia depois de confirmar. */
export const PAYROLL_NOTICE =
  "Este acesso inclui folha de pagamento: o contador verá salários e encargos de todas as unidades.";
export const PAYROLL_NOTICE_CHECKBOX = "Entendi e quero convidar";

const ERRORS: Record<string, string> = {
  already_member: "Este e-mail já tem acesso a esta empresa",
  payroll_notice_required: "Marque a confirmação do aviso de folha de pagamento.",
  validation: "Confira o nome: de 2 a 120 caracteres.",
  invalid_request: "Confira o nome e o e-mail.",
  account_read_only: "Conta somente leitura: não é possível alterar o acesso.",
  not_found: "Este acesso não existe mais. Recarregue a página.",
};

export function accountantError(error: unknown): string {
  const body =
    error instanceof ApiError ? (error.body as { code?: string } | undefined) : undefined;
  return (body?.code && ERRORS[body.code]) || "Não foi possível concluir. Tente de novo.";
}

const instantDate = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

/** Instante da API como `dd/MM/aaaa`; sem data (dado antigo) mostra "—". */
export function formatInstantDate(instant: string | null): string {
  return instant === null ? "—" : instantDate.format(new Date(instant));
}
