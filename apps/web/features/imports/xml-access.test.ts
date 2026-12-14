import { describe, expect, it } from "vitest";
import { canSendXml } from "./xml-access";

describe("acesso ao envio de XML (P18)", () => {
  it("lançador com a ação fiscal:send_xml e conta ativa envia", () => {
    expect(canSendXml(["entry:create", "fiscal:send_xml"], "active", "staff")).toBe(true);
  });

  it("sem a ação não há botão, mesmo com conta ativa", () => {
    expect(canSendXml(["entry:view", "report:view"], "active", "accountant")).toBe(false);
  });

  it("conta somente leitura não envia", () => {
    expect(canSendXml(["fiscal:send_xml"], "read_only", "owner")).toBe(false);
  });
});
