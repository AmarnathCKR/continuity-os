import { parseEnv } from "./policy.ts";

const PLACEHOLDER = /(?<==|:)change_me_\w+/g;

type Generate = () => string;

/** Replaces each change_me_* placeholder; repeated placeholders get the same value. */
export function createEnv(example: string, generate: Generate): string {
  return fill(example, new Map(), generate);
}

/** Adds settings that are missing from an existing file. Never changes or removes current ones. */
export function upgradeEnv(
  example: string,
  current: string,
  generate: Generate,
): { content: string; added: string[]; unused: string[] } {
  const expected = parseEnv(example);
  const existing = parseEnv(current);

  // A new setting may contain a secret that the current file already holds under its own name.
  const secrets = new Map<string, string>();
  for (const [key, placeholder] of expected) {
    const value = existing.get(key);
    if (value !== undefined && /^change_me_\w+$/.test(placeholder))
      secrets.set(placeholder, value);
  }

  const added = [...expected.keys()].filter((key) => !existing.has(key));
  const unused = [...existing.keys()].filter((key) => !expected.has(key));
  if (added.length === 0) return { content: current, added, unused };

  const lines = added.map((key) => `${key}=${expected.get(key)}`).join("\n");
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  return {
    content: `${current}${separator}\n# Added by make setup\n${fill(lines, secrets, generate)}\n`,
    added,
    unused,
  };
}

function fill(
  text: string,
  secrets: Map<string, string>,
  generate: Generate,
): string {
  return text.replace(PLACEHOLDER, (placeholder) => {
    const secret = secrets.get(placeholder) ?? generate();
    secrets.set(placeholder, secret);
    return secret;
  });
}
