import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accountantInviteText } from "./email-texts";
import { createFileEmailSender } from "./file-email-sender";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const invite = {
  to: "contadora@escritorio.com",
  tenantName: "Cantina da Praça",
  inviterName: "Dona Maria",
  loginUrl: "https://painel.exemplo/login",
};

describe("convite do contador (RF36.CA03)", () => {
  it("diz quem convidou, a empresa, que o acesso inclui a folha de pagamento e o link", () => {
    expect(accountantInviteText(invite)).toBe(
      "Dona Maria convidou você como contador(a) de Cantina da Praça. O acesso é de leitura e inclui a folha de pagamento. Entre em https://painel.exemplo/login com este e-mail: o código de acesso chega por aqui. Se não esperava este convite, ignore a mensagem.",
    );
  });

  it("file: grava o destinatário, o link e o texto", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mail-"));
    dirs.push(dir);
    await createFileEmailSender(dir).sendAccountantInvite(invite);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const body = JSON.parse(await readFile(join(dir, files[0] as string), "utf8"));
    expect(body).toEqual({
      to: invite.to,
      loginUrl: invite.loginUrl,
      text: accountantInviteText(invite),
    });
  });
});
