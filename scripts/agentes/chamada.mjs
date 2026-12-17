import path from "node:path";

export function toolCall(payload) {
  const tool = payload.toolCall?.name ?? payload.tool_name;
  const input = payload.toolCall?.args ?? payload.tool_input;
  if (!tool || !input) throw new Error("Chamada sem ferramenta ou argumentos");
  const raw = input.CommandLine ?? input.command ?? input.patch ?? input.input ?? "";
  const isShell = /^(Bash|PowerShell|run_command)$/.test(tool);
  const text = Array.isArray(raw) ? raw.join(isShell ? " " : "\n") : raw;
  const files = [
    input.Path,
    input.path,
    input.file_path,
    input.notebook_path,
    input.TargetFile,
    tool === "Glob" ? input.pattern : undefined,
  ].filter((file) => typeof file === "string");
  if (tool === "apply_patch" || text.startsWith("*** Begin Patch")) {
    for (const match of text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) {
      files.push(match[1].trim());
    }
    if (!files.length) throw new Error("Patch sem caminho reconhecido");
  }
  const command = isShell ? text : "";
  const cwd = payload.cwd || payload.workspacePaths?.[0] || process.cwd();
  return { command, files: [...new Set(files.map((file) => path.resolve(cwd, file)))] };
}

// O exemplo público é a única exceção entre os arquivos de ambiente.
export function protectedPath(file) {
  const basename = path
    .basename(file)
    .replace(/[ .]+$/, "")
    .toLowerCase();
  return basename !== ".env.example" && /^\.env(?:[.:]|$)/.test(basename);
}
