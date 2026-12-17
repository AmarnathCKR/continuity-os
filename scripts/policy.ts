/** Guardrails for the zero-cost and safety policy (spec sections 13-15, 22, 23). */

export const REQUIRED_ENV: Readonly<Record<string, string>> = {
  CLOUD_DEPLOYMENT_ALLOWED: "false",
  AI_PROVIDER: "ollama",
  AI_ALLOW_TOOL_EXECUTION: "false",
  AI_ALLOW_EXTERNAL_NETWORK: "false",
  EXPERIMENT_REQUIRE_HUMAN_APPROVAL: "true",
  RECOVERY_REQUIRE_APPROVAL: "true",
};

const FORBIDDEN_COMMANDS: readonly RegExp[] = [
  /\b(?:terraform|tofu)\b[^\n;|&]*\b(?:apply|destroy)\b/,
  /\bhelm\s+(?:install|upgrade)\b[^\n]*\bazmk8s\.io\b/,
  /\baz\s+(?:deployment|group|aks|containerapp|acr|storage|postgres|network|vm|webapp|functionapp|eventhubs|keyvault|monitor|cognitiveservices|staticwebapp)\b/,
  /\bazd\s+(?:up|provision|deploy)\b/,
];

const FORBIDDEN_PACKAGES: readonly RegExp[] = [
  /^openai$/,
  /^@anthropic-ai\//,
  /^@google\/(?:genai|generative-ai)$/,
  /^@azure\/openai$/,
  /^@ai-sdk\/(?:openai|anthropic|google|azure|amazon-bedrock)$/,
  /^cohere-ai$/,
  /^@mistralai\//,
];

export function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(
      line,
    );
    if (!match) continue;
    const value = (match[2] ?? "").replace(/\s+#.*$/, "").trim();
    values.set(match[1] as string, value.replace(/^(["'])(.*)\1$/, "$2"));
  }
  return values;
}

/** A missing value is a violation too: the check fails closed. */
export function checkEnv(text: string): string[] {
  const values = parseEnv(text);
  return Object.entries(REQUIRED_ENV)
    .filter(([key, expected]) => values.get(key) !== expected)
    .map(
      ([key, expected]) =>
        `${key} must be "${expected}", found "${values.get(key) ?? "(unset)"}"`,
    );
}

export function checkCommands(text: string): string[] {
  return text.split("\n").flatMap((line, index) => {
    if (/^\s*(?:#|\/\/)/.test(line)) return [];
    return FORBIDDEN_COMMANDS.some((pattern) => pattern.test(line))
      ? [`line ${index + 1}: cloud provisioning command: ${line.trim()}`]
      : [];
  });
}

export function checkPackageJson(text: string): string[] {
  const manifest = JSON.parse(text) as Record<
    string,
    Record<string, string> | undefined
  >;
  const names = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ].flatMap((field) => Object.keys(manifest[field] ?? {}));
  return names
    .filter((name) => FORBIDDEN_PACKAGES.some((pattern) => pattern.test(name)))
    .map((name) => `paid AI SDK dependency: ${name}`);
}
