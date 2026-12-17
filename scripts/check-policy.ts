import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { checkCommands, checkEnv, checkPackageJson } from "./policy.ts";

process.chdir(new URL("..", import.meta.url).pathname);

// Tracked plus new, non-ignored files, so a violation is caught before it is committed.
const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    encoding: "utf8",
  },
)
  .split("\0")
  .filter((file) => file !== "" && existsSync(file));

const isExecutable = (file: string) =>
  /(?:^|\/)(?:Makefile|package\.json)$|\.(?:sh|mk)$|^\.github\/workflows\/|^\.githooks\//.test(
    file,
  );

const violations: string[] = [];
const report = (file: string, found: string[]) =>
  violations.push(...found.map((message) => `${file}: ${message}`));

for (const file of [".env.example", ".env"]) {
  if (existsSync(file)) report(file, checkEnv(readFileSync(file, "utf8")));
  else if (file === ".env.example") report(file, ["file is missing"]);
}
for (const file of files) {
  if (isExecutable(file))
    report(file, checkCommands(readFileSync(file, "utf8")));
  if (basename(file) === "package.json")
    report(file, checkPackageJson(readFileSync(file, "utf8")));
}

if (violations.length > 0) {
  console.error(
    `Policy check failed:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
  );
  process.exit(1);
}
console.log(
  "Policy check passed: no cloud deployment, paid AI or disabled approval gates.",
);
