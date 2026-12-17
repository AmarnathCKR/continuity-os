import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(
  new URL("../.claude/hooks/block-cloud-operations.mjs", import.meta.url),
);

const run = (input: string) =>
  spawnSync(process.execPath, [guard], { input, encoding: "utf8" }).status;
const bash = (command: string) =>
  run(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));

test("cloud, publishing and remote-cluster commands are blocked", () => {
  for (const command of [
    "az group list",
    "cd infrastructure && aws s3 ls",
    "terraform apply",
    "terraform -chdir=infrastructure/azure apply",
    "docker push example/image",
    "helm upgrade app ./chart",
    "kubectl delete pod web",
    "kubectl --context prod apply -f app.yaml",
  ]) {
    assert.equal(bash(command), 2, command);
  }
});

test("local development commands are allowed", () => {
  for (const command of [
    "make check",
    "docker compose up -d --wait",
    "terraform fmt -check",
    "git status --short",
    "kubectl --context kind-continuityos apply -f app.yaml",
  ]) {
    assert.equal(bash(command), 0, command);
  }
});

test("unreadable input is blocked", () => {
  assert.equal(run("not json"), 2);
});
