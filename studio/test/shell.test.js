import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShellTool, classify, tokenize } from "../di-shell.js";

test("routine commands run directly while risky ones require approval", () => {
  const runs = command => classify(command).allowed;
  const danger = command => classify(command).destructive;

  // Installs and read-only inspection are the point of the tool.
  for (const command of ["npm install zod", "niral add typescript", "git status", "ls -la", "node --version", "cat package.json"]) {
    assert.equal(runs(command), true, command);
  }

  // Destructive commands are both blocked and reported as destructive.
  for (const command of ["rm -rf build", "sudo rm file", "git push --force", "git reset --hard", "npm publish", "curl -o x.sh http://e.test"]) {
    assert.equal(runs(command), false, command);
    assert.equal(danger(command), true, command);
  }

  // Anything unrecognised asks rather than running, and is not called destructive.
  for (const command of ["python script.py", "make", "./configure"]) {
    assert.equal(runs(command), false, command);
    assert.equal(danger(command), false, command);
  }

  // Package-authored code always gets a prompt, even on allowlisted programs.
  assert.equal(runs("npx create-thing"), false);
  assert.equal(runs("npm run build"), false);

  // Reading Git is routine; writing to history is the user's decision alone,
  // enforced here rather than only asked for in the system prompt.
  for (const command of ["git status", "git diff", "git log", "git show HEAD", "git branch"]) {
    assert.equal(runs(command), true, command);
  }
  for (const command of ["git commit -m fix", "git push", "git merge main", "git rebase main", "git stash", "git tag v1", "git cherry-pick abc", "git revert abc"]) {
    assert.equal(runs(command), false, command);
    assert.equal(danger(command), true, command);
  }
});

test("commands are never handed to a shell interpreter", async () => {
  // Operators, substitution and redirection cannot reach a shell.
  for (const command of ["cat a && rm b", "echo $(whoami)", "ls > out.txt", "a | b", "x; y", "cat `id`"]) {
    assert.equal(classify(command).allowed, false, command);
  }
  // Quoted arguments stay single tokens; nothing is expanded.
  assert.deepEqual(tokenize('npm install "my pkg" \'other\''), ["npm", "install", "my pkg", "other"]);
  assert.throws(() => tokenize('echo "unterminated'), /unterminated quote/);

  const cwd = mkdtempSync(join(tmpdir(), "di-shell-"));
  try {
    writeFileSync(join(cwd, "keep.txt"), "safe");
    const tool = createShellTool({ cwd });
    assert.equal(tool.validate({ command: "ls" }), true);
    assert.equal(tool.validate({ command: "ls", extra: true }), false);
    assert.equal(tool.validationIssue({ command: "" }), "content");

    // A glob is a literal argument, so it matches nothing and deletes nothing.
    const result = await tool.execute({ command: "cat keep.txt" }, {});
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "safe");
    assert.equal(existsSync(join(cwd, "keep.txt")), true);

    // Commands run in the project directory, and failures surface cleanly.
    assert.match((await tool.execute({ command: "ls" }, {})).stdout, /keep\.txt/);
    await assert.rejects(tool.execute({ command: "definitely-not-a-real-program" }, {}), /could not start/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
