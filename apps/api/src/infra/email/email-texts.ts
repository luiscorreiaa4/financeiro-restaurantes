import {
  type AccountantInviteMessage,
  formatUsdMicros,
  type InternalCostAlertMessage,
} from "@app/core";

/**
 * Texto do aviso do autocadastro para quem já tem conta (F1b, RF01, RF02.R1). O link vem da
 * configuração de URL pública (`APP_URL`), nunca do corpo da requisição.
 */
export function accountExistsText(loginUrl: string): string {
  return `Você já tem conta. Entre em ${loginUrl}. Para abrir outra empresa, entre e use 'Criar outra empresa'. Se não conseguir entrar, fale com o suporte.`;
}

/** Link de recuperação de senha (RF03, DD-27). Texto fixo em pt-BR; o link é a única informação sensível. */
export function passwordResetLinkText(url: string): string {
  return `Recebemos um pedido para redefinir a senha da sua conta. Abra o link para escolher uma senha nova: ${url} . O link vale por 30 minutos e só pode ser usado uma vez. Se não foi você, ignore este e-mail: nada muda na sua conta.`;
}

const SAO_PAULO_PARTS = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** `dd/MM/yyyy HH:mm` em America/Sao_Paulo, sem depender do separador que o ICU escolhe. */
function formatSaoPaulo(at: Date): string {
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    SAO_PAULO_PARTS.formatToParts(at).find((p) => p.type === type)?.value ?? "";
  return `${part("day")}/${part("month")}/${part("year")} ${part("hour")}:${part("minute")}`;
}

/**
 * Aviso de troca de senha (RF03.Obs1). Texto fixo em pt-BR; nunca leva senha nem código.
 */
export function passwordChangedText(at: Date): string {
  return `A senha da sua conta foi alterada em ${formatSaoPaulo(at)} (horário de Brasília). Se não foi você, fale com o suporte o quanto antes.`;
}

/**
 * Aviso da troca do e-mail do dono pelo suporte (RF03.Obs3, C12). Um texto para cada endereço;
 * nenhum leva o outro endereço nem código.
 */
export function ownerEmailChangedText(kind: "email-changed-old" | "email-changed-new", at: Date) {
  const when = formatSaoPaulo(at);
  if (kind === "email-changed-old") {
    return `O e-mail de acesso da sua conta foi trocado em ${when} (horário de Brasília), a pedido seu junto ao suporte. Este endereço não entra mais na conta e todas as sessões foram encerradas. Se não foi você, fale com o suporte o quanto antes.`;
  }
  return `Este endereço passou a ser o e-mail de acesso da sua conta em ${when} (horário de Brasília), a pedido do titular junto ao suporte. Todas as sessões foram encerradas: entre de novo com este e-mail. Se não foi você, fale com o suporte o quanto antes.`;
}

/** Convite do colaborador com acesso ao painel (RF05.Obs2). O link vem da configuração (`APP_URL`). */
export function memberInviteText(tenantName: string, loginUrl: string): string {
  return `Você foi convidado(a) para acessar o painel financeiro de ${tenantName}. Entre em ${loginUrl} com este e-mail: o código de acesso chega por aqui. Se não esperava este convite, ignore a mensagem.`;
}

/**
 * Convite do contador (RF36.CA03, DD-04): diz que o acesso inclui a folha. O texto é o mesmo
 * quer o e-mail já tenha conta, quer não.
 */
export function accountantInviteText(
  message: Pick<AccountantInviteMessage, "inviterName" | "tenantName" | "loginUrl">,
): string {
  return `${message.inviterName} convidou você como contador(a) de ${message.tenantName}. O acesso é de leitura e inclui a folha de pagamento. Entre em ${message.loginUrl} com este e-mail: o código de acesso chega por aqui. Se não esperava este convite, ignore a mensagem.`;
}

/** Alerta de custo à equipe (RF21.R4). Da empresa vai só o nome; nada de mensagem nem contato. */
export function internalCostAlertText(alert: InternalCostAlertMessage): string {
  const [year, month] = alert.month.split("-");
  const detail =
    alert.kind === "monthly_cost"
      ? `Custo do mês: ${formatUsdMicros(alert.valueUsdMicros, 2)} (limite ${formatUsdMicros(alert.thresholdUsdMicros, 2)})`
      : `Custo médio por mensagem: ${formatUsdMicros(alert.valueUsdMicros, 4)} (referência ${formatUsdMicros(alert.thresholdUsdMicros, 4)})`;
  return `Custo de IA acima do limite: ${alert.tenantName}, ${month}/${year}. ${detail}. O cliente não foi bloqueado.`;
}
