import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createEnv, replaceEnvFile, upgradeEnv } from "./env-file.ts";

process.chdir(new URL("..", import.meta.url).pathname);

const generate = () => randomBytes(18).toString("hex");
const example = readFileSync(".env.example", "utf8");

if (!existsSync(".env")) {
  writeFileSync(".env", createEnv(example, generate), {
    mode: 0o600,
    flag: "wx",
  });
  console.log("Created .env with generated local secrets.");
} else {
  const { content, added, unused } = upgradeEnv(
    example,
    readFileSync(".env", "utf8"),
    generate,
  );
  if (added.length > 0) {
    replaceEnvFile(".env", content);
    console.log(`Added to .env: ${added.join(", ")}.`);
  } else {
    console.log(".env already has every setting; left unchanged.");
  }
  if (unused.length > 0)
    console.log(`No longer used, safe to delete: ${unused.join(", ")}.`);
}
