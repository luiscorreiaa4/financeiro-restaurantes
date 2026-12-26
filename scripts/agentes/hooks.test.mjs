import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
function temporaryFolder(t, parent) {
  const folder = mkdtempSync(path.join(parent, "hook-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const agy = (name, args, result) => ({ toolCall: { name, args }, result });
const patch = (text, field = "command") => ({
  tool_name: "apply_patch",
  tool_input: { [field]: text },
});

function invoke(client, event, payload, cwd = root) {
  const config = {
    claude: ".claude/settings.json",
    codex: ".codex/hooks.json",
    antigravity: ".agents/hooks.json",
  };
  const json = JSON.parse(readFileSync(path.join(root, config[client]), "utf8"));
  const hooks = (json.hooks ?? json.projeto)[event];
  const tool = payload.tool_name ?? payload.toolCall.name;
  const group = hooks.find(({ matcher }) => new RegExp(matcher).test(tool));
  assert.ok(group, tool);
  const handler = group.hooks[0];
  const command =
    process.platform === "win32" ? (handler.commandWindows ?? handler.command) : handler.command;
  const run = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    input: JSON.stringify({ cwd: root, hook_event_name: event, ...payload }),
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout || "{}");
}

test("Antigravity interrompe Opus antes da chamada e permite os modelos Gemini", () => {
  const { projeto } = JSON.parse(readFileSync(path.join(root, ".agents/hooks.json"), "utf8"));
  const command = projeto.PreInvocation[0].command;
  for (const modelName of [
    "claude-opus-5-5-high",
    "Claude Opus 5.5 (Low)",
    "OPUS",
    "",
    "gemini-4-carbon-high",
    "Gemini 4 Neon",
    "gemini-4-hydrogen-low",
    "gemini-helium-low",
    "gemini-helium-medium",
    "gemini-helium-high",
    "gemini-helium-xhigh",
  ]) {
    const result = spawnSync(command, {
      cwd: path.join(root, ".agents"),
      shell: true,
      encoding: "utf8",
      input: JSON.stringify({
        hookEventName: "PreInvocation",
        modelName,
        lastUserInput: "Opus",
        rootConversationId: "pai",
        conversationId: "filho",
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    if (/gemini/i.test(modelName)) assert.deepEqual(out, {});
    else {
      assert.equal(out.terminationBehavior, "terminate");
      assert.match(out.injectSteps[0].errorMessage.userMessage, /Gemini/);
      if (/opus/i.test(modelName))
        assert.match(out.injectSteps[0].errorMessage.userMessage, /Helium/);
    }
  }
});

test("protege também comandos enviados como lista de argumentos", () => {
  const out = invoke("codex", "PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: ["git", "push", "origin", "feat:main"] },
  });
  assert.equal(out.hookSpecificOutput?.permissionDecision, "deny");
});

test("bloqueia pushes perigosos em posições diferentes e preserva a branch de trabalho", () => {
  for (const command of [
    "git push -u origin main",
    "git push upstream HEAD:refs/heads/main",
    "git push origin feat:main",
    "git push origin feat --force",
    "git push --force-with-lease=x",
    "git push origin +HEAD:feat",
    "git -C . push origin main",
    "git push origin --all",
    "git reset HEAD --hard",
    "git clean -fd",
    "git status && git push origin main",
    "git push origin HEAD",
    "git push origin HEAD:main",
    "git push origin branch -f",
  ]) {
    const out = invoke(
      "codex",
      "PreToolUse",
      { tool_name: "Bash", tool_input: { command } },
      path.join(root, "apps/web"),
    );
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", command);
  }
  for (const command of [
    "git push -u origin feat/x",
    "git status",
    "git diff --stat",
    "git push origin main:feat",
    "git push origin HEAD:feat/x",
    "git log --oneline -- clean",
  ]) {
    assert.deepEqual(
      invoke("codex", "PreToolUse", { tool_name: "Bash", tool_input: { command } }),
      {},
    );
  }
});

test("protege arquivos de ambiente nos três clientes e deixa o exemplo acessível", () => {
  for (const [client, input] of [
    ["antigravity", agy("read_file", { Path: "C:\\proj\\.env.local" })],
    ["antigravity", agy("run_command", { CommandLine: "git push -u origin main" })],
    ["antigravity", agy("edit_file", { Path: ".env" })],
    ["claude", { tool_name: "Read", tool_input: { file_path: ".env.test" } }],
    ["claude", { tool_name: "Glob", tool_input: { pattern: "**/.env.*" } }],
    ["claude", { tool_name: "Bash", tool_input: { command: "pnpm db:migrate" } }],
    ["claude", { tool_name: "PowerShell", tool_input: { command: "Get-Content '.\\.env'" } }],
    ["codex", patch("*** Update File: file.ts\n*** Move to: apps/api/.env")],
    ["codex", patch("*** Add File: .env.production", "patch")],
    ["codex", patch("*** Delete File: .env", "input")],
    [
      "codex",
      {
        tool_name: "Bash",
        tool_input: { command: ["pwsh", "-Command", "node --env-file=.env main"] },
      },
    ],
  ]) {
    const out = invoke(
      client,
      "PreToolUse",
      input,
      client === "antigravity" ? path.join(root, ".agents") : root,
    );
    assert.equal(out.decision ?? out.hookSpecificOutput?.permissionDecision, "deny", client);
  }
  // Cada bloqueio diz a causa certa. Citar o comando num texto pelo terminal continua barrado.
  for (const [command, reason] of [
    ["pnpm db:migrate", /migration no banco de desenvolvimento/],
    ["cat > guia.md <<'EOF'\nRode pnpm db:migrate\nEOF", /ferramenta de edição/],
    ["pnpm db:migrate --env-file=.env", /migration no banco de desenvolvimento/],
    ["cat .env", /Arquivo de ambiente protegido/],
  ]) {
    const out = invoke("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command } });
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", command);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, reason);
  }
  for (const command of [
    "Get-Content .env.example",
    "rg process.env apps/api",
    "git diff -- .agents",
  ]) {
    assert.deepEqual(
      invoke("codex", "PreToolUse", { tool_name: "Bash", tool_input: { command } }),
      {},
    );
  }
  assert.deepEqual(
    invoke(
      "codex",
      "PreToolUse",
      patch("*** Update File: docs/guia.md\n+Não ler .env ou usar git clean"),
    ),
    {},
  );
});

test("lembra o checklist após geração e preserva o retorno do Antigravity", () => {
  const command = "pnpm db:generate";
  const out = invoke(
    "antigravity",
    "PostToolUse",
    agy("run_command", { CommandLine: command }, "SQL pronto"),
    path.join(root, ".agents"),
  );
  assert.match(out.overwriteResult, /^SQL pronto\n.*FORCE RLS/);
  assert.deepEqual(
    invoke("antigravity", "PostToolUse", agy("run_command", { CommandLine: command })),
    {},
  );
  for (const client of ["codex", "claude"]) {
    const result = invoke(client, "PostToolUse", { tool_name: "Bash", tool_input: { command } });
    assert.match(result.hookSpecificOutput.additionalContext, /FORCE RLS/);
  }
});

test("formata apenas os arquivos locais do patch e sinaliza falhas do Biome", (t) => {
  const local = path.join(temporaryFolder(t, root), "exemplo.ts");
  const external = path.join(temporaryFolder(t, tmpdir()), "externo.ts");
  const source = "export const valor=1";
  for (const name of [local, external]) writeFileSync(name, source);
  invoke(
    "codex",
    "PostToolUse",
    patch(`*** Update File: ${local}\n*** Update File: ${external}`, "patch"),
  );
  assert.equal(readFileSync(local, "utf8"), "export const valor = 1;\n");
  assert.equal(readFileSync(external, "utf8"), source);
  writeFileSync(local, "export const = ;");
  const out = invoke(
    "antigravity",
    "PostToolUse",
    agy("edit_file", { Path: local }, "Editado"),
    path.join(root, ".agents"),
  );
  assert.match(out.overwriteResult, /^Editado\n.*Biome/);
});
