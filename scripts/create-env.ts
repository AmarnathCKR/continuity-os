import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

process.chdir(new URL("..", import.meta.url).pathname);

if (existsSync(".env")) {
  console.log(".env already exists; left unchanged.");
} else {
  const secrets = new Map<string, string>();
  const content = readFileSync(".env.example", "utf8").replace(
    /(?<==|:)change_me_\w+/g,
    (placeholder) => {
      const secret =
        secrets.get(placeholder) ?? randomBytes(18).toString("hex");
      secrets.set(placeholder, secret);
      return secret;
    },
  );
  writeFileSync(".env", content, { mode: 0o600, flag: "wx" });
  console.log(`Created .env with ${secrets.size} generated local secrets.`);
}
