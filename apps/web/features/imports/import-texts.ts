import type { ImportDecision, ImportKind, ImportRowStatus, ImportStatus } from "@app/core";
import type { IMPORT_ROW_ERROR_CODES, ImportErrorCode } from "@app/core/contracts";

export type ImportRowErrorCode = (typeof IMPORT_ROW_ERROR_CODES)[number];

/** Textos das importações (RF35, DD-48): rótulos, situações e um texto por código de erro. */

export const IMPORT_KIND_LABELS: Record<ImportKind, string> = {
  spreadsheet_entries: "Planilha de lançamentos",
  sales_report: "Relatório de vendas",
  bank_statement: "Extrato bancário (OFX ou CSV)",
  nfe_xml: "Nota fiscal (XML)",
};

export const IMPORT_STATUS_LABELS: Record<ImportStatus, string> = {
  analyzing: "Analisando",
  awaiting_confirmation: "Aguardando confirmação",
  importing: "Gravando",
  completed: "Concluída",
  failed: "Falhou",
  undone: "Desfeita",
};

export const IMPORT_ROW_STATUS_LABELS: Record<ImportRowStatus, string> = {
  ok: "Ok",
  duplicate: "Duplicada",
  error: "Com erro",
};

export const IMPORT_DECISION_LABELS: Record<ImportDecision, string> = {
  import: "Importar",
  skip: "Não importar",
  reconcile: "Conciliar",
};

/** Por que o lote parou (`errorCode` do lote), incluindo as recusas do XML de NF-e. */
export const IMPORT_ERROR_TEXTS: Record<ImportErrorCode, string> = {
  mapping_needed: "Indique as colunas do arquivo para continuar",
  not_allowed: "Você não tem permissão para importar este arquivo",
  file_not_found: "O arquivo não foi encontrado; envie de novo",
  xlsx_invalid: "Não foi possível ler a planilha; confira se o arquivo não está corrompido",
  xlsx_too_large: "A planilha é grande demais para ler; divida em partes",
  ofx_invalid: "Não foi possível ler o extrato OFX; baixe o arquivo de novo no banco",
  empty_file: "O arquivo está vazio",
  too_many_rows: "O arquivo passa de 5.000 linhas; divida em partes",
  job_failed: "A análise falhou; envie o arquivo de novo",
  queue_unavailable: "O serviço está ocupado agora; tente de novo em instantes",
  not_nfe: "O arquivo não é uma nota fiscal eletrônica (NF-e)",
  invalid_access_key: "A chave de acesso da nota é inválida",
  invalid_amount: "O valor da nota é inválido",
  no_items: "A nota não tem itens",
  too_many_items: "A nota tem itens demais para importar",
  unsupported_purpose: "Este tipo de nota (devolução, ajuste ou complementar) não é importado",
  outgoing: "Esta é uma nota de venda, não de compra",
  not_authorized: "A nota não está autorizada pela Receita",
  recipient_mismatch: "A nota é para outro CNPJ",
  unit_not_accessible: "Você não tem acesso à unidade desta nota",
  xml_invalid: "O XML está malformado; baixe a nota de novo",
  xml_doctype: "O XML tem declarações que não são aceitas",
  nfe_duplicate: "Esta nota já foi registrada",
  alphanumeric_key: "A chave de acesso desta nota tem letras e não é aceita",
  unit_inactive: "A unidade está inativa; escolha outra",
  category_not_allowed: "Você não pode lançar na categoria escolhida para os itens",
};

/** Problema de uma linha da prévia (`errorCode` da linha). */
export const IMPORT_ROW_ERROR_TEXTS: Record<ImportRowErrorCode, string> = {
  invalid_date: "Data inválida ou fora do formato; confira a coluna de data",
  empty_amount: "Valor em branco",
  zero_amount: "Valor zerado",
  invalid_amount: "Valor inválido; use números, como 1.234,56",
  invalid_orders: "Quantidade de pedidos inválida",
  orders_on_expense: "Pedidos só valem para receita",
  mixed_sign: "Valores de entrada e de saída na mesma linha; deixe só um",
  fee_exceeds_amount: "A taxa passa do valor da venda",
  sales_channel_required: "Informe o canal de venda desta receita",
  category_not_allowed: "Você não pode usar esta categoria",
  match_lost: "O lançamento conciliado mudou ou foi para a lixeira; escolha de novo",
};

/** Respostas de erro das ações da tela (`{ code }` da API). */
export const IMPORT_ACTION_ERROR_TEXTS: Record<
  | "file_too_large"
  | "empty_file"
  | "unit_inactive"
  | "not_found"
  | "already_submitted"
  | "queue_unavailable"
  | "invalid_state"
  | "entry_taken"
  | "row_has_error"
  | "invalid_entry"
  | "undo_window_closed"
  | "import_has_restricted"
  | "conflict"
  | "forbidden"
  | "account_read_only",
  string
> = {
  file_too_large: "O arquivo passa de 10 MB.",
  empty_file: "O arquivo está vazio.",
  unit_inactive: "A unidade está inativa; escolha outra.",
  not_found:
    "Importação não encontrada nesta empresa. Troque de empresa no seletor e tente de novo.",
  already_submitted: "Este arquivo já foi enviado.",
  queue_unavailable: "O serviço está ocupado agora; tente de novo em instantes.",
  invalid_state: "A importação mudou enquanto você olhava; os dados foram recarregados.",
  entry_taken: "Este lançamento já foi conciliado com outra linha; escolha outro.",
  row_has_error: "Linha com erro não pode ser importada.",
  invalid_entry: "Esta linha não vira um lançamento válido; confira os dados.",
  undo_window_closed: "O prazo de 30 dias para desfazer já passou.",
  import_has_restricted:
    "Esta importação tem lançamentos restritos (folha) e só quem pode ver a folha desfaz.",
  conflict: "Algum lançamento importado foi alterado depois; não dá para desfazer tudo.",
  forbidden: "Você não tem permissão para esta ação.",
  account_read_only: "Conta somente leitura: não é possível alterar.",
};

const GENERIC_ERROR_TEXT = "Não foi possível concluir. Tente de novo.";

function lookup(texts: Readonly<Record<string, string>>, code: string): string | undefined {
  return Object.hasOwn(texts, code) ? texts[code] : undefined;
}

/** Texto de um código de erro da API; código desconhecido vira o texto genérico. */
export function importErrorText(code: string): string {
  return (
    lookup(IMPORT_ACTION_ERROR_TEXTS, code) ??
    lookup(IMPORT_ERROR_TEXTS, code) ??
    lookup(IMPORT_ROW_ERROR_TEXTS, code) ??
    GENERIC_ERROR_TEXT
  );
}

/** Falha de rede (a API não respondeu): o arquivo não saiu, e reenviar é seguro (mesma chave). */
export const UPLOAD_NETWORK_ERROR_TEXT =
  "Não foi possível enviar. Verifique a conexão e tente de novo.";

/** Texto do erro de envio: o código vem da API, ou é `network` quando ela não respondeu. */
export function uploadErrorText(code: string): string {
  return code === "network" ? UPLOAD_NETWORK_ERROR_TEXT : importErrorText(code);
}
