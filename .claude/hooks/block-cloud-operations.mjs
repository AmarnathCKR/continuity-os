// Defense-in-depth guard for Claude Code Bash tool calls.
// This enforces the current ContinuityOS policy: local-only, zero-spend development.
// It is NOT a security sandbox and does not control commands run outside Claude Code.

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let input;
try {
  input = JSON.parse(raw || "{}");
} catch {
  console.error(
    "[ContinuityOS guard] Unable to parse hook input; blocking for safety.",
  );
  process.exit(2);
}

const toolName = input.tool_name;
const command = input.tool_input?.command;
if (toolName !== "Bash" || typeof command !== "string") process.exit(0);

const blocked = [
  // Cloud provider CLIs are prohibited, including read-only calls, to avoid accidental
  // access to billable subscriptions or environments.
  {
    pattern: /(?<![\w.-])(?:az|aws|gcloud|doctl)(?:\.exe)?\s+/i,
    reason: "Cloud provider CLI usage is disabled by the zero-spend policy.",
  },
  // Infrastructure plans can contact providers or remote state; only local formatting/static validation is allowed.
  {
    pattern: /\bterraform\b[^\n;|&]*\s(?:plan|apply|destroy|import|refresh)\b/i,
    reason: "Terraform plan/apply/destroy and provider refresh are disabled.",
  },
  {
    pattern: /\bpulumi\s+(?:preview|up|destroy|refresh)\b/i,
    reason: "Pulumi cloud operations are disabled.",
  },
  // Prevent publishing images/packages or deploying to third-party hosting.
  {
    pattern: /\bdocker\s+push\b/i,
    reason: "Pushing images to a remote registry is disabled.",
  },
  {
    pattern: /\b(?:vercel|netlify|wrangler|fly|serverless)\s+deploy\b/i,
    reason: "Cloud deployment commands are disabled.",
  },
  {
    pattern: /\bhelm\s+(?:install|upgrade|uninstall)\b/i,
    reason:
      "Helm release operations are disabled; do not mutate a remote cluster.",
  },
  // Avoid direct API calls to Azure Resource Manager from a shell command.
  {
    pattern: /https?:\/\/management\.azure\.com\b/i,
    reason: "Direct Azure Resource Manager API calls are disabled.",
  },
];

for (const item of blocked) {
  if (item.pattern.test(command)) {
    console.error(`[ContinuityOS guard] BLOCKED: ${item.reason}`);
    process.exit(2);
  }
}

// Mutating kubectl commands are allowed only when an explicit, known local context is supplied.
// Recognize --context both before and after the verb, and inspect each shell command segment.
// Never rely on whatever context happens to be active in the developer's kubeconfig.
const allowedLocalContexts =
  /^(?:kind-[A-Za-z0-9_.-]+|k3d-[A-Za-z0-9_.-]+|minikube|docker-desktop)$/;
const mutatingKubectlVerbs =
  /\b(?:apply|create|delete|patch|replace|edit|scale|rollout|annotate|label|taint)\b/i;
const commandSegments = command.split(/(?:&&|\|\||[;\n])/);
for (const segment of commandSegments) {
  if (!/\bkubectl\b/i.test(segment) || !mutatingKubectlVerbs.test(segment))
    continue;
  const contextMatch = segment.match(
    /(?:^|\s)--context(?:=|\s+)([A-Za-z0-9_.-]+)/i,
  );
  const context = contextMatch?.[1] ?? "";
  if (!allowedLocalContexts.test(context)) {
    console.error(
      "[ContinuityOS guard] BLOCKED: kubectl mutations require an explicit local context: kind-*, k3d-*, minikube, or docker-desktop.",
    );
    process.exit(2);
  }
}

process.exit(0);
