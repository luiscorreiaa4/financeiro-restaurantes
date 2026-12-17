import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// A saída é uma árvore Git, sem criar commit nem tocar no índice do usuário.
const root = realpathSync(
  execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(),
);
const [action, base, destination, ...files] = process.argv.slice(2);
const indexOnly = action === "index" || action === "diff-index";
const withDiff = action === "diff" || action === "diff-index";
const output = path.resolve(root, destination ?? ".");
if (
  (action && !withDiff && (action !== "index" || base)) ||
  (withDiff &&
    (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
      !/^\.superpowers\/sdd\/[^/]+\/[^/]+\.diff$/.test(
        path.relative(root, output).replaceAll("\\", "/"),
      ) ||
      realpathSync(path.dirname(output)) !== path.dirname(output)))
) {
  throw new Error(
    "Use snapshot.mjs [index] ou snapshot.mjs diff|diff-index HASH .superpowers/sdd/PLANO/TAREFA.diff [arquivos...] em uma pasta já criada.",
  );
}

const temp = mkdtempSync(path.join(tmpdir(), "snapshot-"));
try {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(temp, "index") };
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const scope = [
    ".",
    ":(exclude).superpowers/sdd",
    ":(exclude,glob,icase)**/.env",
    ":(exclude,glob,icase)**/.env.*",
  ];
  // Importe apenas as entradas permitidas. Não atualize o índice do usuário.
  const staged = execFileSync("git", ["ls-files", "--stage", "-z", "--", ...scope], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  });
  git("read-tree", "--empty");
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: root, env, input: staged });
  if (!indexOnly) git("add", "-A", "--", ...scope);
  const tree = git("write-tree").trim();
  if (withDiff) {
    const diff = git(
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--stat",
      "-p",
      "-U10",
      base,
      tree,
      "--",
      ...files,
    );
    writeFileSync(output, diff, { flag: "wx" });
  }
  console.log(tree);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
