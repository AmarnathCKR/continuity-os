# Security Policy

## Supported versions

The project is under active development. Until the first stable release, security fixes are applied to the latest `main` branch. Published release support will be documented here when versioned releases begin.

## Reporting a vulnerability

Please do not disclose exploitable vulnerabilities in public GitHub issues or discussions.

Use GitHub's **Report a vulnerability** / private vulnerability reporting feature for this repository when it is enabled. If it is not enabled, contact the repository owner privately through a verified contact method listed on the GitHub organization profile. Do not include secrets, customer data, or exploit payloads in public reports.

## Security expectations

- Never commit credentials, API keys, certificates, private keys, access tokens, production data, or real user records.
- Keep sample data synthetic.
- Report tenant-isolation flaws, authorization bypasses, unsafe recovery actions, and audit tampering as security issues.
- AI-generated recommendations must not autonomously perform sensitive or irreversible operations.
