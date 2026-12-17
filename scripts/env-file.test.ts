import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnv, upgradeEnv } from "./env-file.ts";

const EXAMPLE = `# Database
APP_PW=change_me_app
APP_URL=postgresql://app:change_me_app@localhost/db
MIG_PW=change_me_mig
MIG_URL=postgresql://mig:change_me_mig@localhost/db
APP_COPY_URL=postgresql://copy:change_me_app@localhost/db
LEVEL=info
`;

function counter() {
  let next = 0;
  return () => `secret${++next}`;
}

test("a new file repeats each generated secret consistently", () => {
  const env = createEnv(EXAMPLE, counter());
  assert.match(env, /APP_PW=secret1\nAPP_URL=postgresql:\/\/app:secret1@/);
  assert.match(env, /MIG_PW=secret2\nMIG_URL=postgresql:\/\/mig:secret2@/);
  assert.doesNotMatch(env, /change_me/);
});

test("an upgrade adds missing settings and keeps current values", () => {
  const current =
    "APP_PW=mine\nAPP_URL=postgresql://app:mine@localhost/db\nLEVEL=debug\nOLD=1";
  const { content, added, unused } = upgradeEnv(EXAMPLE, current, counter());
  assert.ok(content.startsWith(`${current}\n`));
  assert.deepEqual(added, ["MIG_PW", "MIG_URL", "APP_COPY_URL"]);
  assert.deepEqual(unused, ["OLD"]);
  assert.match(content, /MIG_PW=secret1\nMIG_URL=postgresql:\/\/mig:secret1@/);
  // Reuses the existing secret instead of inventing one that would not work.
  assert.match(content, /APP_COPY_URL=postgresql:\/\/copy:mine@/);
});

test("a complete file is unchanged", () => {
  const current = createEnv(EXAMPLE, counter());
  const result = upgradeEnv(EXAMPLE, current, counter());
  assert.equal(result.content, current);
  assert.deepEqual(result.added, []);
});
