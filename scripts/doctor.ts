import { spawnSync } from "node:child_process";

interface Tool {
  name: string;
  command: [string, ...string[]];
  neededFor: string;
  required: boolean;
}

const tools: Tool[] = [
  {
    name: "git",
    command: ["git", "--version"],
    neededFor: "everything",
    required: true,
  },
  {
    name: "node",
    command: ["node", "--version"],
    neededFor: "everything",
    required: true,
  },
  {
    name: "pnpm",
    command: ["corepack", "pnpm", "--version"],
    neededFor: "everything (via corepack)",
    required: true,
  },
  {
    name: "docker",
    command: ["docker", "--version"],
    neededFor: "make infra-up",
    required: true,
  },
  {
    name: "compose",
    command: ["docker", "compose", "version", "--short"],
    neededFor: "make infra-up",
    required: true,
  },
  {
    name: "docker daemon",
    command: ["docker", "info", "--format", "{{.ServerVersion}}"],
    neededFor: "make infra-up",
    required: true,
  },
  {
    name: "gitleaks",
    command: ["gitleaks", "version"],
    neededFor: "secret scan on commit",
    required: false,
  },
  {
    name: "go",
    command: ["go", "version"],
    neededFor: "the ingestion gateway: brew install go",
    required: true,
  },
  {
    name: "k6",
    command: ["k6", "version"],
    neededFor: "load tests, Milestone 8",
    required: false,
  },
  {
    name: "ollama",
    command: ["ollama", "--version"],
    neededFor: "optional AI, Milestone 7",
    required: false,
  },
];

let missingRequired = 0;
for (const { name, command, neededFor, required } of tools) {
  const [file, ...args] = command;
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 15_000 });
  const ok = result.status === 0;
  if (!ok && required) missingRequired += 1;
  const status = ok ? "ok      " : required ? "MISSING " : "optional";
  const detail = ok
    ? result.stdout.trim().split("\n")[0]
    : `needed for: ${neededFor}`;
  console.log(`${status}  ${name.padEnd(14)} ${detail}`);
}

const email = spawnSync("git", ["config", "user.email"], {
  encoding: "utf8",
}).stdout.trim();
console.log(
  `\ngit identity for this repo: ${email || "NOT SET (git config user.email <address>)"}`,
);

if (missingRequired > 0 || email === "") process.exit(1);
