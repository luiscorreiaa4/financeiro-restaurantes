import type {
  AccessCodeMessage,
  AccountantInviteMessage,
  EmailSender,
  InternalCostAlertMessage,
  MemberInviteMessage,
  PasswordResetLinkMessage,
  SecurityNoticeMessage,
} from "@app/core";

export type SentAccessCode = AccessCodeMessage;

/** Para testes: guarda os envios em memória (código ou aviso de conta existente) e os avisos de segurança à parte. */
export function createMemoryEmailSender(): EmailSender & {
  sent: ReadonlyArray<SentAccessCode>;
  sentNotices: ReadonlyArray<SecurityNoticeMessage>;
  sentLinks: ReadonlyArray<PasswordResetLinkMessage>;
  sentInvites: ReadonlyArray<MemberInviteMessage>;
  sentAccountantInvites: ReadonlyArray<AccountantInviteMessage>;
  sentInternalAlerts: ReadonlyArray<{ to: string[]; alert: InternalCostAlertMessage }>;
  /** Faz os convites (colaborador e contador) falharem: o cadastro não pode ser desfeito. */
  failInvites: boolean;
} {
  const sent: SentAccessCode[] = [];
  const sentNotices: SecurityNoticeMessage[] = [];
  const sentLinks: PasswordResetLinkMessage[] = [];
  const sentInvites: MemberInviteMessage[] = [];
  const sentAccountantInvites: AccountantInviteMessage[] = [];
  const sentInternalAlerts: Array<{ to: string[]; alert: InternalCostAlertMessage }> = [];
  const sender = {
    sent,
    sentNotices,
    sentLinks,
    sentInvites,
    sentAccountantInvites,
    sentInternalAlerts,
    failInvites: false,
    async sendPasswordResetLink(message: PasswordResetLinkMessage) {
      sentLinks.push({ ...message });
    },
    async sendAccessCode(message: AccessCodeMessage) {
      sent.push({ ...message });
    },
    async sendMemberInvite(message: MemberInviteMessage) {
      if (sender.failInvites) throw new Error("envio falhou");
      sentInvites.push({ ...message });
    },
    async sendAccountantInvite(message: AccountantInviteMessage) {
      if (sender.failInvites) throw new Error("envio falhou");
      sentAccountantInvites.push({ ...message });
    },
    async sendInternalAlert(to: string[], alert: InternalCostAlertMessage) {
      sentInternalAlerts.push({ to: [...to], alert: { ...alert } });
    },
    async sendSecurityNotice(message: SecurityNoticeMessage) {
      sentNotices.push({ ...message });
    },
  };
  return sender;
}
