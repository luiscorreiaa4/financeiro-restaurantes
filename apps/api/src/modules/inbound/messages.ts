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

/** Nome ou apelido que vale em mais de uma empresa (RF11.R5). `[PROVISÓRIO – P08]` */
export const AMBIGUOUS_PLACE_TEXT =
  "Não ficou claro de qual empresa você está falando. Nada foi registrado. Mande de novo com o nome da empresa.";
/** Retentativa de um aviso que citava unidade que saiu do acesso. `[PROVISÓRIO – P08]` */
export const STALE_UNITS_TEXT = "Não consegui responder antes. Mande o comando de novo.";

/** Pergunta que nunca saiu e já foi encerrada: avisa sem afirmar o que foi gravado. `[PROVISÓRIO – P08]` */
export const LATE_REPLY_TEXT =
  "Não consegui responder esta mensagem na hora. Se faltou algum lançamento dela, mande de novo.";

/** `trocar unidade` e `trocar empresa` (RF19). `[PROVISÓRIO – P08]`: textos a revisar pelo Matheus. */
export const onlyOneUnitText = (unitName: string) =>
  `Você só tem acesso a uma unidade: ${unitName}. Não precisa trocar.`;
export const onlyOneCompanyText = (tenantName: string) =>
  `Você só tem acesso a um restaurante: ${tenantName}. Não precisa trocar.`;
export const unitSwitchedText = (unitName: string) =>
  `Pronto! Seus próximos lançamentos vão para ${unitName}.`;
export const companySwitchedText = (tenantName: string) =>
  `Pronto! Seus próximos lançamentos vão para ${tenantName}.`;
/** A unidade vale naquela empresa, mas os próximos lançamentos vão para outra. */
export const unitSwitchedInText = (unitName: string, tenantName: string) =>
  `Pronto! Em ${tenantName}, seus próximos lançamentos vão para ${unitName}.`;
/** Confirmação atrasada, com a preferência já trocada de novo. */
export const CHOICE_SUPERSEDED_TEXT =
  "Sua escolha foi registrada, mas o destino mudou depois. Vale a mudança mais recente.";
/** Confirmação atrasada de uma opção que mudou de nome. */
export const CHOICE_SAVED_TEXT = "Pronto! Sua escolha foi registrada.";
export const CHOICE_INVALID_TEXT =
  "Não entendi. Responda só com o número de uma das opções, ou mande 'cancelar'.";
export const CHOICE_FAILED_TEXT =
  "Não consegui trocar agora. Mande 'trocar unidade' ou 'trocar empresa' de novo, ou fale com o suporte.";
export const CHOICE_DISCARDED_TEXT =
  "Deixei a troca de lado. Para trocar depois, mande 'trocar unidade' ou 'trocar empresa'.";
export const CHOICE_CANCELLED_TEXT = "Pronto, deixei a troca de lado.";
/** `cancelar` ou lançamento novo com a escolha gravada e a confirmação a caminho. `[PROVISÓRIO – P08]` */
export const CHOICE_APPLIED_TEXT =
  "Sua troca já tinha sido registrada. Para mudar de novo, mande 'trocar unidade' ou 'trocar empresa'.";

export function refusalText(code: import("@app/core").InboundRefusal, audio: boolean): string {
  const message =
    code === "InboundTrial"
      ? "O período de teste terminou. Peça ao responsável para escolher um plano."
      : "Não foi possível registrar pela conta no momento.";
  return audio ? `${message} Para consultar, envie a pergunta por texto.` : message;
}
/**
 * Lote gravado em parte cujo restante nunca foi perguntado: recusado pelo impedimento `code` ou,
 * sem ele, vencido ou substituído. `[PROVISÓRIO – P08]`
 */
export function remainderText(
  code: import("@app/core").InboundRefusal | null,
  audio: boolean,
): string {
  const why = code ? refusalText(code, audio) : "Mande esse lançamento de novo.";
  return `O que já foi registrado continua valendo. O que faltava completar não foi registrado. ${why}`;
}
export const QUESTION_BEFORE_SWITCH =
  "Há uma pergunta em aberto. Responda ou envie ‘cancelar’ antes de trocar.";
export const CHANGE_RECEIPT = {
  InboundUndo: "Pronto, desfiz o lançamento solicitado.",
  InboundEdit: "Pronto, registrei a correção solicitada.",
} as const;

/** Falha definitiva com o lote já gravado: não diz que nada foi registrado nem que há lançamento. */
export const IMPORT_FAILURE_TEXT = // [PROVISÓRIO – P08]
  "Recebi o seu arquivo, mas não consegui responder aqui. Confira as importações no painel.";
