import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkCommands,
  checkEnv,
  checkPackageJson,
  parseEnv,
  REQUIRED_ENV,
} from "./policy.ts";

const validEnv = Object.entries(REQUIRED_ENV)
  .map(([key, value]) => `${key}=${value}`)
  .join("\n");

test("parseEnv handles quotes, comments and export", () => {
  const env = parseEnv('# note\nA=1 # trailing\nexport B="two"\nC=\n');
  assert.deepEqual(
    [...env],
    [
      ["A", "1"],
      ["B", "two"],
      ["C", ""],
    ],
  );
});

test("compliant env passes", () => {
  assert.deepEqual(checkEnv(validEnv), []);
});

test("enabling cloud deployment is rejected", () => {
  const env = validEnv.replace(
    "CLOUD_DEPLOYMENT_ALLOWED=false",
    "CLOUD_DEPLOYMENT_ALLOWED=true",
  );
  assert.equal(checkEnv(env).length, 1);
});

test("missing settings fail closed", () => {
  assert.equal(checkEnv("").length, Object.keys(REQUIRED_ENV).length);
});

test("provisioning commands are rejected", () => {
  for (const command of [
    "terraform apply -auto-approve",
    "terraform -chdir=infrastructure/azure apply",
    "\taz group create --name x",
    "az aks create -n x",
    "azd up",
  ]) {
    assert.equal(checkCommands(command).length, 1, command);
  }
});

test("read-only commands and comments are allowed", () => {
  assert.deepEqual(
    checkCommands(
      "terraform validate\nterraform fmt -check\n# never run terraform apply",
    ),
    [],
  );
});

test("paid AI SDKs are rejected", () => {
  const manifest = {
    dependencies: { openai: "1", zod: "4" },
    devDependencies: { "@anthropic-ai/sdk": "1" },
  };
  assert.equal(checkPackageJson(JSON.stringify(manifest)).length, 2);
  assert.deepEqual(checkPackageJson('{"dependencies":{"zod":"4"}}'), []);
});
