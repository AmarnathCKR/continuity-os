#!/usr/bin/env python3
"""Small, dependency-free repository hygiene validator used by GitHub Actions."""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IGNORED_PARTS = {".git", "node_modules", ".venv", "venv", "dist", "build", "target"}
SECRET_PATTERNS = [
    re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
    re.compile(r"(?i)\bAKIA[0-9A-Z]{16}\b"),
    # ContinuityOS agent credential (ADR-0008, section 7). Tests build tokens at run time.
    re.compile(r"cos_agent_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])"),
]


def tracked_files() -> list[Path]:
    result = subprocess.run(
        ["git", "ls-files", "-z"], cwd=ROOT, check=True, capture_output=True
    )
    return [ROOT / item.decode("utf-8", errors="surrogateescape") for item in result.stdout.split(b"\0") if item]


def main() -> int:
    errors: list[str] = []
    for path in tracked_files():
        if not path.is_file():
            continue
        relative = path.relative_to(ROOT)
        if any(part in IGNORED_PARTS for part in relative.parts):
            continue
        if relative.name in {".env", ".env.local", ".env.production", "id_rsa", "id_ed25519"}:
            errors.append(f"Sensitive filename is tracked: {relative}")
            continue
        if path.suffix.lower() == ".json":
            try:
                json.loads(path.read_text(encoding="utf-8"))
            except Exception as exc:  # report path and parser issue to CI
                errors.append(f"Invalid JSON in {relative}: {exc}")
        # Text-only, small-file scan. This is not a replacement for GitHub secret scanning.
        try:
            if path.stat().st_size <= 2_000_000:
                sample = path.read_text(encoding="utf-8", errors="ignore")
                for pattern in SECRET_PATTERNS:
                    if pattern.search(sample):
                        errors.append(f"Possible credential/private key material in {relative}")
                        break
        except OSError as exc:
            errors.append(f"Could not read {relative}: {exc}")

    if errors:
        print("Repository hygiene validation failed:", file=sys.stderr)
        for error in errors:
            print(f"- {error}", file=sys.stderr)
        return 1

    print("Repository hygiene validation passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
