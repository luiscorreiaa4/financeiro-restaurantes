import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { protectedPath, toolCall } from "./chamada.mjs";

const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const checklist =
  "Confira tabela-nova.md antes de concluir a migration. Revise FORCE RLS, políticas, REVOKE/GRANT, fixtures, testes de isolamento, índices, CHECK e docs/arquitetura.md.";

function inside(file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function localFile(file) {
  if (!inside(file) || protectedPath(file)) return false;
  try {
    const target = realpathSync(file);
    return (
      inside(target) &&
      !protectedPath(target) &&
      !path.relative(target, file) &&
      statSync(target).isFile()
    );
  } catch {
    return false; // Remoção ou origem de arquivo movido.
  }
}

function after(payload) {
  const { files, command } = toolCall(payload);
  const local = files.filter(localFile);
  const messages = [];
  const formatted = local.filter((file) => /\.(tsx?|js|mjs|cjs|jsonc?|css)$/i.test(file));
  if (formatted.length) {
    const biome = path.join(root, "node_modules", "@biomejs", "biome", "bin", "biome");
    const result = spawnSync(
      process.execPath,
      [
        biome,
        "check",
        "--write",
        "--no-errors-on-unmatched",
        "--files-ignore-unknown=true",
        ...formatted,
      ],
      { cwd: root, stdio: "ignore", timeout: 25000, windowsHide: true },
    );
    if (result.status !== 0)
      messages.push(
        "O Biome falhou. Execute pnpm exec biome check nos arquivos editados e confira o diagnóstico.",
      );
  }
  const generated = /\bpnpm(?:\.cmd)?\s+(?:run\s+)?db:generate\b|\bdrizzle-kit\s+generate\b/i.test(
    command,
  );
  if (
    generated ||
    local.some(
      (file) =>
        /^packages\/db\/migrations\/[^/]+\.sql$/i.test(
          path.relative(root, file).replaceAll("\\", "/"),
        ) && /\b(?:ADD\s+COLUMN|CREATE\s+TABLE)\b/i.test(readFileSync(file, "utf8")),
    )
  )
    messages.push(checklist);
  return messages.join("\n");
}

let payload;
let message;
try {
  payload = JSON.parse(readFileSync(0, "utf8"));
  message = after(payload);
} catch {
  message = "O hook pós-edição falhou. Confira o Biome e as migrations manualmente.";
}
let response = {};
if (message && payload?.toolCall) {
  // No CLI antigo não há resultado original para preservar.
  if (typeof payload.result === "string")
    response = { overwriteResult: [payload.result, message].join("\n") };
  else process.stderr.write(message);
} else if (message) {
  response = { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: message } };
}
process.stdout.write(JSON.stringify(response));
