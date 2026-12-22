import assert from "node:assert/strict";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createEnv,
  replaceEnvFile,
  setEnvValue,
  upgradeEnv,
} from "./env-file.ts";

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

test("setting a value changes only its line", () => {
  const current = "A=1\n# TOKEN=comment\nTOKEN=\nMY_TOKEN=x\nB=$&\n";
  assert.equal(
    setEnvValue(current, "TOKEN", "abc_-1"),
    "A=1\n# TOKEN=comment\nTOKEN=abc_-1\nMY_TOKEN=x\nB=$&\n",
  );
  assert.equal(setEnvValue("TOKEN=old # note", "TOKEN", "new"), "TOKEN=new");
  assert.throws(() => setEnvValue("A=1\n", "TOKEN", "x"), /make setup/);
  assert.throws(() => setEnvValue("TOKEN=\nTOKEN=\n", "TOKEN", "x"), /once/);
  // The value itself is a secret, so no error shows it.
  assert.throws(
    () => setEnvValue(current, "TOKEN", "sec\nret"),
    (error) => error instanceof Error && !error.message.includes("sec"),
  );
});

test("replacing the file keeps a link and leaves nothing behind", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "env-file-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const [shared, link] = [join(directory, "shared"), join(directory, ".env")];
  writeFileSync(shared, "A=1\n", { mode: 0o644 });
  symlinkSync(shared, link);
  replaceEnvFile(link, "A=2\n");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(shared, "utf8"), "A=2\n");
  assert.equal(statSync(shared).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(directory).sort(), [".env", "shared"]);
});
