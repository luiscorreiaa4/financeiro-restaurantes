import { readFileSync } from "node:fs";
import { protectedPath, toolCall } from "./chamada.mjs";

// Barreira para comandos diretos. A análise de texto não substitui o sandbox.
function unsafeGit(command) {
  for (const part of command.split(/[\r\n;&|()]+/)) {
    const tokens = part.replace(/["']/g, "").trim().split(/\s+/);
    const git = tokens.findIndex((word) => /^(?:.*[\\/])?git(?:\.exe)?$/i.test(word));
    if (git < 0) continue;
    let index = git + 1;
    while (tokens[index]?.startsWith("-")) {
      index += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(tokens[index])
        ? 2
        : 1;
    }
    const action = tokens[index]?.toLowerCase();
    const args = tokens.slice(index + 1);
    if (action === "clean" || (action === "reset" && args.includes("--hard"))) return true;
    if (action !== "push") continue;
    if (
      args.some((arg) =>
        /^(?:--(?:force.*|mirror|all|branches|prune)|-[a-z]*f[a-z]*|\+)/i.test(arg),
      )
    )
      return true;
    const refs = args.filter((arg) => !arg.startsWith("-"));
    // Exija destino explícito para não depender da branch corrente nem de push.default.
    const minimum = args.some((arg) => arg.startsWith("--repo=")) ? 1 : 2;
    if (refs.length < minimum || refs.includes(":")) return true;
    if (
      refs.some(
        (ref) =>
          /^(?:(?:refs\/heads\/)?main|HEAD)$/i.test(ref.split(":").at(-1)) || /[*$%]/.test(ref),
      )
    )
      return true;
  }
  return false;
}

function check(payload) {
  const { command, files } = toolCall(payload);
  const envFile = /(?:^|[\s/\\'"=:(])\.env(?!\.example(?:$|[\s'";|&)]))(?=$|[.\s:'";|&)*])/i;
  if (/\bpnpm(?:\.cmd)?\s+(?:run\s+)?db:migrate\b/i.test(command)) {
    return "A migration no banco de desenvolvimento é do Luís: deixe o comando como pendência. Se ele só aparece num texto, grave o arquivo com a ferramenta de edição, não pelo terminal.";
  }
  if (files.some(protectedPath) || envFile.test(command)) {
    return "Arquivo de ambiente protegido. Use apenas o exemplo público ou dados sintéticos.";
  }
  if (unsafeGit(command)) {
    return "Use uma branch explícita e PR. Push forçado, push em main, reset --hard e clean são proibidos.";
  }
}

let payload;
let reason;
try {
  payload = JSON.parse(readFileSync(0, "utf8"));
  reason = check(payload);
} catch {
  reason = "Não foi possível conferir a chamada da ferramenta.";
}
if (reason) {
  const response =
    payload?.toolCall || process.argv[1] === "antigravity"
      ? { decision: "deny", reason }
      : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        };
  process.stdout.write(JSON.stringify(response));
} else {
  process.stdout.write("{}");
}
