import type { IDENTITY_METHODS, PartnerKind } from "@app/core";
import type {
  InternalAccountDetail,
  InternalAccountItem,
  InternalAlert,
  InternalHealthFailure,
} from "@app/core/contracts";

export const ACCOUNT_STATUS_LABELS: Record<InternalAccountItem["status"], string> = {
  active: "Ativa",
  read_only: "Somente leitura",
  canceled: "Cancelada",
  closed: "Encerrada",
};

export const UNIT_STATUS_LABELS: Record<InternalAccountDetail["units"][number]["status"], string> =
  {
    active: "Ativa",
    inactive: "Inativa",
  };

export const ROLE_LABELS: Record<InternalAccountDetail["members"][number]["role"], string> = {
  owner: "Dono",
  manager: "Gerente",
  staff: "Lançador",
  accountant: "Contador",
};

export const MEMBER_STATUS_LABELS: Record<
  InternalAccountDetail["members"][number]["status"],
  string
> = { invited: "Convidado", active: "Ativo", deactivated: "Desativado" };

export const ENTRY_TYPE_LABELS: Record<"expense" | "revenue", string> = {
  revenue: "Receita",
  expense: "Despesa",
};

export const IDENTITY_METHOD_LABELS: Record<(typeof IDENTITY_METHODS)[number], string> = {
  video_call_document: "Videochamada com documento",
  company_data_and_phone: "Dados da empresa e telefone cadastrado",
  other: "Outro método",
};

export const MESSAGE_TYPE_LABELS: Record<InternalHealthFailure["type"], string> = {
  text: "Texto",
  audio: "Áudio",
  image: "Imagem",
  document: "Documento",
  unsupported: "Não suportada",
};

export const ALERT_KIND_LABELS: Record<InternalAlert["kind"], string> = {
  monthly_cost: "Custo do mês",
  cost_per_message: "Custo por mensagem",
};

export const PARTNER_KIND_LABELS: Record<PartnerKind, string> = {
  accountant: "Contador",
  other: "Outro",
};
