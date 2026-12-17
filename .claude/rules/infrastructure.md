---
paths:
  - "infrastructure/**/*"
  - "deploy/**/*"
  - "helm/**/*"
  - "k8s/**/*"
  - "docker-compose*.yml"
  - "Dockerfile*"
  - "**/*.tf"
---
# Infrastructure rules — local-only policy
- Local containers and local Kubernetes clusters only. Infrastructure files may describe future Azure mappings, but must not provision anything.
- Never run `az`, `aws`, `gcloud`, `terraform plan/apply/destroy`, `pulumi up/destroy`, cloud deployment CLIs, `docker push`, or remote Helm deployments.
- Do not add credentials, remote state, cloud provider secrets, paid hosted runners, or paid service integrations.
- Terraform may be formatted and statically validated only when doing so does not initialize remote providers or contact cloud APIs. Do not apply or plan.
- Use named local cluster contexts (for example `kind-continuityos`, `k3d-continuityos`, `minikube`, `docker-desktop`) and verify the active context before any local cluster mutation.
- Set CPU, memory, storage, retention, retry, and concurrency limits for local infrastructure. Explain resource requirements in docs.
- Keep infrastructure definitions reproducible and idempotent. Document teardown for local resources only.
