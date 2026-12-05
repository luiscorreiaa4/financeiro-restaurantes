/**
 * Textos que o usuário final vê, em pt-BR. Rascunho aprovado na E5 para ser revisado com o
 * Matheus (plano do canal, seção 3.5): tudo mora aqui para trocar sem mexer na lógica.
 */

function supportSentence(supportContact: string | undefined): string {
  return supportContact
    ? `Se precisar de ajuda: ${supportContact}.`
    : "Se precisar de ajuda, fale com o suporte.";
}

/** Número sem cadastro ativo (inclui acesso desativado): não revela se o cadastro existe. */
export function unknownSenderText(supportContact: string | undefined): string {
  return `Olá! Não encontrei este número cadastrado. Peça ao responsável pelo restaurante para incluir você. ${supportSentence(supportContact)}`;
}

/** Sticker, vídeo, documento, texto vazio… */
export const UNSUPPORTED_TYPE_TEXT =
  "Por enquanto eu entendo texto, áudio, foto de nota e documento XML de NF-e. Pode me mandar assim?";

/**
 * Assunto fora do escopo; a E6 usa quando a IA devolve a intenção `out_of_scope`. Desde a E12a
 * cita também as consultas (o exemplo serve a todos os papéis). `[PROVISÓRIO – P08]`
 */
export const OUT_OF_SCOPE_TEXT =
  "Eu ajudo a registrar receitas e despesas do restaurante e a consultar os lançamentos. Exemplos: 'paguei 350 de carne no açougue' ou 'o que eu lancei hoje?'.";

export function helpText(
  supportContact: string | undefined,
  options: { canQueryReports: boolean },
): string {
  const queries = options.canQueryReports
    ? [
        "",
        "Para consultar, pergunte, por exemplo: quanto vendi ontem? ou quanto gastei com bebidas este mês?",
        "Atalhos: *resumo hoje*, *resumo semana*, *resumo mês*. Acrescente *geral* para somar todas as unidades.",
      ]
    : ["", "Para ver o que você lançou, pergunte: o que eu lancei hoje?"];
  return [
    "Eu registro as receitas e despesas do seu restaurante. É só me escrever, mandar áudio ou foto da nota. Exemplos:",
    "• paguei 350 de carne no açougue",
    "• vendi 1.200 no salão hoje",
    "",
    "Para corrigir, responda à minha confirmação com o valor ou o dado certo.",
    "Para cancelar o último lançamento, envie *desfazer*.",
    "Para mudar o lugar dos próximos lançamentos, envie *trocar unidade* ou *trocar empresa*.",
    ...queries,
    "",
    supportSentence(supportContact),
  ].join("\n");
}

/** Comando `suporte` (RF19). */
export function supportText(supportContact: string | undefined): string {
  return supportContact
    ? `Fale com o nosso suporte: ${supportContact}.`
    : "Fale com o suporte do seu restaurante.";
}

/** Provisório da E5; o fluxo real (RF18.R4) usa `NOTHING_TO_UNDO_24H_TEXT`. */
export const NOTHING_TO_UNDO_TEXT = "Ainda não há nada para desfazer.";
export const NOTHING_TO_CANCEL_TEXT = "Não há nenhuma pergunta aberta para cancelar.";

/** Falha definitiva (RF19.R4): avisa que NÃO foi registrado e pede nova tentativa. */
export function failureText(supportContact: string | undefined): string {
  return `Tive um problema e NÃO registrei essa mensagem. Pode enviar de novo? ${
    supportContact
      ? `Se continuar, fale com o suporte: ${supportContact}.`
      : "Se continuar, fale com o suporte."
  }`;
}

/** Limite de mensagens por usuário ou empresa (RF21.R2); o aviso sai no máximo uma vez por hora. */
export const RATE_LIMITED_TEXT =
  "Recebi muitas mensagens seguidas. Aguarde alguns minutos e tente de novo.";

/** `trocar unidade` e `trocar empresa` (RF19). `[PROVISÓRIO – P08]`: textos a revisar pelo Matheus. */
export const onlyOneUnitText = (unitName: string) =>
  `Você só tem acesso a uma unidade: ${unitName}. Não precisa trocar.`;
export const onlyOneCompanyText = (tenantName: string) =>
  `Você só tem acesso a um restaurante: ${tenantName}. Não precisa trocar.`;
export const unitSwitchedText = (unitName: string) =>
  `Pronto! Seus próximos lançamentos vão para ${unitName}.`;
export const companySwitchedText = (tenantName: string) =>
  `Pronto! Seus próximos lançamentos vão para ${tenantName}.`;
export const CHOICE_INVALID_TEXT =
  "Não entendi. Responda só com o número de uma das opções, ou mande 'cancelar'.";
export const CHOICE_FAILED_TEXT =
  "Não consegui trocar agora. Mande 'trocar unidade' ou 'trocar empresa' de novo, ou fale com o suporte.";
export const CHOICE_DISCARDED_TEXT =
  "Deixei a troca de lado. Vou registrar a sua mensagem. Para trocar depois, mande 'trocar unidade' ou 'trocar empresa'.";
export const CHOICE_CANCELLED_TEXT = "Pronto, deixei a troca de lado.";
