import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccessCodeMessage, EmailSender, SecurityNoticeMessage } from "@app/core";
import { uuidv7 } from "@app/db";
import {
  accountantInviteText,
  accountExistsText,
  internalCostAlertText,
  memberInviteText,
  ownerEmailChangedText,
  passwordChangedText,
  passwordResetLinkText,
} from "./email-texts";

function bodyOf(message: AccessCodeMessage) {
  if (message.purpose === "account-exists") {
    return {
      to: message.to,
      purpose: message.purpose,
      loginUrl: message.loginUrl,
      text: accountExistsText(message.loginUrl),
    };
  }
  return { to: message.to, code: message.code, purpose: message.purpose };
}

function securityNoticeText(message: SecurityNoticeMessage): string {
  return message.kind === "password-changed"
    ? passwordChangedText(message.at)
    : ownerEmailChangedText(message.kind, message.at);
}

/**
 * Só desenvolvimento: grava um JSON por e-mail em `dir` (é assim que o dev lê o código).
 * Nunca escreve no logger. A composição recusa este adaptador com NODE_ENV=production.
 */
export function createFileEmailSender(dir: string): EmailSender {
  return {
    async sendAccessCode(message) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${Date.now()}-${uuidv7()}.json`),
        JSON.stringify(bodyOf(message), null, 2),
      );
    },
    async sendPasswordResetLink(message) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${Date.now()}-${uuidv7()}.json`),
        JSON.stringify(
          { to: message.to, url: message.url, text: passwordResetLinkText(message.url) },
          null,
          2,
        ),
      );
    },
    async sendMemberInvite(message) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${Date.now()}-${uuidv7()}.json`),
        JSON.stringify(
          {
            to: message.to,
            loginUrl: message.loginUrl,
            text: memberInviteText(message.tenantName, message.loginUrl),
          },
          null,
          2,
        ),
      );
    },
    async sendAccountantInvite(message) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${Date.now()}-${uuidv7()}.json`),
        JSON.stringify(
          { to: message.to, loginUrl: message.loginUrl, text: accountantInviteText(message) },
          null,
          2,
        ),
      );
    },
    async sendInternalAlert(to, alert) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${Date.now()}-${uuidv7()}.json`),
        JSON.stringify({ to, kind: alert.kind, text: internalCostAlertText(alert) }, null, 2),
      );
    },
    async sendSecurityNotice(message) {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${Date.now()}-${uuidv7()}.json`),
        JSON.stringify(
          { to: message.to, kind: message.kind, text: securityNoticeText(message) },
          null,
          2,
        ),
      );
    },
  };
}
