import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./snapshot.mjs", import.meta.url));

test("a revisão separa tarefas, ignora relatórios e preserva o índice real", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "revisao com espacos-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (exe, ...args) => execFileSync(exe, args, { cwd, encoding: "utf8" }).trim();
  const git = (...args) => run("git", ...args);
  git("init", "-q");
  const write = (name, text) => writeFileSync(path.join(cwd, name), text);
  write("base.txt", "original");
  git("add", "base.txt");
  write("base.txt", "preparado");
  git("add", "base.txt");
  const index = git("write-tree");
  const base = run(process.execPath, script);
  write("base.txt", "outra tarefa");
  write("novo.txt", "novo");
  const dir = ".superpowers/sdd/plano";
  mkdirSync(path.join(cwd, dir), { recursive: true });
  write(`${dir}/anterior.diff`, "fora da revisão");
  const out = `${dir}/A.diff`;
  run(process.execPath, script, "diff", base, out, "novo.txt");
  const diff = readFileSync(path.join(cwd, out), "utf8");
  assert.match(diff, /\+novo/);
  assert.doesNotMatch(diff, /outra tarefa|anterior\.diff/);
  const tree = run(process.execPath, script);
  assert.equal(git("ls-tree", "-r", "--name-only", tree), "base.txt\nnovo.txt");
  assert.equal(git("write-tree"), index);
  assert.notEqual(
    spawnSync(process.execPath, [script, "diff", base, "base.txt"], { cwd }).status,
    0,
  );
  assert.equal(readFileSync(path.join(cwd, "base.txt"), "utf8"), "outra tarefa");

  // Uma mudança preparada pode desaparecer do diff da pasta após uma nova edição.
  const stagedBase = run(process.execPath, script, "index");
  assert.equal(stagedBase, index);
  write("base.txt", "apenas no índice");
  git("add", "base.txt");
  const prepared = git("write-tree");
  write("base.txt", "outra tarefa");
  assert.equal(run(process.execPath, script), tree);
  const stagedDiff = `${dir}/A-index.diff`;
  assert.equal(run(process.execPath, script, "diff-index", stagedBase, stagedDiff), prepared);
  const staged = readFileSync(path.join(cwd, stagedDiff), "utf8");
  assert.match(staged, /\+apenas no índice/);
  assert.doesNotMatch(staged, /outra tarefa|novo\.txt|anterior\.diff/);
  assert.equal(git("write-tree"), prepared);
});
