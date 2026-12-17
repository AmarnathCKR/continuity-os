# Azure: NOT FOR DEPLOYMENT UNDER ZERO-COST POLICY

Design-only. Nothing here may be applied, and no Azure resource may be created, while
`CLOUD_DEPLOYMENT_ALLOWED=false`. That flag is a software guardrail, not a billing limit.
The real control is not creating resources.

Changing it requires a new ADR that replaces
[ADR-0002](../../docs/adr/0002-zero-cost-and-no-azure-deployment.md) and documents a budget.

Never commit subscription IDs, tenant secrets or billing identifiers.
