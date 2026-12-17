# ContinuityOS — Product, Architecture, and Engineering Specification

> **Document type:** Project charter + preliminary system specification  
> **Status:** Draft v0.1 — ready for architecture and implementation planning  
> **Project:** ContinuityOS  
> **Primary objective:** Build an original, enterprise-oriented business-continuity and software-reliability platform that can be developed locally at **₹0 ongoing spend** and later deployed to Microsoft Azure only after a separate, explicit change to the zero-cost policy.  
> **Current cloud decision:** Azure Pay-As-You-Go subscription exists, but **no Azure resources are to be created or deployed** under the current requirement.  
> **Current AI decision:** Local inference only; no paid AI APIs or cloud AI endpoints.  

---

## 0. Executive decision summary

ContinuityOS is a platform for verifying whether an enterprise's critical business processes remain correct when software components fail, slow down, become unavailable, or recover in an unexpected order.

Traditional infrastructure monitoring can show that a server is healthy or that an API is responding. ContinuityOS goes one level higher: it evaluates whether business outcomes remain valid. For example, after a payment provider times out and a checkout service restarts, did the customer get charged twice? Was inventory reserved twice? Is a paid order stuck in a non-terminal state? Did the system recover without losing the evidence needed to explain what happened?

The central product mechanism is an **Executable Business Continuity Contract**. A contract defines business invariants, acceptable degradation, time objectives, evidence requirements, and permitted recovery policies. ContinuityOS evaluates these contracts against application events and controlled experiments.

### Decisions already made

| Area | Decision |
|---|---|
| Product | ContinuityOS |
| Product category | Enterprise business continuity, distributed reliability, SRE and software assurance |
| Differentiating concept | Executable business-continuity contracts tied to real event evidence and controlled recovery verification |
| Initial sample domain | E-commerce order/payment/inventory workflow, used only as a demonstration adapter |
| Architecture | Cloud-native, event-driven, multi-tenant; control-plane/data-plane separation |
| Development | Local-first using Docker Compose; Kubernetes locally in a later phase |
| Frontend | React + Next.js + TypeScript |
| Management API | Node.js + TypeScript |
| High-throughput agents/processors | Go |
| AI subsystem | Python + Ollama/local models; optional and disabled by default |
| Primary relational database | PostgreSQL |
| Event streaming | Redpanda locally (Kafka protocol compatible) |
| Analytics | ClickHouse, introduced when telemetry volume justifies it |
| Workflow orchestration | Temporal, self-hosted locally |
| Cache | Redis |
| Observability | OpenTelemetry, Prometheus, Grafana, Loki and Tempo |
| Identity | Keycloak locally; future Azure Entra ID integration behind an OIDC abstraction |
| Infrastructure | Docker Compose first; kind or k3d later; Terraform/Helm definitions kept inert until explicitly authorized |
| Hosting cost target | ₹0 |
| Paid AI/API services | Prohibited |
| Azure deployment now | Prohibited |

### Important claims policy

The platform may be designed to scale horizontally and may be tested at increasing event volumes. It must **not** claim “supports one billion users” unless a reproducible benchmark demonstrates the relevant workload, topology, hardware, test duration, error rate and latency. User count is not a meaningful capacity metric by itself. Publish measured throughput, concurrent workflows, p95/p99 latency, queue lag, resource use and failure-recovery results instead.

The project is intended to have a distinctive combination of capabilities. No public search can prove that no similar private or public implementation exists. Do not market ContinuityOS as the first or only product of its kind without a defensible, documented market review.

---

## 1. Product definition

### 1.1 One-sentence description

ContinuityOS continuously checks whether critical business workflows remain correct under failures and verifies that recovery actions restore valid business state.

### 1.2 Product thesis

An enterprise can have healthy infrastructure and still have broken business operations. ContinuityOS connects four layers that are often handled separately:

1. **Business intent:** What must always be true for a critical business process?
2. **Runtime evidence:** What did the application actually do, in what order, and across which services?
3. **Controlled failure:** What happens when a dependency, worker, network path, queue or database becomes unhealthy?
4. **Verified recovery:** Did the recovery process restore the required business invariants without introducing duplicate or irreversible side effects?

The platform should make these relationships visible, testable, auditable and repeatable.

### 1.3 Primary users

- **SRE / Reliability Engineer:** Defines reliability objectives, investigates incidents and runs controlled experiments.
- **Backend / Platform Engineer:** Connects services, instruments events and maintains integration agents.
- **Engineering Manager:** Reviews risk, recovery readiness, service dependencies and incident trends.
- **Business Systems Owner:** Defines critical process outcomes and approves high-impact recovery policies.
- **Security / Compliance Auditor:** Reviews access, evidence, approval history and tamper-evident audit records.
- **Organization Administrator:** Manages tenants, users, identity providers, roles, retention and integrations.

### 1.4 Initial demonstration scenario

The first end-to-end demonstration is an order checkout flow:

1. A customer creates an order.
2. The payment provider confirms or times out.
3. Inventory is reserved.
4. The order service emits state-change events.
5. A worker crashes or a queue is delayed.
6. The customer retries the request.
7. ContinuityOS correlates the events and evaluates the checkout contract.
8. It detects a duplicate payment, oversold inventory, missing terminal order state or a workflow that exceeds its completion objective.
9. It proposes a safe recovery plan. In the demo environment, an approved recovery workflow can run and then re-check the invariants.
10. ContinuityOS stores the evidence and presents a human-readable incident timeline.

The reference application is a test fixture, not the main product. Keep the core platform domain-neutral through adapters and contract definitions.

### 1.5 Differentiation to pursue

The differentiator is not “another dashboard”, “another chaos tool” or “another AI incident bot”. It is the relationship between:

- versioned business continuity contracts;
- real application events and causal correlation;
- deterministic invariant evaluation;
- reproducible failure experiments;
- policy-controlled recovery workflows; and
- evidence that proves whether a recovery succeeded.

Treat this as a product hypothesis to validate with users and competitive research. Avoid claiming absolute uniqueness.

---

## 2. Goals, non-goals and product principles

### 2.1 Goals

- Model critical business processes independently of a specific cloud provider.
- Collect normalized application events and telemetry.
- Correlate events across services using trace, correlation and causation identifiers.
- Let teams define versioned, executable business invariants.
- Detect violations, incomplete workflows, duplicate actions and abnormal delays.
- Run safe, reproducible failure experiments in isolated non-production environments.
- Orchestrate retries, compensating actions and recovery verification.
- Preserve an auditable evidence trail for events, decisions, approvals and actions.
- Provide multi-tenant organization and project boundaries.
- Make the system observable, testable and deployable from local development to a future cloud environment.
- Demonstrate engineering quality through documentation, ADRs, tests, threat models and published benchmarks.
- Keep all development and demonstration workflows at ₹0 ongoing service spend.

### 2.2 Non-goals for the initial release

- Proving one-billion-user capacity.
- Replacing a full enterprise observability product.
- Replacing a general-purpose workflow engine.
- Replacing a payment gateway, ERP, CRM or order-management system.
- Automatically executing destructive actions in production.
- Running chaos experiments against production by default.
- Providing financial, legal or regulatory certification.
- Supporting every cloud provider and every telemetry format in the first release.
- Training foundation models or calling paid model APIs.
- Creating Azure infrastructure under the current zero-spend requirement.
- Building all proposed microservices simultaneously before the core workflow works.

### 2.3 Engineering principles

1. **Correctness before throughput:** Preserve event identity, tenant isolation and invariant semantics before optimizing ingestion.
2. **Evidence before AI:** Every incident explanation must link to the underlying evidence. AI output is advisory and must not become the source of truth.
3. **Safe by default:** Agents are read-only initially. Fault injection is limited to explicitly registered sandbox environments.
4. **Idempotency everywhere:** Event ingestion, workflow starts and recovery operations must tolerate retries.
5. **Explicit consistency:** Each data flow must state whether it requires strong consistency, read-your-writes, ordering per aggregate or eventual consistency.
6. **Portable core:** Core interfaces should not require Azure-specific APIs.
7. **Small deployable units, not premature microservices:** Start with a modular control plane and extract services when scale, ownership or fault isolation justifies it.
8. **Measured scale:** Every performance claim must be backed by reproducible tests.
9. **Zero-cost policy is a hard product constraint:** Do not introduce an implementation dependency that requires a paid service.
10. **No arbitrary code execution:** Contract expressions and recovery steps use constrained, validated formats; never evaluate untrusted JavaScript or shell commands.

---

## 3. Core domain model and terminology

| Term | Definition |
|---|---|
| Organization / Tenant | A customer boundary. Tenant-owned records must be isolated from other tenants. |
| Project | A grouping of related systems, environments and contracts within a tenant. |
| Environment | A named deployment context, e.g. `local`, `dev`, `staging`, `sandbox`. The initial product must not register a production environment as an experiment target. |
| System | A logical business application or product being monitored. |
| Service | A runtime component within a system, e.g. `order-api`, `payment-worker`. |
| Dependency | A declared relationship between services, queues, databases or external providers. |
| Business Process | A business workflow composed of events and state transitions, e.g. `order-checkout`. |
| Contract | A versioned, executable definition of business rules and continuity objectives. |
| Invariant | A rule that must remain true, e.g. a payment cannot be captured twice for one order. |
| Event | A normalized, timestamped fact emitted by an application or agent. |
| Correlation ID | Identifier connecting events that belong to one business transaction. |
| Causation ID | Identifier of the event or command that caused a subsequent event. |
| Trace ID | Distributed tracing identifier used to connect spans across services. |
| Evidence | An immutable or append-only record supporting an evaluation, incident or recovery decision. |
| Experiment | A controlled, reproducible failure-injection run against an approved sandbox. |
| Fault | One bounded fault within an experiment, such as latency, HTTP errors, worker termination or queue delay. |
| Incident | A detected condition requiring investigation or action. |
| Recovery Plan | A versioned, policy-controlled sequence of safe steps intended to restore a valid state. |
| Approval | A recorded human authorization for an action requiring a second check. |
| Evaluation | A deterministic execution of a contract invariant against a defined evidence window. |
| Control Plane | Organization, identity, configuration, policy and lifecycle management. |
| Data Plane | Event ingestion, streaming, evaluation, experiments and recovery execution. |

### 3.1 Identifiers

- Use UUIDv7 where supported for time-sortable application-generated primary identifiers; UUIDv4 is acceptable where UUIDv7 support is unavailable.
- Public API identifiers are opaque strings and must not encode tenant names, email addresses or secrets.
- Every tenant-owned entity carries `tenant_id`.
- Every event carries an event ID plus the relevant `tenant_id`, `project_id`, `system_id` and `environment_id`.
- Every long-running action carries a stable `run_id` and an idempotency key.

---

## 4. Functional requirements

Priority values: `P0` = required for the first usable vertical slice; `P1` = next major release; `P2` = later enhancement.

### 4.1 Identity and tenant management

| ID | Priority | Requirement |
|---|---|---|
| IAM-001 | P0 | Users can sign in through a local OIDC identity provider. |
| IAM-002 | P0 | An organization can be created and have multiple members. |
| IAM-003 | P0 | Every tenant-owned API operation enforces tenant scope on the server. |
| IAM-004 | P0 | Roles are enforced through backend authorization, not UI hiding alone. |
| IAM-005 | P1 | Support organization-level SSO configuration via OIDC. |
| IAM-006 | P1 | Support service identities and revocable agent credentials. |
| IAM-007 | P2 | Support SCIM provisioning and passkeys/MFA policies through a compatible identity provider. |

Initial roles:

- `owner`: full tenant control, including member and security settings.
- `admin`: manage projects, systems, contracts, integrations and users except ownership transfer.
- `operator`: manage experiments and approved recovery workflows.
- `engineer`: read telemetry, edit draft contracts and run sandbox evaluations.
- `viewer`: read dashboards and incidents.
- `auditor`: read audit records and exported evidence; no operational actions.

Permissions should be granular internally, for example `contracts:read`, `contracts:write`, `experiments:execute`, `recovery:approve`, `recovery:execute`, `audit:read`, `members:manage`.

### 4.2 Project and system registry

| ID | Priority | Requirement |
|---|---|---|
| REG-001 | P0 | Create, list, update and archive projects. |
| REG-002 | P0 | Register a system and its environments. |
| REG-003 | P0 | Register services with owners, tags and environment associations. |
| REG-004 | P1 | Model service, queue, database and external-provider dependencies. |
| REG-005 | P1 | Visualize service dependency topology. |
| REG-006 | P2 | Discover service metadata from supported cluster or telemetry integrations. |

### 4.3 Event ingestion and correlation

| ID | Priority | Requirement |
|---|---|---|
| EVT-001 | P0 | Ingest one event or a bounded batch of events. |
| EVT-002 | P0 | Validate schema, tenant authorization, payload size and required identifiers. |
| EVT-003 | P0 | Deduplicate by event ID and configured idempotency key. |
| EVT-004 | P0 | Persist accepted events before acknowledging durable acceptance. |
| EVT-005 | P0 | Preserve event time and ingestion time separately. |
| EVT-006 | P0 | Correlate records by `correlation_id`, `causation_id` and trace context. |
| EVT-007 | P1 | Support schema versions and compatibility checks. |
| EVT-008 | P1 | Route invalid or repeatedly failing events to a dead-letter stream with reason metadata. |
| EVT-009 | P1 | Expose consumer lag and ingestion health. |
| EVT-010 | P2 | Add CDC adapters using Debezium where a supported database integration is justified. |

### 4.4 Continuity contracts and invariant evaluation

| ID | Priority | Requirement |
|---|---|---|
| CON-001 | P0 | Create and version a contract in draft state. |
| CON-002 | P0 | Validate contract YAML/JSON against a published schema. |
| CON-003 | P0 | Publish a contract version immutably. |
| CON-004 | P0 | Evaluate deterministic invariants against a bounded event window. |
| CON-005 | P0 | Record pass, fail, indeterminate and not-applicable outcomes. |
| CON-006 | P0 | Explain each violation with the rule ID and evidence references. |
| CON-007 | P1 | Support time-window and state-transition invariants. |
| CON-008 | P1 | Support per-aggregate ordering rules and late-arriving events. |
| CON-009 | P1 | Compare contract versions and show changed rule semantics. |
| CON-010 | P2 | Add reusable contract templates for domains such as orders, bookings and transfers. |

The initial expression language must be constrained (prefer CEL or a similarly sandboxed expression language). Do not use `eval`, dynamic function execution or arbitrary scripts from contracts.

### 4.5 Experiments and fault simulation

| ID | Priority | Requirement |
|---|---|---|
| EXP-001 | P0 | Create an experiment definition for a registered sandbox environment. |
| EXP-002 | P0 | Require a dry-run/preview before execution. |
| EXP-003 | P0 | Apply a strict allowlist of target services and fault types. |
| EXP-004 | P0 | Require a time limit, blast-radius limit and abort condition. |
| EXP-005 | P0 | Record the experiment seed, configuration, operator, timestamps and outcome. |
| EXP-006 | P0 | Stop the experiment and restore the sandbox to its baseline state. |
| EXP-007 | P1 | Support latency, HTTP error-rate, worker termination and queue-delay faults. |
| EXP-008 | P1 | Integrate Toxiproxy or an equivalent local network-fault proxy. |
| EXP-009 | P2 | Integrate Chaos Mesh when local Kubernetes is introduced. |

**Safety rule:** No production-target fault injection in the initial release. Reject a request if its environment is not explicitly labelled `sandbox`, `local` or `test`, or if its target is not allowlisted.

### 4.6 Recovery orchestration

| ID | Priority | Requirement |
|---|---|---|
| REC-001 | P0 | Generate a recovery proposal from a known invariant violation. |
| REC-002 | P0 | Require a human approval step for any non-read-only action in the demo. |
| REC-003 | P0 | Execute bounded retries with timeouts and idempotency. |
| REC-004 | P0 | Support compensation as a separate business operation, not a database rollback assumption. |
| REC-005 | P0 | Re-evaluate invariants after recovery. |
| REC-006 | P0 | Persist every action, result, retry and approval in the evidence trail. |
| REC-007 | P1 | Use Temporal for durable workflow state and retry scheduling. |
| REC-008 | P1 | Add cancellation, pause, resume and escalation. |
| REC-009 | P2 | Support customer-defined recovery policies and workflow templates. |

### 4.7 Incident, dashboard and reporting

- Live event stream with filters by project, system, service, environment, event type and time range.
- Incident list with severity, state, source contract, affected business process and first/last observed timestamps.
- Incident detail with correlated timeline, trace references, invariant results, related experiment and recovery history.
- System topology with dependency edges and service health indicators.
- Experiment report containing hypothesis, fault profile, observed impact, invariant results, recovery result and evidence links.
- Audit export in JSON and CSV for the initial release; signed export bundles may be added later.

### 4.8 AI investigation assistant

- AI is optional, local-only and disabled unless a local Ollama endpoint is available.
- AI may summarize evidence, group related failures, propose queries and draft a recovery plan.
- AI may not directly execute recovery actions, approve its own plan, modify contracts or initiate fault injection.
- Every AI claim should cite event IDs, incident IDs, traces or evaluation records from the local evidence store.
- If evidence is missing, the assistant must say so instead of inventing a root cause.
- Provide deterministic non-AI search and rules so the product remains fully usable without a model.

---

## 5. Non-functional requirements and measurable objectives

All values below are **initial engineering targets for local testing**, not production SLAs or demonstrated performance guarantees. Establish a baseline before changing them.

| Area | Initial target / policy | Measurement |
|---|---|---|
| API correctness | 100% of P0 API contract tests pass | Automated test report |
| Tenant isolation | No cross-tenant reads/writes in negative tests | Security integration tests |
| Event identity | Duplicate event IDs do not create duplicate accepted records | Ingestion integration tests |
| Event durability | A successful durable-acceptance response occurs only after configured persistence/acknowledgement boundary | Kill/restart tests |
| Ingestion payload | Default max event size 256 KiB; max batch 1 MiB | Request validation |
| Batch size | Default max 100 events per request | Ingestion API |
| API pagination | Default 50 records; hard max 100 | API validation |
| UI responsiveness | Main dashboard interactions target under 200 ms client-side for cached local data | Browser profiling |
| API latency | Establish local p50/p95/p99 baseline; do not claim a fixed SLA before measurement | k6 + server metrics |
| Recovery | Every action has timeout, idempotency key and audit record | Workflow tests |
| Experiment safety | No run starts without allowlisted sandbox target and abort conditions | Security tests |
| Audit integrity | Audit records are append-only through application interfaces | Integration tests |
| Availability | Local demo availability only; no external uptime claim | Local health checks |
| Accessibility | Target WCAG 2.2 AA for core user flows | Automated + manual review |
| Portability | Core services run from documented local container setup | Clean-machine setup test |
| Cost | ₹0 cloud and API spend | No cloud resources/API keys enabled |

### 5.1 SLO vocabulary

Use these terms consistently:

- **SLI:** A measured indicator, such as successful durable event acknowledgements divided by valid ingestion requests.
- **SLO:** A target for that indicator over a defined window.
- **SLA:** A contractual promise. Do not publish an SLA for a hobby/portfolio deployment.
- **RTO:** Maximum target time to restore a service after a defined failure.
- **RPO:** Maximum target data-loss window after a defined failure.

Initial demo contract example: `RTO <= 5 minutes` for a recoverable sandbox worker failure and `RPO = 0` for events already acknowledged as durably stored. These are test objectives, not a guarantee for arbitrary failures or hardware loss.

---

## 6. High-level architecture

### 6.1 Logical architecture

```mermaid
flowchart TB
  subgraph Client[User and Integration Layer]
    UI[Next.js Console]
    SDK[TypeScript SDK]
    AGENT[Go Agent]
    SAMPLE[Reference Business Application]
  end

  subgraph CP[Control Plane]
    AUTH[OIDC / Keycloak]
    API[Node.js Control API]
    REG[System and Service Registry]
    CONTRACT[Contract Registry]
    POLICY[Policy and Approval Service]
  end

  subgraph DP[Data Plane]
    INGEST[Go Ingestion Gateway]
    STREAM[Redpanda / Kafka API]
    EVAL[Contract Evaluator]
    TEMPORAL[Temporal Workflows]
    RECOVERY[Recovery Worker]
    EXP[Experiment Runner]
  end

  subgraph DATA[Persistence and Observability]
    PG[(PostgreSQL)]
    CLICK[(ClickHouse - later)]
    REDIS[(Redis)]
    OBJ[(MinIO)]
    OTEL[OpenTelemetry Collector]
    OBS[Prometheus / Grafana / Loki / Tempo]
  end

  subgraph AI[Optional Local AI]
    OLLAMA[Ollama]
    PY[Python Evidence Investigator]
  end

  UI --> AUTH
  UI --> API
  SDK --> INGEST
  AGENT --> INGEST
  SAMPLE --> SDK
  API --> REG
  API --> CONTRACT
  API --> POLICY
  API --> PG
  INGEST --> STREAM
  INGEST --> PG
  STREAM --> EVAL
  EVAL --> PG
  EVAL --> TEMPORAL
  TEMPORAL --> RECOVERY
  EXP --> STREAM
  RECOVERY --> SAMPLE
  EVAL --> OBJ
  INGEST --> OTEL
  API --> OTEL
  EVAL --> OTEL
  OTEL --> OBS
  PY --> PG
  PY --> OLLAMA
  UI --> PY
  EVAL --> CLICK
```

### 6.2 Control plane vs data plane

**Control plane** owns tenant lifecycle, identity, projects, systems, services, contracts, policies, approvals, API keys and configuration. It should be relatively low-throughput and strongly authenticated.

**Data plane** owns ingestion, event buffering, normalization, evaluation, experiments and recovery execution. It must support horizontal scaling, backpressure, retries and independent failure handling.

**Evidence plane** is a logical concern shared across the product. It stores the records that explain an event, evaluation, experiment or recovery decision. It should not depend on an AI explanation.

### 6.3 Initial deployment topology

Start with one local Docker Compose environment, not a dozen independent production services:

- `console`: Next.js web UI.
- `control-api`: modular Node.js API.
- `ingestion-gateway`: Go HTTP/gRPC service, introduced after the API/event model is stable.
- `event-worker`: Go worker for normalization and evaluation.
- `postgres`: primary transactional database.
- `redpanda`: local event streaming.
- `redis`: cache and ephemeral coordination only.
- `temporal`: workflow engine and its required persistence dependency.
- `keycloak`: local identity provider.
- `minio`: local evidence/object storage.
- `otel-collector`, `prometheus`, `grafana`, `loki`, `tempo`: observability profile.
- `ollama` and `ai-investigator`: optional profile, not started by default.

Use Compose profiles so a developer can run `core`, `observability`, `experiments` and `ai` separately. Do not start resource-heavy components by default on a low-memory machine.

### 6.4 Service extraction strategy

Do not create all services on day one. Recommended sequence:

1. Modular Node.js control plane with strict module boundaries.
2. Separate Go ingestion gateway when event throughput or backpressure isolation justifies it.
3. Separate Go contract evaluator when evaluation workload needs independent scaling.
4. Temporal recovery workers when durable recovery workflows are implemented.
5. Python AI investigator as an optional isolated service.
6. Separate analytics pipeline and ClickHouse only when PostgreSQL event querying becomes a demonstrated bottleneck.

Each extracted service must have a clear owner, API/event contract, database ownership rule, health checks, dashboards and failure-mode documentation.

---

## 7. Technology decisions and rationale

Versions should be selected from stable releases during implementation and pinned in lockfiles and container images. Do not blindly copy version numbers from an old document. Verify compatibility against official release notes before choosing versions.

| Layer | Selected technology | Reason / use |
|---|---|---|
| Web application | Next.js + React + TypeScript | Enterprise console, server rendering where useful, typed UI |
| UI styling | Tailwind CSS + accessible component primitives | Fast, consistent design system |
| Graph visualization | React Flow | Service dependency and workflow topology editing |
| Client data | TanStack Query | Server-state caching, retries and invalidation |
| Control API | Node.js + TypeScript; NestJS or Fastify selected in ADR | User's core strength and typed API ecosystem |
| Schema validation | Zod at API boundaries; JSON Schema for published payload contracts | Runtime validation and portable schemas |
| Systems services | Go | Lightweight agents, ingestion and event processing |
| AI service | Python | Local model integration and evidence retrieval |
| Local LLM runtime | Ollama | Inference without paid API calls; optional local profile |
| Primary DB | PostgreSQL | Transactions, relational model, RLS and JSONB where appropriate |
| Streaming | Redpanda locally | Kafka-compatible event stream for development |
| Workflow | Temporal self-hosted | Durable retries, waits, timers and human approval workflow |
| Cache | Redis | Short-lived cache, rate-limit counters and coordination where justified |
| Analytics | ClickHouse (later) | High-volume event analytics when needed |
| Object storage | MinIO locally | Evidence bundles, exports and artifacts |
| Identity | Keycloak | Local OIDC and role/realm integration |
| Policy | Open Policy Agent (OPA) or an equivalent policy engine | Centralized action authorization; introduce after basic RBAC |
| Secrets | Local environment secrets for development; never commit secrets | No paid external secret manager required for local-only phase |
| Containers | Docker Compose | Local reproducible stack |
| Local Kubernetes | kind or k3d | Cluster learning and Kubernetes-specific tests |
| IaC | Terraform | Future Azure deployment definitions; do not apply now |
| Packaging | Helm | Future Kubernetes deployment chart |
| GitOps | Argo CD (later, local cluster only) | Reconciliation-based deployment learning |
| Telemetry | OpenTelemetry | Vendor-neutral tracing, metrics and logs instrumentation |
| Metrics | Prometheus | Local metric storage and alert evaluation |
| Dashboards | Grafana | Operational dashboards |
| Logs | Loki | Structured log search |
| Traces | Tempo | Distributed trace storage |
| Load tests | k6 | Repeatable API and event-ingestion load tests |
| Browser tests | Playwright | End-to-end console testing |
| Unit/integration | Vitest/Jest, Go test, Testcontainers | Automated test coverage |
| API contracts | OpenAPI + protobuf/gRPC definitions | Versioned API contracts |
| Security | Trivy, Gitleaks, dependency audit tools | Container, secret and dependency hygiene; use free local scans |

### 7.1 Avoid technology for technology's sake

- Do not run PostgreSQL, MongoDB, ClickHouse and Neo4j simultaneously without a defined data need. PostgreSQL is the system of record first.
- Do not run Kafka and NATS for the same workload initially. Redpanda is the initial event bus; revisit NATS only for a concrete low-latency messaging need.
- Do not introduce GraphQL unless the UI has a demonstrated aggregation problem. REST/OpenAPI is sufficient for the first release.
- Do not add a service mesh until Kubernetes and service-to-service traffic complexity justify it.
- Do not add a vector database before evidence retrieval has an actual semantic-search use case. Start with PostgreSQL full-text search; add pgvector only if needed.
- Do not expose an AI agent with write permissions.

---

## 8. Repository and package structure

```text
continuity-os/
├── apps/
│   ├── console/                     # Next.js enterprise console
│   ├── docs-site/                   # Optional documentation site; local first
│   └── sample-commerce/             # Reference workload for demos and chaos tests
│
├── services/
│   ├── control-api/                 # Node.js / TypeScript modular API
│   ├── ingestion-gateway/           # Go event intake
│   ├── event-worker/                # Go normalization and evaluation worker
│   ├── recovery-worker/              # Temporal activity workers
│   └── ai-investigator/              # Python, local-only inference adapter
│
├── agents/
│   ├── typescript-sdk/               # App instrumentation SDK
│   └── go-agent/                     # Optional infrastructure/application agent
│
├── packages/
│   ├── api-client/                   # Generated or typed API client
│   ├── contract-schema/              # YAML/JSON schema and fixtures
│   ├── event-schema/                 # CloudEvents profile and event schemas
│   ├── shared-types/                 # Cross-package types; avoid leaking internals
│   ├── ui/                           # Shared UI components
│   └── config/                       # Shared lint/tsconfig/test configuration
│
├── infrastructure/
│   ├── compose/                      # Compose files and profiles
│   ├── docker/                       # Service Dockerfiles
│   ├── kubernetes-local/             # kind/k3d local manifests
│   ├── helm/                         # Future deployment charts
│   └── azure/                        # Terraform/Bicep only; inert until approved
│
├── observability/
│   ├── otel/                         # Collector configuration
│   ├── prometheus/                   # Scrape and alert rules
│   ├── grafana/                      # Provisioned dashboards
│   ├── loki/                         # Local log config
│   └── tempo/                        # Local trace config
│
├── testing/
│   ├── unit/
│   ├── integration/
│   ├── contract/
│   ├── e2e/
│   ├── security/
│   ├── chaos/
│   └── load/
│
├── docs/
│   ├── product/                     # PRD and user journeys
│   ├── architecture/                # C4, deployment, sequence diagrams
│   ├── adr/                         # Architecture Decision Records
│   ├── api/                         # API reference and examples
│   ├── security/                    # Threat model and security controls
│   ├── operations/                  # Runbooks and troubleshooting
│   ├── benchmarks/                  # Reproducible benchmark results
│   └── planning/                    # Roadmap and implementation plans
│
├── scripts/                         # Local developer scripts; no cloud deploy by default
├── .github/                         # Templates and optional workflows; no paid actions assumed
├── .env.example                     # Non-secret local configuration template
├── .gitignore
├── Makefile
├── package.json                     # Workspace root if using pnpm
├── pnpm-workspace.yaml
├── go.work
├── pyproject.toml
├── README.md
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE
```

Use `pnpm` workspaces for TypeScript packages if a monorepo manager is selected. Go modules and Python project configuration remain independently versioned within their directories. Avoid a single shared database schema package that forces every service to share internal implementation details.

---

## 9. Contract specification

### 9.1 Contract file format

Use YAML for authoring and validate it against a versioned JSON Schema. Store the canonical normalized form and immutable version in PostgreSQL. Contract expressions must use a safe, constrained expression language such as CEL. Never run arbitrary code from a contract.

Example: `contracts/order-checkout.contract.yaml`

```yaml
apiVersion: continuityos.io/v1alpha1
kind: BusinessContinuityContract
metadata:
  name: order-checkout
  displayName: Order Checkout Continuity
  version: 1
  owner: commerce-platform
  labels:
    domain: commerce
    criticality: high

spec:
  target:
    project: sample-commerce
    system: commerce-core
    environment: sandbox
    process: order-checkout

  eventSources:
    - type: com.continuityos.order.created
    - type: com.continuityos.payment.authorized
    - type: com.continuityos.payment.captured
    - type: com.continuityos.inventory.reserved
    - type: com.continuityos.order.completed
    - type: com.continuityos.order.failed

  correlation:
    primaryKey: correlationid
    aggregateKey: payload.orderId
    allowedLateness: 30s

  objectives:
    completionWithin: 120s
    maxDuplicatePayments: 0
    maxInventoryOversell: 0
    acknowledgedEventLoss: 0

  invariants:
    - id: payment-at-most-once
      description: A given order must not have more than one successful capture.
      severity: critical
      evaluation:
        type: aggregate_count
        groupBy: payload.orderId
        eventType: com.continuityos.payment.captured
        operator: less_than_or_equal
        threshold: 1
        window: 24h

    - id: inventory-not-oversold
      description: Reserved quantity must not exceed available quantity.
      severity: critical
      evaluation:
        type: expression
        language: cel
        expression: "state.inventoryReserved <= state.inventoryAvailable"

    - id: paid-order-reaches-terminal-state
      description: A captured payment must reach a terminal order state within the objective.
      severity: high
      evaluation:
        type: temporal_sequence
        startsWhen:
          eventType: com.continuityos.payment.captured
        mustReachOneOf:
          - com.continuityos.order.completed
          - com.continuityos.order.failed
        within: 120s

  recovery:
    mode: proposal_only
    requireHumanApproval: true
    policyRef: sandbox-commerce-recovery
    maxConcurrentRuns: 2
```

### 9.2 Contract field definitions

| Field | Type | Required | Meaning / validation |
|---|---|---:|---|
| `apiVersion` | string | Yes | Contract schema version, e.g. `continuityos.io/v1alpha1`. |
| `kind` | string | Yes | Must be `BusinessContinuityContract`. |
| `metadata.name` | DNS-like string | Yes | Stable identifier within project; lowercase letters, digits and hyphens. |
| `metadata.displayName` | string | No | Human-readable title; max 120 characters. |
| `metadata.version` | integer | Yes | Positive immutable version number. |
| `metadata.owner` | string | Yes | Team or system owner reference. |
| `metadata.labels` | map | No | Search and organization labels; keys and values bounded. |
| `spec.target.project` | string | Yes | Project identifier. |
| `spec.target.system` | string | Yes | Registered system identifier. |
| `spec.target.environment` | string | Yes | Must resolve to a registered environment; initial executable targets must be sandbox/local/test. |
| `spec.target.process` | string | Yes | Business process name. |
| `spec.eventSources` | array | Yes | Allowlisted event types used by this contract. |
| `spec.correlation.primaryKey` | string | Yes | Event correlation attribute. |
| `spec.correlation.aggregateKey` | string | Yes | Entity key used for state grouping. |
| `spec.correlation.allowedLateness` | duration | No | Late-arrival allowance; default 30 seconds for demo. |
| `spec.objectives.completionWithin` | duration | No | Time objective for process completion. |
| `spec.objectives.maxDuplicatePayments` | integer | No | Maximum accepted successful captures per order; default 0. |
| `spec.objectives.maxInventoryOversell` | integer | No | Maximum oversell; default 0. |
| `spec.objectives.acknowledgedEventLoss` | integer | No | Allowed count of lost acknowledged events; default 0. |
| `spec.invariants[].id` | string | Yes | Stable ID unique within contract version. |
| `spec.invariants[].severity` | enum | Yes | `critical`, `high`, `medium`, `low`. |
| `spec.invariants[].evaluation.type` | enum | Yes | `aggregate_count`, `expression`, `temporal_sequence`, `state_transition`. |
| `spec.recovery.mode` | enum | Yes | `disabled`, `proposal_only`, `approved_execution`. |
| `spec.recovery.requireHumanApproval` | boolean | Yes | Must be `true` for the initial release. |
| `spec.recovery.policyRef` | string | No | Reference to an approved recovery policy. |
| `spec.recovery.maxConcurrentRuns` | integer | No | Positive bounded concurrency; initial default 2. |

### 9.3 Evaluation outcomes

- `pass`: evidence is sufficient and the invariant is satisfied.
- `fail`: evidence is sufficient and the invariant is violated.
- `indeterminate`: the evaluator cannot decide because data is missing, too late, malformed or outside the permitted window.
- `not_applicable`: the contract condition did not apply to the observed workflow.

Do not treat `indeterminate` as `pass`.

---

## 10. Event model and ingestion parameters

### 10.1 Event envelope

Use a CloudEvents-inspired envelope and document ContinuityOS extension fields. A normalized event should contain:

```json
{
  "specversion": "1.0",
  "id": "0194f1a2-7e2a-7a5a-8a21-3f8a6e4e1001",
  "source": "/sample-commerce/order-api",
  "type": "com.continuityos.order.created",
  "subject": "orders/ord_12345",
  "time": "2026-12-17T12:00:00.000Z",
  "datacontenttype": "application/json",
  "dataschema": "continuityos://schemas/order-created/v1",
  "tenantid": "ten_01J...",
  "projectid": "prj_01J...",
  "systemid": "sys_01J...",
  "environmentid": "env_sandbox",
  "serviceid": "svc_order_api",
  "correlationid": "checkout_8f21",
  "causationid": "cmd_901",
  "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  "sequence": 1,
  "payload": {
    "orderId": "ord_12345",
    "customerRef": "cust_678",
    "currency": "INR",
    "amountMinor": 129900,
    "itemCount": 2
  }
}
```

Do not put payment-card numbers, secrets, passwords, access tokens or unnecessary personal data in event payloads. Use opaque references for customers and payment instruments.

### 10.2 Required event fields

- `specversion`: supported envelope version.
- `id`: globally unique event ID generated by producer.
- `source`: stable producer URI/name.
- `type`: namespaced event type.
- `time`: original event time in RFC 3339 UTC format.
- `tenantid`, `projectid`, `systemid`, `environmentid`: authorization and routing context.
- `correlationid`: business transaction or process correlation.
- `payload`: schema-validated JSON object.

Optional-but-recommended fields include `subject`, `dataschema`, `serviceid`, `causationid`, `traceparent`, `sequence` and `datacontenttype`.

### 10.3 Ingestion API defaults

These are initial configuration defaults, not maximum platform capabilities:

| Parameter | Default | Validation / notes |
|---|---:|---|
| `INGEST_MAX_EVENT_BYTES` | `262144` | 256 KiB per event; reject larger payloads with 413. |
| `INGEST_MAX_BATCH_EVENTS` | `100` | Maximum event count per request. |
| `INGEST_MAX_BATCH_BYTES` | `1048576` | 1 MiB request body by default. |
| `INGEST_REQUEST_TIMEOUT_MS` | `5000` | Initial API request timeout; tune using tests. |
| `INGEST_DEDUP_RETENTION_HOURS` | `72` | Initial dedupe-key retention; business event retention is separate. |
| `INGEST_ALLOWED_CLOCK_SKEW_SECONDS` | `300` | Flag large producer clock deviations; do not rewrite original event time. |
| `INGEST_MAX_RETRY_ATTEMPTS` | `5` | Client guidance; retries must use same event IDs. |
| `INGEST_RATE_LIMIT_PER_MINUTE` | `600` | Local default per agent credential; tune per tenant and environment. |
| `EVENT_RAW_RETENTION_DAYS` | `7` | Local default to control disk use; configurable. |

Acknowledge events only after the configured durability boundary. Document whether that boundary is PostgreSQL commit, Redpanda acknowledgement or another durable operation. If two stores are involved, implement an explicit outbox/inbox or equivalent consistency strategy rather than attempting an unsafe dual write.

### 10.4 Event processing guarantees

Do not promise magical exactly-once processing end-to-end. Design for at-least-once delivery with idempotent consumers and deduplication. State the actual guarantees at each boundary:

- producer to ingestion gateway;
- gateway to durable event storage;
- storage/outbox to stream;
- stream to evaluator;
- evaluator to incident/recovery workflow.

Use per-aggregate ordering where required. Do not assume global event ordering across partitions.

---

## 11. API specification outline

All management endpoints use `/api/v1`. Ingestion endpoints may use a separate `/ingest/v1` prefix and agent authentication.

### 11.1 Common request conventions

Headers:

- `Authorization: Bearer <OIDC access token>` for user APIs.
- `X-Request-ID: <UUID>` optional client-provided request ID; server generates one if absent.
- `Idempotency-Key: <opaque key>` required for create/execute operations that may be retried.
- `Content-Type: application/json` unless uploading a file.
- Agent ingestion uses a dedicated credential with environment-scoped permissions; do not reuse user tokens.

Common list query parameters:

| Parameter | Type | Default | Allowed / behavior |
|---|---|---:|---|
| `limit` | integer | 50 | 1–100. |
| `cursor` | string | none | Opaque pagination cursor. |
| `sort` | string | resource default | Must be from a server-side allowlist. |
| `order` | enum | `desc` | `asc` or `desc`. |
| `from` | RFC 3339 | none | Inclusive lower time bound where supported. |
| `to` | RFC 3339 | none | Exclusive upper time bound where supported. |
| `environmentId` | string | none | Filter by registered environment. |
| `systemId` | string | none | Filter by system. |
| `serviceId` | string | none | Filter by service. |
| `severity` | enum/list | none | `critical`, `high`, `medium`, `low`. |
| `status` | enum/list | none | Resource-specific states. |

Use cursor pagination for event, incident and audit data. Avoid offset pagination for high-volume tables.

### 11.2 Management endpoints

| Method | Endpoint | Purpose | Important parameters |
|---|---|---|---|
| `GET` | `/api/v1/me` | Current user and memberships | Access token |
| `GET` | `/api/v1/organizations` | List organizations for signed-in user | `limit`, `cursor` |
| `POST` | `/api/v1/organizations` | Create organization | `name`, `slug` |
| `GET` | `/api/v1/organizations/{organizationId}` | Organization details | Path ID |
| `PATCH` | `/api/v1/organizations/{organizationId}` | Update organization | `name`, `settings` |
| `GET` | `/api/v1/organizations/{organizationId}/members` | List members | `limit`, `cursor`, `role` |
| `POST` | `/api/v1/organizations/{organizationId}/members/invitations` | Invite member | `email`, `role`, `expiresAt` |
| `PATCH` | `/api/v1/organizations/{organizationId}/members/{memberId}` | Change role/status | `role`, `status` |
| `GET` | `/api/v1/projects` | List projects | `organizationId`, common list parameters |
| `POST` | `/api/v1/projects` | Create project | `organizationId`, `name`, `slug`, `description` |
| `GET` | `/api/v1/projects/{projectId}` | Get project | Path ID |
| `PATCH` | `/api/v1/projects/{projectId}` | Update project | `name`, `description`, `status` |
| `GET` | `/api/v1/systems` | List systems | `projectId`, common filters |
| `POST` | `/api/v1/systems` | Register system | `projectId`, `name`, `slug`, `owner`, `tags` |
| `GET` | `/api/v1/systems/{systemId}` | System details | Path ID |
| `PATCH` | `/api/v1/systems/{systemId}` | Update system | `name`, `owner`, `tags`, `status` |
| `GET` | `/api/v1/environments` | List environments | `systemId`, `projectId` |
| `POST` | `/api/v1/environments` | Register environment | `systemId`, `name`, `kind`, `regionLabel` |
| `GET` | `/api/v1/services` | List services | `systemId`, `environmentId` |
| `POST` | `/api/v1/services` | Register service | `systemId`, `name`, `owner`, `environmentIds`, `tags` |
| `GET` | `/api/v1/dependencies` | List dependency edges | `systemId`, `environmentId` |
| `POST` | `/api/v1/dependencies` | Declare dependency | `sourceServiceId`, `targetRef`, `dependencyType`, `criticality` |
| `GET` | `/api/v1/contracts` | List contracts | `projectId`, `systemId`, `status` |
| `POST` | `/api/v1/contracts` | Create draft contract | `projectId`, `systemId`, `name`, `document` |
| `GET` | `/api/v1/contracts/{contractId}` | Contract details | Path ID |
| `PUT` | `/api/v1/contracts/{contractId}/versions/{version}` | Store draft version | `document`, `changeSummary` |
| `POST` | `/api/v1/contracts/{contractId}/validate` | Validate document | `document` or saved draft reference |
| `POST` | `/api/v1/contracts/{contractId}/publish` | Publish immutable version | `version`, `reviewerNote` |
| `GET` | `/api/v1/events` | Query accepted events | Common list filters, `correlationId`, `eventType` |
| `POST` | `/api/v1/experiments` | Create experiment draft | `environmentId`, `definition` |
| `POST` | `/api/v1/experiments/{experimentId}/dry-run` | Validate scope and risk | Path ID |
| `POST` | `/api/v1/experiments/{experimentId}/runs` | Execute sandbox experiment | `Idempotency-Key`, `approvalId` where required |
| `GET` | `/api/v1/experiments/{experimentId}/runs` | List experiment runs | Common list parameters |
| `GET` | `/api/v1/experiment-runs/{runId}` | Get run and timeline | Path ID |
| `POST` | `/api/v1/experiment-runs/{runId}/abort` | Stop experiment | `reason` |
| `GET` | `/api/v1/incidents` | List incidents | `severity`, `status`, `systemId`, time filters |
| `GET` | `/api/v1/incidents/{incidentId}` | Incident detail | Path ID |
| `POST` | `/api/v1/incidents/{incidentId}/acknowledge` | Acknowledge incident | `note` |
| `POST` | `/api/v1/incidents/{incidentId}/resolve` | Resolve incident | `resolutionSummary`, `evidenceRefs` |
| `POST` | `/api/v1/incidents/{incidentId}/recovery-proposals` | Generate/store proposal | `policyRef`, optional context |
| `POST` | `/api/v1/recovery-runs/{runId}/approve` | Human approval | `decision`, `comment`, approval token |
| `POST` | `/api/v1/recovery-runs/{runId}/reject` | Reject proposal | `reason` |
| `GET` | `/api/v1/recovery-runs/{runId}` | Recovery execution detail | Path ID |
| `GET` | `/api/v1/evidence/{evidenceId}` | Evidence metadata/content | Path ID and download scope |
| `GET` | `/api/v1/audit-events` | Query audit records | Common list filters, actor, action |
| `GET` | `/api/v1/health/live` | Liveness check | None |
| `GET` | `/api/v1/health/ready` | Readiness/dependency check | None |

### 11.3 Ingestion endpoints

`POST /ingest/v1/events`

Request body:

```json
{
  "events": [
    {
      "specversion": "1.0",
      "id": "0194f1a2-7e2a-7a5a-8a21-3f8a6e4e1001",
      "source": "/sample-commerce/order-api",
      "type": "com.continuityos.order.created",
      "time": "2026-12-17T12:00:00.000Z",
      "tenantid": "ten_demo",
      "projectid": "prj_demo",
      "systemid": "sys_commerce",
      "environmentid": "env_sandbox",
      "correlationid": "checkout_8f21",
      "payload": { "orderId": "ord_12345", "amountMinor": 129900 }
    }
  ]
}
```

Success response (example):

```json
{
  "requestId": "req_01J...",
  "accepted": 1,
  "duplicates": 0,
  "rejected": 0,
  "items": [
    { "eventId": "0194f1a2-7e2a-7a5a-8a21-3f8a6e4e1001", "status": "accepted" }
  ]
}
```

Partial validation failures should return item-level status and a clear reason. A batch must not silently drop an invalid event. Document whether a request is atomic or partially accepted; the recommended initial behavior is per-item acceptance with an aggregate response and durable status for each accepted event.

### 11.4 Error response format

```json
{
  "error": {
    "code": "CONTRACT_VALIDATION_FAILED",
    "message": "Contract contains an invalid invariant expression.",
    "requestId": "req_01J...",
    "details": [
      {
        "path": "spec.invariants[0].evaluation.expression",
        "code": "EXPRESSION_SYNTAX_ERROR"
      }
    ]
  }
}
```

Use stable machine-readable error codes. Never expose stack traces, SQL, filesystem paths, secret values or internal tokens to clients.

### 11.5 API design rules

- Use plural nouns and consistent resource nesting.
- Use `POST` for commands with side effects and `GET` for reads.
- Use `PATCH` for partial updates and `PUT` for replacing a versioned document.
- Use optimistic concurrency with `ETag`/`If-Match` or a `version` field for editable contracts and policies.
- Require an idempotency key for run creation, invitations and recovery actions.
- Return `202 Accepted` for durable asynchronous work and expose a run resource to poll/subscribe to.
- Do not put tenant identity in a trusted client-controlled header. Derive it from authorization and resource membership, then verify the requested resource belongs to it.
- Generate OpenAPI definitions from source or maintain them as first-class versioned artifacts.

---

## 12. Data model and database design

PostgreSQL is the initial system of record. Use migrations and explicit ownership boundaries. All tenant-owned tables include `tenant_id` and appropriate composite indexes. Enforce row-level security (RLS) as an additional protection layer, not as a substitute for authorization checks.

### 12.1 Core tables

| Table | Key columns / fields | Notes |
|---|---|---|
| `organizations` | `id`, `name`, `slug`, `status`, `created_at`, `updated_at` | Organization root. |
| `users` | `id`, `oidc_subject`, `email`, `display_name`, `status`, timestamps | Store identity reference, not password when using Keycloak. |
| `memberships` | `id`, `tenant_id`, `user_id`, `role`, `status`, timestamps | Unique (`tenant_id`, `user_id`). |
| `projects` | `id`, `tenant_id`, `name`, `slug`, `description`, `status`, timestamps | Unique slug per tenant. |
| `systems` | `id`, `tenant_id`, `project_id`, `name`, `slug`, `owner`, `tags`, timestamps | Project-owned system. |
| `environments` | `id`, `tenant_id`, `system_id`, `name`, `kind`, `region_label`, `status` | `kind`: local/dev/test/sandbox/staging/production. |
| `services` | `id`, `tenant_id`, `system_id`, `name`, `owner`, `metadata`, `status` | Registered logical services. |
| `dependencies` | `id`, `tenant_id`, `source_service_id`, `target_type`, `target_ref`, `dependency_type`, `criticality` | Directed service/dependency edge. |
| `contracts` | `id`, `tenant_id`, `project_id`, `system_id`, `name`, `status`, `current_version` | Contract identity. |
| `contract_versions` | `id`, `tenant_id`, `contract_id`, `version`, `document_json`, `schema_version`, `published_at`, `checksum` | Immutable after publish. |
| `event_inbox` | `id`, `tenant_id`, `event_id`, `source`, `type`, `event_time`, `received_at`, `payload`, `status`, `correlation_id` | Idempotent event intake / durable inbox. Partition when volume justifies it. |
| `event_outbox` | `id`, `tenant_id`, `aggregate_type`, `aggregate_id`, `event_type`, `payload`, `published_at` | Transactional outbox for internal events. |
| `invariant_evaluations` | `id`, `tenant_id`, `contract_version_id`, `invariant_id`, `correlation_id`, `result`, `evaluated_at`, `evidence_refs` | Deterministic evaluation result. |
| `experiments` | `id`, `tenant_id`, `environment_id`, `name`, `definition_json`, `status`, `created_by` | Experiment definition. |
| `experiment_runs` | `id`, `tenant_id`, `experiment_id`, `seed`, `started_at`, `ended_at`, `status`, `abort_reason` | Immutable run history. |
| `incidents` | `id`, `tenant_id`, `system_id`, `environment_id`, `severity`, `status`, `title`, `first_seen_at`, `last_seen_at` | Incident lifecycle. |
| `recovery_plans` | `id`, `tenant_id`, `incident_id`, `version`, `plan_json`, `status`, `created_by` | Proposal and revision history. |
| `recovery_runs` | `id`, `tenant_id`, `recovery_plan_id`, `workflow_id`, `status`, `started_at`, `ended_at` | Link to Temporal workflow. |
| `approvals` | `id`, `tenant_id`, `subject_type`, `subject_id`, `approver_id`, `decision`, `comment`, `created_at` | Approval evidence. |
| `evidence_objects` | `id`, `tenant_id`, `kind`, `storage_key`, `content_type`, `size_bytes`, `checksum`, `created_at` | Metadata for MinIO object. |
| `audit_events` | `id`, `tenant_id`, `actor_type`, `actor_id`, `action`, `resource_type`, `resource_id`, `request_id`, `metadata`, `created_at` | Append-only application audit stream. |
| `agent_credentials` | `id`, `tenant_id`, `environment_id`, `service_id`, `token_hash`, `scopes`, `expires_at`, `revoked_at` | Store only a hash of credential secret. |

### 12.2 Important constraints

- Unique: (`tenant_id`, `slug`) for projects and systems where applicable.
- Unique: (`tenant_id`, `contract_id`, `version`) for contract versions.
- Unique: (`tenant_id`, `event_id`) for accepted event identity.
- Unique: (`tenant_id`, `idempotency_key`, `operation_scope`) within its retention window.
- Foreign keys must include tenant-consistency checks where practical, or use composite foreign keys such as (`tenant_id`, `project_id`).
- All timestamps stored in UTC using `timestamptz`.
- Monetary values are integer minor units plus ISO currency code; never floating-point money.
- Use JSONB for bounded event payloads/metadata where flexibility helps, but keep fields used for joins, authorization and sorting as typed columns.
- Published contract versions and audit events must not be updated through normal application paths.

### 12.3 Index strategy

Initial indexes (validate with `EXPLAIN ANALYZE` against representative data):

- `memberships (tenant_id, user_id)` unique.
- `projects (tenant_id, status, created_at DESC)`.
- `systems (tenant_id, project_id, status)`.
- `services (tenant_id, system_id, status)`.
- `event_inbox (tenant_id, event_time DESC, id DESC)`.
- `event_inbox (tenant_id, correlation_id, event_time)`.
- `event_inbox (tenant_id, type, event_time DESC)`.
- `invariant_evaluations (tenant_id, result, evaluated_at DESC)`.
- `incidents (tenant_id, status, severity, last_seen_at DESC)`.
- `experiment_runs (tenant_id, experiment_id, started_at DESC)`.
- `audit_events (tenant_id, created_at DESC, id DESC)`.

Large event/audit tables may later use time partitioning and retention jobs. Do not partition prematurely; prove the maintenance and query benefit first.

### 12.4 Tenant isolation

- Obtain tenant context from verified user membership or agent credential.
- Require explicit tenant scope in service/repository calls.
- Add PostgreSQL RLS policies using transaction-local tenant context.
- Never rely on frontend-supplied `tenant_id` as authorization.
- Test cross-tenant reads, writes, joins, exports and background workers.
- Workers must carry tenant context explicitly; do not reuse a global database session with stale tenant context.
- Cache keys always include tenant ID and relevant resource version.

---

## 13. Failure simulation and experiment design

### 13.1 Supported initial fault types

| Fault type | Parameters | Initial safety limit |
|---|---|---|
| `latency` | `delayMs`, `jitterMs`, `targetServiceId`, `durationSeconds` | Sandbox only; delay bounded by policy. |
| `http_error_rate` | `statusCode`, `percentage`, `targetServiceId`, `durationSeconds` | Sandbox only; percentage 0–100. |
| `worker_termination` | `targetWorker`, `graceful`, `durationSeconds` | Only disposable test worker. |
| `queue_delay` | `delayMs`, `queueName`, `durationSeconds` | Local/sandbox queue only. |
| `dependency_unavailable` | `dependencyRef`, `durationSeconds` | Proxy-controlled sandbox dependency only. |

Do not expose arbitrary shell command injection or host process termination as a user-configurable fault.

### 13.2 Experiment definition example

```yaml
apiVersion: continuityos.io/v1alpha1
kind: ResilienceExperiment
metadata:
  name: checkout-payment-timeout
  owner: commerce-platform
spec:
  target:
    project: sample-commerce
    system: commerce-core
    environment: sandbox
    allowedServices:
      - payment-adapter
      - order-api
  hypothesis: "Checkout completes safely when the payment adapter responds slowly."
  faults:
    - type: latency
      targetServiceId: payment-adapter
      parameters:
        delayMs: 2500
        jitterMs: 250
        durationSeconds: 30
  durationSeconds: 30
  observationWindowSeconds: 120
  maxConcurrentFaults: 1
  abortConditions:
    - type: invariant_severity
      value: critical
    - type: error_rate
      greaterThan: 0.50
  recovery:
    automaticRollback: true
    requireHumanApproval: true
  evidence:
    captureTraces: true
    captureLogs: true
    captureMetrics: true
    captureEventTimeline: true
```

### 13.3 Experiment parameters

| Parameter | Type | Initial default | Validation |
|---|---|---:|---|
| `environment` | string | required | Must be `local`, `test` or `sandbox` for execution. |
| `durationSeconds` | integer | 30 | 1–300 for initial MVP. |
| `observationWindowSeconds` | integer | 120 | 1–900 for initial MVP. |
| `maxConcurrentFaults` | integer | 1 | 1–2 for initial MVP. |
| `delayMs` | integer | 1000 | 0–5000 for initial latency fault. |
| `jitterMs` | integer | 0 | 0–1000. |
| `percentage` | number | 10 | 0–100. |
| `statusCode` | integer | 503 | Allowlist 500–599 for synthetic error fault. |
| `requireHumanApproval` | boolean | true | True for initial product. |
| `automaticRollback` | boolean | true | Must be true for faults that support rollback. |
| `randomSeed` | integer | generated | Persist to make experiment reproducible where possible. |

### 13.4 Mandatory experiment gates

1. User has `experiments:execute` permission.
2. Environment is marked as sandbox/test/local and is not production.
3. Every target resource is registered and allowlisted.
4. Dry-run validation succeeds.
5. Duration, target count and fault count are under configured limits.
6. Abort conditions exist and are valid.
7. Recovery/rollback procedure is configured.
8. Approval exists if policy requires it.
9. Experiment runner has only the specific permissions needed for the target.
10. Start, progress, abort and finish events are written to audit/evidence storage.

---

## 14. Recovery workflow design

### 14.1 Recovery action model

Each recovery action must declare:

- stable `actionId`;
- `actionType` from a server-side allowlist;
- target resource reference;
- preconditions;
- input schema;
- timeout;
- maximum attempts;
- retry backoff;
- idempotency key derivation;
- compensation action if applicable;
- approval requirement;
- success condition;
- evidence expected after execution.

Do not allow a recovery plan to contain arbitrary URLs, shell commands or unreviewed executable code. Actions should map to prebuilt adapters with typed parameters.

### 14.2 Retry defaults

| Parameter | Initial default | Notes |
|---|---:|---|
| `RECOVERY_MAX_ATTEMPTS` | 5 | Total attempts, including first attempt. |
| `RECOVERY_INITIAL_BACKOFF_MS` | 500 | Initial delay. |
| `RECOVERY_MAX_BACKOFF_MS` | 30000 | Upper bound. |
| `RECOVERY_BACKOFF_MULTIPLIER` | 2.0 | Exponential multiplier. |
| `RECOVERY_JITTER_PERCENT` | 20 | Add randomized jitter. |
| `RECOVERY_ACTION_TIMEOUT_MS` | 10000 | Per-action default; action can set a stricter bound. |
| `RECOVERY_WORKFLOW_TIMEOUT_SECONDS` | 300 | Initial demo workflow limit. |
| `RECOVERY_REQUIRE_APPROVAL` | true | Never disable globally in the initial release. |

Retries must stop for non-retryable errors, failed preconditions, expired approvals and exhausted attempts. Compensation is a business operation (for example, refund payment or release inventory), not an assumption that an external side effect can be rolled back.

### 14.3 Recovery state machine

```mermaid
stateDiagram-v2
  [*] --> Proposed
  Proposed --> AwaitingApproval
  AwaitingApproval --> Rejected
  AwaitingApproval --> Approved
  Proposed --> Approved: policy allows no approval
  Approved --> Running
  Running --> Verifying
  Running --> Failed
  Running --> Cancelled
  Verifying --> Succeeded
  Verifying --> Failed
  Failed --> Proposed: revised plan
  Rejected --> [*]
  Succeeded --> [*]
  Cancelled --> [*]
```

### 14.4 Recovery safety

- Never let an AI model approve or execute its own plan.
- Use least-privilege credentials for each action adapter.
- Require approval for refunds, data mutation, account disablement or other irreversible/high-impact operations.
- Make retries safe through idempotency keys and state checks.
- Record who approved, what was approved, policy version, action inputs (redacted), outputs and verification result.
- If the platform cannot prove the outcome, report `unknown` or `indeterminate`, not success.

---

## 15. AI investigator — local-only specification

### 15.1 Functional boundary

The AI investigator is a read-only evidence assistant. It may retrieve evidence, summarize incidents and draft recommendations. It may not execute operational tools.

### 15.2 Local runtime

- Runtime: Ollama on the developer machine.
- Default state: disabled.
- Network: bind to local/container network only; do not expose the Ollama port publicly.
- No cloud model fallback.
- No API key field required for the local profile.
- Model is selected locally based on available hardware; do not hardcode a model as universally suitable.
- The system must work with AI disabled.

### 15.3 Configuration

| Parameter | Example/default | Meaning |
|---|---|---|
| `AI_ENABLED` | `false` | Master feature flag; must remain false unless local model is intentionally started. |
| `AI_PROVIDER` | `ollama` | Only supported provider in the zero-cost profile. |
| `OLLAMA_BASE_URL` | `http://ollama:11434` | Internal Compose URL; local host may use `http://localhost:11434`. |
| `OLLAMA_MODEL` | empty | Explicit local model tag selected by developer. |
| `AI_REQUEST_TIMEOUT_MS` | `60000` | Bounded request timeout; adjust for local hardware. |
| `AI_MAX_CONTEXT_CHARS` | `24000` | Initial context budget; later use model token accounting. |
| `AI_TEMPERATURE` | `0.1` | Low-variance incident summaries; still non-deterministic. |
| `AI_MAX_OUTPUT_TOKENS` | `1200` | Initial response limit. |
| `AI_ALLOW_TOOL_EXECUTION` | `false` | Must remain false. |
| `AI_ALLOW_EXTERNAL_NETWORK` | `false` | No external inference calls. |

### 15.4 Evidence-grounding contract

Every generated incident report should include:

- incident ID;
- time range queried;
- event IDs and evaluation IDs used;
- trace/span references where available;
- a list of observed facts;
- a separate list of hypotheses;
- confidence/uncertainty statement;
- missing evidence;
- suggested next read-only queries.

The UI should distinguish facts from hypotheses. AI output should be stored with model name, local model version/tag, prompt version, evidence references and generation timestamp to make investigations auditable.

### 15.5 Prompt-injection protection

Treat logs, event payloads, trace attributes, external error messages and uploaded artifacts as untrusted data. They must never override system instructions or authorize actions. Use structured evidence extraction and strict output schemas. Do not pass secrets or unnecessary personal information to the model.

---

## 16. Security and privacy requirements

### 16.1 Authentication and authorization

- OIDC authorization-code flow with PKCE for browser clients.
- Short-lived access tokens; refresh token handling delegated to the identity provider where possible.
- Backend verifies signature, issuer, audience, expiry and required scopes.
- RBAC permissions enforced server-side on every sensitive operation.
- Agent credentials are environment- and service-scoped, revocable and stored hashed.
- Administrative and approval actions generate audit records.
- Production identity provider integration is future work; Keycloak is local development identity.

### 16.2 Data protection

- Use TLS in any non-loopback deployment.
- Encrypt local secrets at rest through OS/device controls; never commit real secrets.
- Do not store payment-card data or authentication secrets in evidence payloads.
- Redact authorization headers, cookies, passwords, tokens and configured sensitive fields from logs.
- Validate uploads by size, MIME type and file signature where relevant.
- Apply retention and deletion policies to event payloads and evidence objects.
- Minimize personal data and use opaque subject references.

### 16.3 Threat model checklist

Threats to review in `docs/security/threat-model.md`:

- cross-tenant data leakage;
- stolen agent credentials;
- malicious event payloads;
- oversized event/batch denial of service;
- poisoned log or trace content targeting the AI assistant;
- unauthorized experiment target;
- unsafe recovery action;
- replay or duplicate action;
- approval spoofing or reuse;
- compromised dependency/container image;
- secrets committed to Git;
- SSRF through integration configuration;
- SQL/NoSQL injection and unsafe expression evaluation;
- privilege escalation through background workers;
- evidence tampering or unauthorized export.

### 16.4 Security verification

- SAST and dependency scanning in local development.
- Container image scanning before release.
- Secret scanning before each commit.
- API authorization tests for every role and tenant boundary.
- Negative tests for environment allowlisting and recovery permissions.
- Fuzz or property-based tests for event and contract parsers where practical.
- Document a responsible disclosure process in `SECURITY.md`.

---

## 17. Observability design

Instrument services with OpenTelemetry and use a consistent semantic convention. Include `service.name`, `service.version`, `deployment.environment`, `tenant.id` (only where safe and cardinality is controlled), `system.id`, `correlation.id` and `request.id` as appropriate. Avoid putting customer email or arbitrary payload fields into metric labels.

### 17.1 Required metrics

| Metric | Type | Labels / meaning |
|---|---|---|
| `continuity_ingest_requests_total` | Counter | result, environment, service |
| `continuity_ingest_events_total` | Counter | accepted/rejected/duplicate |
| `continuity_ingest_event_bytes` | Histogram | Event payload size |
| `continuity_ingest_request_duration_seconds` | Histogram | API ingestion latency |
| `continuity_event_processing_lag_seconds` | Gauge/Histogram | Event time to processing time |
| `continuity_contract_evaluations_total` | Counter | contract, result, severity |
| `continuity_invariant_violations_total` | Counter | invariant ID, severity |
| `continuity_evaluation_duration_seconds` | Histogram | Evaluation duration |
| `continuity_experiment_runs_total` | Counter | status, fault type |
| `continuity_experiment_abort_total` | Counter | abort reason |
| `continuity_recovery_runs_total` | Counter | status, policy |
| `continuity_recovery_action_duration_seconds` | Histogram | action type, result |
| `continuity_recovery_retries_total` | Counter | action type, retryable |
| `continuity_dead_letter_events` | Gauge | stream/consumer |
| `continuity_temporal_workflow_failures_total` | Counter | workflow type, reason |

### 17.2 Logging

Use structured JSON logs with:

- `timestamp`;
- `level`;
- `service`;
- `version`;
- `environment`;
- `request_id`;
- `trace_id`;
- `span_id`;
- `tenant_id` (where permitted);
- `correlation_id`;
- `event_id`;
- `message`;
- `error_code` and sanitized error details.

Never log bearer tokens, credentials, full payment payloads, passwords, personal identifiers not needed for troubleshooting, or raw secrets.

### 17.3 Dashboards

1. Platform overview: service availability, request rate, error rate, resource usage.
2. Ingestion: accepted/rejected/duplicate rate, request latency, event size, backlog.
3. Event stream: partition throughput, consumer lag, dead letters.
4. Contract health: evaluations, violations, indeterminate outcomes, evaluation latency.
5. Experiments: active run, target scope, fault status, aborts and result.
6. Recovery: pending approvals, retries, action duration, successful/failed/indeterminate outcomes.
7. Tenant view: per-tenant usage and quotas without exposing other tenant data.

---

## 18. Reliability, consistency and scaling strategy

### 18.1 Resilience patterns

- Timeouts on every network call.
- Bounded retries with exponential backoff and jitter.
- Circuit breakers for external dependencies.
- Bulkheads between ingestion, evaluation, AI and recovery workloads.
- Backpressure instead of unbounded in-memory queues.
- Dead-letter handling with replay tooling and audit.
- Idempotent consumers and action adapters.
- Transactional outbox/inbox where database writes and event publishing must be coordinated.
- Graceful shutdown and readiness/liveness probes.
- Schema compatibility tests for event and API changes.

### 18.2 Partitioning strategy

- Partition event streams by a stable aggregate key such as `orderId` or `processInstanceId` when per-aggregate ordering is required.
- Avoid a single hot partition by reviewing key distribution.
- Keep tenant fairness in mind; apply tenant quotas and bounded per-tenant concurrency.
- Partition large storage tables by time only after measuring query and maintenance needs.
- Use separate consumer groups for independent processing functions.

### 18.3 Multi-tenant isolation and noisy-neighbor controls

Initial configuration parameters:

| Parameter | Initial default | Purpose |
|---|---:|---|
| `TENANT_MAX_ACTIVE_EXPERIMENTS` | 2 | Prevent one tenant consuming all experiment capacity. |
| `TENANT_MAX_CONCURRENT_RECOVERIES` | 5 | Bound recovery worker use. |
| `TENANT_INGEST_RATE_PER_MINUTE` | 600 | Initial local rate policy; tune with tests. |
| `TENANT_MAX_REGISTERED_SERVICES` | 100 | Demo quota, not a product ceiling. |
| `TENANT_MAX_ACTIVE_CONTRACTS` | 100 | Demo quota, not a product ceiling. |
| `TENANT_EVENT_RETENTION_DAYS` | 7 | Local default; future customer policy. |
| `TENANT_MAX_EVIDENCE_OBJECT_MB` | 25 | Initial object-size limit. |

Quotas are enforced in the application and should be configurable per plan/tenant. Do not rely on frontend checks.

### 18.4 Multi-region future architecture

Future design, not initial implementation:

- Regional ingestion endpoints.
- Tenant home-region policy for data residency.
- Explicit event replication strategy and ordering semantics.
- Regional control-plane replicas or a documented single-writer control plane.
- Recovery orchestration that avoids duplicate cross-region execution.
- Disaster-recovery runbooks with tested RTO/RPO.
- Conflict handling for tenant configuration updates.

Do not claim active-active correctness until write ownership, idempotency, event replication, conflict resolution and recovery behavior are designed and tested.

### 18.5 Benchmark methodology

Each benchmark must publish:

- source commit hash;
- hardware and operating system;
- CPU, memory and storage details;
- container limits and replica counts;
- database, stream and software versions;
- dataset shape and event payload size;
- event key distribution;
- duration and warm-up period;
- throughput (events/sec and workflows/sec);
- p50, p95 and p99 latency;
- error and duplicate rates;
- consumer lag and queue depth;
- resource use and storage growth;
- failure scenarios and recovery outcomes.

Suggested staged local experiments: 1k, 10k and 100k simulated concurrent workflows only if the developer hardware can sustain them. Event ingestion can be benchmarked separately at 10k, 100k and 1M synthetic events, with honest reporting of whether the test was memory-bound, CPU-bound, disk-bound or broker-bound. These are test scenarios, not capacity assertions.

---

## 19. Configuration reference

The following is a starter `.env.example`. It contains local development values only. Replace credentials before any shared environment and never commit a real `.env` file.

```dotenv
# Application
APP_ENV=local
APP_NAME=continuityos
APP_VERSION=0.1.0
LOG_LEVEL=info
TZ=UTC

# Web console
WEB_PORT=3000
NEXT_PUBLIC_API_BASE_URL=http://localhost:8080

# Control API
CONTROL_API_HOST=0.0.0.0
CONTROL_API_PORT=8080
CONTROL_API_BASE_PATH=/api/v1
REQUEST_TIMEOUT_MS=10000
CORS_ALLOWED_ORIGINS=http://localhost:3000

# PostgreSQL - local Docker only
POSTGRES_HOST=postgres
POSTGRES_PORT=5432
POSTGRES_DB=continuityos
POSTGRES_USER=continuityos_dev
POSTGRES_PASSWORD=change_me_local_only
DATABASE_URL=postgresql://continuityos_dev:change_me_local_only@postgres:5432/continuityos
DB_POOL_MIN=2
DB_POOL_MAX=10
DB_STATEMENT_TIMEOUT_MS=10000

# Redis - cache/ephemeral coordination
REDIS_URL=redis://redis:6379/0
REDIS_KEY_PREFIX=continuityos:local:

# Redpanda / Kafka API
KAFKA_BROKERS=redpanda:9092
KAFKA_CLIENT_ID=continuityos-local
KAFKA_CONSUMER_GROUP=continuityos-event-evaluator
KAFKA_TOPIC_EVENTS=continuity.events.v1
KAFKA_TOPIC_DEAD_LETTER=continuity.events.dlq.v1
KAFKA_ACKS=all
KAFKA_AUTO_CREATE_TOPICS=false

# Ingestion limits
INGEST_MAX_EVENT_BYTES=262144
INGEST_MAX_BATCH_EVENTS=100
INGEST_MAX_BATCH_BYTES=1048576
INGEST_REQUEST_TIMEOUT_MS=5000
INGEST_DEDUP_RETENTION_HOURS=72
INGEST_ALLOWED_CLOCK_SKEW_SECONDS=300
INGEST_MAX_RETRY_ATTEMPTS=5
INGEST_RATE_LIMIT_PER_MINUTE=600
EVENT_RAW_RETENTION_DAYS=7

# Temporal
TEMPORAL_ADDRESS=temporal:7233
TEMPORAL_NAMESPACE=continuityos-local
TEMPORAL_TASK_QUEUE=continuityos-recovery
TEMPORAL_WORKFLOW_TIMEOUT_SECONDS=300

# Keycloak / OIDC local
OIDC_ISSUER_URL=http://keycloak:8080/realms/continuityos
OIDC_CLIENT_ID=continuityos-console
OIDC_AUDIENCE=continuityos-api
OIDC_REDIRECT_URI=http://localhost:3000/auth/callback

# Local object storage (MinIO)
OBJECT_STORAGE_ENDPOINT=http://minio:9000
OBJECT_STORAGE_BUCKET=continuityos-evidence
OBJECT_STORAGE_REGION=local
OBJECT_STORAGE_ACCESS_KEY=continuityos_local
OBJECT_STORAGE_SECRET_KEY=change_me_local_only
OBJECT_STORAGE_USE_SSL=false

# OpenTelemetry
OTEL_SERVICE_NAMESPACE=continuityos
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
OTEL_EXPORTER_OTLP_PROTOCOL=grpc
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=1.0

# AI - local only and disabled by default
AI_ENABLED=false
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://ollama:11434
OLLAMA_MODEL=
AI_REQUEST_TIMEOUT_MS=60000
AI_MAX_CONTEXT_CHARS=24000
AI_TEMPERATURE=0.1
AI_MAX_OUTPUT_TOKENS=1200
AI_ALLOW_TOOL_EXECUTION=false
AI_ALLOW_EXTERNAL_NETWORK=false

# Experiment safety
EXPERIMENTS_ENABLED=false
EXPERIMENT_ALLOWED_ENVIRONMENTS=local,test,sandbox
EXPERIMENT_MAX_DURATION_SECONDS=300
EXPERIMENT_MAX_CONCURRENT_FAULTS=1
EXPERIMENT_REQUIRE_HUMAN_APPROVAL=true
EXPERIMENT_AUTOMATIC_ROLLBACK=true

# Recovery safety
RECOVERY_ENABLED=false
RECOVERY_MAX_ATTEMPTS=5
RECOVERY_INITIAL_BACKOFF_MS=500
RECOVERY_MAX_BACKOFF_MS=30000
RECOVERY_BACKOFF_MULTIPLIER=2.0
RECOVERY_JITTER_PERCENT=20
RECOVERY_ACTION_TIMEOUT_MS=10000
RECOVERY_WORKFLOW_TIMEOUT_SECONDS=300
RECOVERY_REQUIRE_APPROVAL=true

# Tenant limits - local demo defaults
TENANT_MAX_ACTIVE_EXPERIMENTS=2
TENANT_MAX_CONCURRENT_RECOVERIES=5
TENANT_INGEST_RATE_PER_MINUTE=600
TENANT_MAX_REGISTERED_SERVICES=100
TENANT_MAX_ACTIVE_CONTRACTS=100
TENANT_EVENT_RETENTION_DAYS=7
TENANT_MAX_EVIDENCE_OBJECT_MB=25
```

Configuration rules:

- Validate configuration at startup; fail fast for missing required settings.
- Use typed config objects and reject unknown/invalid values where safe.
- Never log secret values.
- Provide `.env.example`, not `.env`, in Git.
- Make destructive features opt-in. Both `EXPERIMENTS_ENABLED` and `RECOVERY_ENABLED` default to false.
- Use separate local Compose profiles for optional components.

---

## 20. Local development and tooling

### 20.1 Prerequisites

- Git.
- Docker Engine / Docker Desktop or equivalent container runtime.
- Node.js LTS version selected at implementation time.
- pnpm version pinned in `packageManager`.
- Go stable version pinned in `go.mod`/toolchain configuration.
- Python supported version pinned in project metadata.
- At least 16 GB RAM recommended for the fuller local stack; start with a smaller `core` profile on constrained hardware. This is a practical recommendation, not a hard requirement.
- Ollama and a compatible local model only when using the optional AI profile.

### 20.2 Developer command interface

Create a Makefile or task runner with consistent commands such as:

```bash
make help
make doctor                 # Check required local tools and versions
make setup                  # Install project dependencies
make infra-up               # Start core Docker Compose profile
make infra-up-observability # Start observability profile
make infra-up-ai            # Start optional local AI profile
make migrate                # Apply local database migrations
make seed                   # Seed sample organization and commerce demo
make dev                    # Start local application services
make test                   # Unit tests across languages
make test-integration       # Integration tests
make test-contract          # API/event/contract compatibility tests
make test-e2e               # Playwright end-to-end tests
make lint                   # Linters and format checks
make typecheck              # Type checking
make security               # Local secret/dependency/container scans
make load-smoke             # Small safe k6 test against local stack
make infra-down             # Stop containers (preserve named volumes)
make infra-reset            # Destructive local-only reset; require confirmation
```

Cloud deployment commands must **not** be part of the default Makefile. If future Azure scripts are added, name them conspicuously (for example `azure-plan-only`) and add explicit policy checks preventing accidental apply/deployment under the current zero-cost mode.

### 20.3 Local environment profiles

- `core`: console, control API, PostgreSQL, Redis, Keycloak.
- `events`: Redpanda, ingestion gateway, event worker.
- `workflows`: Temporal and recovery worker.
- `observability`: OTel Collector, Prometheus, Grafana, Loki, Tempo.
- `storage`: MinIO.
- `analytics`: ClickHouse, only when needed.
- `ai`: Ollama and Python investigator; optional and disabled by default.
- `kubernetes-lab`: kind/k3d resources; separate from base Compose.

Do not expose databases, brokers, Keycloak admin ports or Ollama to the public internet. Bind development-only ports to localhost where possible.

---

## 21. Testing strategy

### 21.1 Test pyramid

1. **Unit tests:** contract parser, invariant evaluator, authorization policy, retry logic, state transitions and event normalization.
2. **Component tests:** API modules against test database; workers against test broker; recovery adapters against fake targets.
3. **Integration tests:** PostgreSQL + Redpanda + Temporal + MinIO using disposable containers.
4. **Contract tests:** OpenAPI compatibility, protobuf compatibility, event schema compatibility and consumer expectations.
5. **End-to-end tests:** create organization → register system → publish contract → ingest events → trigger violation → create incident → approve recovery → verify invariant.
6. **Security tests:** tenant isolation, role enforcement, input limits, secret redaction, unsafe expression rejection and experiment allowlisting.
7. **Chaos tests:** terminate local worker, delay queue, inject latency and restart broker/database in a controlled test profile.
8. **Load tests:** baseline API and stream ingestion with recorded configuration and repeatable data.

### 21.2 Minimum P0 acceptance suite

- A new developer can start the core stack using documented local commands.
- A user can sign in through local OIDC and create an organization.
- Organization A cannot read or modify Organization B's data.
- A project, system, environment and service can be registered.
- A contract can be created, schema-validated, published and retrieved by version.
- Valid events are accepted; invalid events are rejected with machine-readable reasons.
- Repeated event IDs do not create duplicate accepted events.
- A valid event sequence passes the order-checkout contract.
- A duplicate payment event causes a critical invariant violation.
- An incomplete payment/order sequence becomes a violation or indeterminate result according to documented timing semantics.
- An incident links to relevant events, evaluation results and trace IDs.
- A recovery proposal requires approval and is auditable.
- AI-disabled mode works end-to-end.
- No test, app path or startup script requires a paid service or cloud API.

### 21.3 Benchmark acceptance

Every published benchmark must be runnable from a documented script, include the code commit and environment details, and save machine-readable results. Never publish the planned target as an achieved result.

---

## 22. Azure future deployment mapping — documentation only

Azure is the intended future cloud destination because the project owner has Azure experience. It is **not** part of the current development or hosting plan.

| Platform capability | Possible future Azure service | Current status |
|---|---|---|
| Web frontend | Azure Static Web Apps or another static host | Not deployed |
| Containerized APIs/workers | Azure Container Apps or AKS | Not deployed |
| Kubernetes | Azure Kubernetes Service | Not deployed |
| Event streaming | Azure Event Hubs Kafka endpoint or a managed Kafka-compatible service | Not deployed |
| Relational database | Azure Database for PostgreSQL | Not deployed |
| Object storage | Azure Blob Storage | Not deployed |
| Identity | Microsoft Entra ID via OIDC | Not configured |
| Secrets | Azure Key Vault | Not configured |
| Logs/metrics | Azure Monitor / managed observability options | Not configured |
| Edge/API | Azure Front Door / API Management where justified | Not deployed |
| Infrastructure definition | Terraform/Bicep | Files may be authored, but no apply/deployment |

### 22.1 Non-negotiable current Azure cost policy

The Azure subscription is **Pay-As-You-Go**. The project owner requires **all project costs to remain ₹0**. Therefore:

- Do not create Azure compute, storage, database, networking, monitoring, AI, marketplace or other billable resources.
- Do not deploy a resource because it advertises a free quota. A free quota is not the same as a hard spending cap.
- Do not rely on a zero-balance or non-usage payment card as a billing control.
- Do not rely on Azure Cost Management budgets or alerts as a hard stop. Microsoft documents that budgets notify and do not stop resource consumption; cost data can be delayed.
- Do not execute `terraform apply`, `az deployment`, `az aks create`, `az containerapp create`, or equivalent resource-creation commands.
- Do not enable paid AI endpoints or add Azure OpenAI credentials.
- Do not create public IPs, NAT gateways, managed disks, databases, storage accounts, DNS zones, Front Door profiles or Log Analytics workspaces.
- Keep Azure provider definitions and deployment manifests inert and clearly labelled `NOT FOR DEPLOYMENT UNDER ZERO-COST POLICY`.
- A future cloud deployment requires a separate, explicit decision that changes the zero-cost requirement and documents a budget. No implicit permission is granted by this specification.

Microsoft states that Azure spending limits are not available for Pay-As-You-Go subscriptions. Microsoft also states that Cost Management budgets notify users but do not stop resource consumption; Pay-As-You-Go cost data may be delayed (Microsoft documentation links below). Therefore, the only reliable project-level control consistent with this requirement is **not creating Azure resources**.

Official references:

- [Azure spending limit](https://learn.microsoft.com/en-us/azure/billing/billing-spending-limit)
- [Create and manage Cost Management budgets](https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/tutorial-acm-create-budgets)
- [Understand Cost Management data and update delays](https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/understand-cost-mgt-data)

### 22.2 Repository guardrails for Azure

- Place Azure IaC under `infrastructure/azure/` and include a top-level README stating that it is design-only.
- Add a `CLOUD_DEPLOYMENT_ALLOWED=false` project policy variable for scripts and documentation checks. This flag is a software guardrail, not an Azure billing limit.
- Do not add a default `deploy` task that targets Azure.
- Make scripts fail closed if the flag is false.
- Require a manual, documented architecture decision and review to change the flag. The current request does not authorize changing it.
- Do not store Azure subscription IDs, tenant secrets or billing identifiers in the public repository.

---

## 23. Zero-cost operating policy

### 23.1 Approved by default

- Local development on the developer's existing computer.
- Open-source software run locally.
- Local Docker containers and local databases.
- Local Ollama inference using a model downloaded by the developer.
- Public source-code repository on a free tier, subject to provider terms.
- Documentation and architecture diagrams committed to Git.
- Local test reports and benchmark artifacts.

### 23.2 Not approved by default

- Paid cloud hosting or any metered cloud resource.
- Paid AI model/API inference.
- Paid database, storage, observability or message-broker services.
- Paid domains, certificates, marketplace tools or commercial add-ons.
- Paid CI runners or third-party build minutes beyond a confirmed free allocation.
- Any service requiring a card-backed subscription where overage can be charged.
- External API calls with usage billing.

### 23.3 External network use

The application must not call external inference APIs or paid vendor APIs. Development tools may need internet access to download dependencies or container images; this is not a service subscription but can consume the developer's own internet/data plan. The project cannot guarantee that a third-party provider will never change its terms. Verify terms before adopting any external service.

### 23.4 Zero-spend definition

For this project, “₹0” means **no new project-related cloud, hosting, paid API, subscription, license or usage-based service charge**. It does not mean there is no electricity, hardware depreciation, internet or personal time cost. Do not describe a local workload as literally costless in every economic sense.

---

## 24. UI / UX scope

### 24.1 Primary navigation

- Overview
- Systems
- Service Map
- Events
- Contracts
- Invariants
- Incidents
- Experiments
- Recovery
- Evidence
- AI Investigator (only when enabled)
- Organization Settings

### 24.2 Required pages for first demo

1. **Login:** local OIDC sign-in.
2. **Organization setup:** create/select organization.
3. **Project overview:** projects and recent incidents.
4. **System detail:** environments and registered services.
5. **Service topology:** React Flow graph with service dependencies.
6. **Contract list/editor:** YAML editor, schema validation and publish version.
7. **Event explorer:** filters, JSON detail, correlated timeline.
8. **Incident detail:** invariant violation, evidence timeline and suggested next steps.
9. **Experiment wizard:** target environment, fault settings, dry-run and run status.
10. **Recovery approval:** proposal, permissions, evidence and approve/reject controls.
11. **Evidence viewer:** events, traces, logs, metrics and audit references.
12. **Settings:** team members, roles, project settings and retention defaults.

### 24.3 UX requirements

- Display the current tenant, project and environment clearly.
- Show environment badges prominently; production (if registered for read-only observation in a future release) must never be selectable by initial experiment UI.
- Make `pass`, `fail`, `indeterminate` and `not applicable` visually distinct and textually labelled.
- Every destructive or operational action requires a confirmation screen that summarizes target, impact, timeout and rollback plan.
- Show live progress for asynchronous workflows using polling or WebSocket/SSE; reconnect safely after disconnection.
- Preserve accessible keyboard navigation and adequate color contrast.
- Avoid presenting AI confidence as a factual guarantee.

---

## 25. Roadmap and milestones

Build thin vertical slices. Each milestone should leave the repository runnable and tested.

### Milestone 0 — Engineering foundation

**Deliverables:** repository layout, coding standards, ADR process, local Compose `core` profile, `.env.example`, Makefile, CI-equivalent local scripts, documentation skeleton, threat-model skeleton.

**Exit criteria:** clean clone starts locally; no Azure resources or paid integrations are required.

### Milestone 1 — Control plane vertical slice

**Deliverables:** Next.js shell, Node.js API, PostgreSQL migrations, Keycloak local OIDC, organizations, memberships, projects, systems, environments, services, RBAC and tenant isolation.

**Exit criteria:** user can sign in, create an organization and register the first sample system; cross-tenant tests pass.

### Milestone 2 — Event ingestion

**Deliverables:** event envelope package, TypeScript SDK, ingestion gateway, Redpanda, inbox/outbox strategy, idempotency and event explorer.

**Exit criteria:** sample application sends events; retries do not create duplicates; event timeline is visible.

### Milestone 3 — Contract engine

**Deliverables:** contract schema, validator, version registry, CEL or approved expression evaluator, event correlation, invariant engine and evaluation results.

**Exit criteria:** valid checkout passes; duplicate payment fails; insufficient evidence returns indeterminate.

### Milestone 4 — Incident and evidence plane

**Deliverables:** incident lifecycle, evidence references, audit events, correlated timeline and initial Grafana dashboards.

**Exit criteria:** violation produces an incident with traceable evidence; an auditor can inspect the history.

### Milestone 5 — Safe failure experiments

**Deliverables:** experiment schema, dry-run validation, fault allowlist, Toxiproxy/local fault adapters, abort conditions, rollback and reproducible run records.

**Exit criteria:** a sandbox payment timeout can be simulated and automatically stopped; production-like target is rejected.

### Milestone 6 — Recovery orchestration

**Deliverables:** Temporal, typed recovery action adapters, human approval, retries, compensation and post-recovery verification.

**Exit criteria:** approved sandbox recovery runs once effectively despite retries and records a verifiable outcome.

### Milestone 7 — Local AI investigator

**Deliverables:** optional Ollama profile, read-only evidence retrieval, structured incident summary, prompt-injection protections and AI evaluation dataset.

**Exit criteria:** useful evidence-grounded analysis works locally; system remains functional with AI disabled; no external AI requests occur.

### Milestone 8 — Scale and resilience lab

**Deliverables:** local Kubernetes, Helm charts, load tests, failure tests, autoscaling experiments, partitioning investigation, capacity report and runbooks.

**Exit criteria:** reproducible benchmark report with honest limits and measured resource use.

### Milestone 9 — Azure deployment preparation (not deployment)

**Deliverables:** reviewed Azure architecture, Terraform/Bicep templates, cost model, security review and deployment runbook.

**Exit criteria under the current policy:** documentation and static validation only. No plan that creates billable resources and no apply/deploy operation. Actual deployment remains blocked until the project owner explicitly changes the ₹0 requirement.

---

## 26. Definition of done

A feature is not complete merely because a UI button works. Every feature should meet the relevant checklist:

- Product requirement and user flow documented.
- API/event/schema contract documented and versioned.
- Authorization and tenant isolation implemented server-side.
- Input validation and stable error responses implemented.
- Unit and integration tests added.
- Logs, metrics and traces added for critical paths.
- Failure and retry behavior documented.
- Security implications reviewed.
- Accessibility reviewed for UI features.
- Migration and rollback behavior documented where data changes.
- No secret, paid endpoint or cloud dependency introduced.
- Local setup and tests pass from a clean checkout.
- Relevant ADR updated if architecture decisions change.

---

## 27. Documentation and GitHub presentation

The public repository should look like a serious engineering product, not a tutorial dump.

Required documents:

- `README.md`: value proposition, features, architecture thumbnail, quick start, demo limitations, zero-cost policy and links.
- `CONTRIBUTING.md`: branching, commits, test commands, code review and ADR procedure.
- `SECURITY.md`: vulnerability reporting and supported versions.
- `docs/product/prd.md`: product requirements and user stories.
- `docs/architecture/system-overview.md`: context/container/component architecture.
- `docs/architecture/data-flow.md`: ingestion, evaluation, recovery and evidence flows.
- `docs/architecture/tenancy.md`: tenant isolation model.
- `docs/architecture/scaling.md`: partitioning, backpressure and measured benchmarks.
- `docs/security/threat-model.md`: threats and mitigations.
- `docs/operations/runbooks/`: local service recovery, broker lag, database restore and experiment abort.
- `docs/adr/`: architecture decision records.
- `docs/benchmarks/`: scripts and measured results.

Recommended GitHub issue labels:

- `type:feature`, `type:bug`, `type:security`, `type:docs`, `type:performance`;
- `priority:P0`, `priority:P1`, `priority:P2`;
- `area:frontend`, `area:api`, `area:events`, `area:contracts`, `area:recovery`, `area:ai`, `area:infra`;
- `good first issue`, `blocked`, `needs-design`.

Use conventional commits or a similarly consistent commit format. Keep pull requests focused and require tests for behavior changes.

---

## 28. Risks and open questions

| Risk / open question | Why it matters | Required treatment |
|---|---|---|
| Contract language complexity | A powerful language can become unsafe or difficult to debug. | Start with a small set of typed invariant operators; introduce CEL only with a sandbox and test suite. |
| Event ordering and late arrival | Incorrect ordering can create false violations. | Define per-aggregate ordering and allowed lateness; surface indeterminate results. |
| Dual-write consistency | Database and broker can diverge. | Use outbox/inbox patterns and failure tests. |
| Recovery side effects | Retrying a refund or capture can cause harm. | Idempotency, preconditions, approval, typed adapters and post-action verification. |
| AI hallucination | A plausible incident explanation may be wrong. | Evidence-grounded citations, facts/hypotheses separation, read-only access and optional AI. |
| Excessive local resource use | Kafka-compatible broker, DB, Temporal and observability consume RAM/disk. | Compose profiles, bounded retention, resource limits and local hardware check. |
| Premature microservices | Operational complexity may overwhelm product progress. | Start modular; extract by measured need. |
| Scope creep | “All advanced technologies” could prevent a finished product. | Milestone gates; every technology must serve a requirement. |
| One-billion-user claim | Not provable from architecture diagrams. | Publish workload-specific benchmarks only. |
| Azure unexpected charges | Pay-As-You-Go has no spending limit control. | No Azure resources at all under current policy. |
| Free service policy changes | “Free” allowances can change or be exceeded. | Do not make cloud free tiers a dependency; local-first only. |

Open product questions to resolve during planning:

1. Which business domain should be the first contract template after the e-commerce reference flow: bookings, payments, logistics, healthcare operations, or another domain? Do not assume a regulated domain without defining privacy and compliance requirements.
2. Should the first evaluator support only deterministic aggregate/state-transition rules, or include CEL in the first release?
3. Should the control API use NestJS or Fastify? Decide in an ADR based on team productivity, plugin needs, runtime overhead and testability.
4. What is the developer machine's RAM/CPU/storage budget? Use it to decide whether the full Compose stack is practical.
5. Which local model can run comfortably on that machine? Select only after checking local hardware; keep AI optional.

---

## 29. Master prompt: generate the detailed implementation plan

Copy the prompt below into an AI coding/planning assistant after adding this file to the project context. The prompt is deliberately strict: it asks for a plan first, not premature code generation.

```text
You are acting as the Principal Software Architect, Staff Platform Engineer,
SRE Lead, Security Architect and Technical Program Manager for ContinuityOS.

SOURCE OF TRUTH
Read the complete `continuityos-project-spec.md` before creating the plan. Treat
its product decisions, functional requirements, data model, API conventions,
security rules and zero-cost policy as binding. Do not silently replace the
product concept or change the technology decisions. Where the specification
contains an open question, identify it explicitly and recommend a decision with
reasoning.

PROJECT GOAL
Create a practical, engineering-grade implementation plan for ContinuityOS:
an enterprise business-continuity platform that evaluates executable business
invariants against real application events, runs controlled sandbox failure
experiments, orchestrates policy-controlled recovery and preserves verifiable
evidence.

NON-NEGOTIABLE CONSTRAINTS
1. Total project-related cloud, hosting, paid API, AI inference, subscription
   and metered-service spend must remain exactly ₹0.
2. The owner's Azure subscription is Pay-As-You-Go. Do not create Azure
   resources, resource groups, storage accounts, databases, networks, compute,
   monitoring, AI endpoints or marketplace resources.
3. Do not run `terraform apply`, `az deployment`, cloud deployment commands or
   any command that provisions Azure resources. Azure files are documentation
   and future deployment definitions only.
4. Do not use OpenAI, Azure OpenAI, Anthropic, Gemini or any other paid model/API.
   AI must be optional, local-only through Ollama, and disabled by default.
5. All development and tests must run locally with open-source tools and Docker.
6. Do not treat a free tier, budget, alert or zero-balance payment card as a hard
   spending limit.
7. Never claim billion-user capacity without benchmark evidence. Plan realistic,
   reproducible load and failure tests instead.
8. Fault injection is restricted to explicitly registered local/test/sandbox
   environments. No production fault injection in the initial releases.
9. Recovery operations are policy-controlled, idempotent, auditable and require
   human approval in the initial release.
10. AI is read-only. It cannot approve or execute recovery plans, change
    contracts or start experiments.

PLANNING TASK
Produce a complete, dependency-aware implementation plan. Do not write the
application code yet. Do not generate boilerplate files until the plan is
reviewed. Break the work into phases and small, independently testable issues.

REQUIRED OUTPUTS
A. Executive plan
   - Product objective and initial thin vertical slice.
   - Architecture strategy and rationale.
   - Explicit assumptions and unresolved decisions.
   - What is deliberately deferred and why.

B. Architecture plan
   - C4 context, container and component diagrams in Mermaid.
   - Control-plane/data-plane/evidence-plane boundaries.
   - Service/module ownership and dependency direction.
   - Process diagrams for event ingestion, contract evaluation, incident
     creation, experiment execution, recovery approval and evidence verification.
   - Failure-mode table for every critical dependency.

C. Data and contract plan
   - PostgreSQL schema in dependency order, with columns, types, constraints,
     indexes, tenant keys, RLS policy design and migration sequence.
   - Event envelope and JSON schemas with examples and compatibility policy.
   - Contract YAML/JSON schema and validation rules.
   - Invariant evaluator semantics, including late events and indeterminate
     outcomes.
   - Outbox/inbox and idempotency design.

D. API plan
   - OpenAPI endpoint inventory with request/response schemas.
   - Auth scopes and role permissions per endpoint.
   - Pagination, filtering, sorting, rate limits, payload limits and error codes.
   - Idempotency and optimistic concurrency behavior.
   - Versioning and deprecation rules.

E. Service implementation plan
   - Exact module/service boundaries for Next.js, Node.js/TypeScript, Go and
     optional Python AI investigator.
   - Which capabilities start in the modular control API and which should be
     extracted later; justify every extraction.
   - Interfaces, queues/topics, event consumers and data ownership.
   - Health/readiness checks, shutdown behavior, retries, timeouts and
     backpressure for each service.

F. Security plan
   - Threat model and abuse cases.
   - OIDC/Keycloak setup, RBAC and tenant-isolation tests.
   - Agent credential lifecycle and secret handling.
   - Experiment allowlist and recovery action safety gates.
   - AI prompt-injection and evidence-grounding controls.
   - Local security scan commands and release checklist.

G. Local infrastructure plan
   - Docker Compose profiles and exact service dependencies.
   - Local ports, volumes, health checks and resource limits.
   - `.env.example` configuration keys and safe defaults.
   - Makefile/task commands and clean-machine setup steps.
   - Local-only Kubernetes learning phase using kind or k3d.
   - Explicit confirmation that no Azure resource is created.

H. Testing and verification plan
   - Unit, integration, contract, E2E, security, chaos and load-test layers.
   - Test cases for duplicate events, out-of-order events, late events,
     cross-tenant access, broker/database outage, worker crash, approval replay,
     recovery idempotency and rollback/abort.
   - Acceptance criteria for every milestone.
   - Benchmark format, hardware metadata and report template.

I. Observability and operations plan
   - Metric names, labels and cardinality controls.
   - Trace/log correlation fields.
   - Initial Grafana dashboard list.
   - Local backup/restore and incident runbooks.
   - Retention policy and disk/resource safeguards.

J. Roadmap and issue backlog
   - Milestones ordered by dependency, not by technology novelty.
   - Epics, stories and engineering tasks with IDs.
   - Each task must include: objective, rationale, dependencies, files/modules
     affected, parameters/configuration, implementation notes, tests, acceptance
     criteria, risks, and definition of done.
   - Mark tasks P0/P1/P2 and estimate effort as S/M/L (do not invent exact
     calendar dates unless asked).
   - Identify parallelizable tasks and tasks that must remain sequential.
   - Include a first 10-task implementation queue.

K. Architecture Decision Records
   Draft ADRs for at least:
   - monorepo and language boundaries;
   - Node.js framework choice;
   - event envelope and broker choice;
   - PostgreSQL as initial system of record;
   - outbox/inbox and delivery semantics;
   - contract expression language;
   - Temporal adoption point;
   - tenant isolation/RLS approach;
   - local AI boundary;
   - local Compose-to-Kubernetes evolution;
   - Azure deployment prohibition under the zero-cost policy.

QUALITY BAR
- Be specific: include file paths, module names, environment variables, port
  assignments, data fields, API parameters, limits, test names and dependencies.
- Distinguish a proposed default from a measured fact or production guarantee.
- Do not add technology merely to make the stack look impressive.
- Prefer a thin vertical slice that proves the central product concept over
  scaffolding every service at once.
- Keep all services locally runnable without paid third-party dependencies.
- Validate current tool compatibility against official documentation at the
  time of implementation; do not invent version numbers.
- Flag any requirement that appears unsafe, inconsistent or infeasible.
- If a detail is missing, state an assumption and continue rather than stopping
  the plan with a long list of questions.

FINAL RESPONSE FORMAT
1. Executive summary.
2. Architecture diagrams.
3. Key design decisions and assumptions.
4. Milestone-by-milestone implementation plan.
5. Detailed issue backlog table.
6. First 10 tasks in execution order.
7. ADR drafts.
8. Verification and acceptance checklist.
9. Zero-cost compliance checklist.
10. Risks and deferred decisions.

Start by summarizing the source specification and listing any contradictions.
Then produce the plan. Do not generate application code in this planning pass.
```

---

## 30. First implementation slice recommended

The first working slice should be deliberately small but end-to-end:

1. Local Keycloak login.
2. Create one organization and one project.
3. Register `sample-commerce` system and `sandbox` environment.
4. Start a tiny reference order service and payment simulator.
5. Instrument the services with the TypeScript SDK.
6. Ingest `order.created`, `payment.captured` and `order.completed` events.
7. Publish one `order-checkout` contract with the `payment-at-most-once` invariant.
8. Replay a duplicate `payment.captured` event.
9. Show a contract violation and its evidence in the console.
10. Generate a recovery proposal in `proposal_only` mode; do not execute it yet.

This slice proves the product's central thesis before introducing Kubernetes, multi-region deployment, AI agents or a large microservice fleet.

---

## 31. Source and reference notes

- Microsoft, **Azure spending limit**: Pay-As-You-Go subscriptions are not eligible for Azure spending limits.  
  https://learn.microsoft.com/en-us/azure/billing/billing-spending-limit
- Microsoft, **Create and manage Cost Management budgets**: budgets notify users; they do not stop consumption, and cost/usage data has a reporting delay.  
  https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/tutorial-acm-create-budgets
- Microsoft, **Understand Cost Management data**: Pay-As-You-Go cost data may take up to 72 hours to become available.  
  https://learn.microsoft.com/en-us/azure/cost-management-billing/costs/understand-cost-mgt-data
- CloudEvents specification: https://cloudevents.io/
- OpenTelemetry documentation: https://opentelemetry.io/docs/
- Temporal documentation: https://docs.temporal.io/
- Redpanda documentation: https://docs.redpanda.com/
- Ollama documentation: https://docs.ollama.com/
- PostgreSQL documentation: https://www.postgresql.org/docs/
- Kubernetes documentation: https://kubernetes.io/docs/

The exact component versions, licensing terms, free-tier terms, compatibility and operational limits must be rechecked at implementation time. This specification intentionally avoids asserting that third-party cloud free allowances can guarantee a zero bill.

---

## 32. Final project rule

**Build ContinuityOS as if it may become a serious enterprise product, but operate it like a zero-budget engineering lab.**

Correctness, reproducibility, security, documentation and measurable reliability matter more than a large list of technologies. The first success is a locally runnable system that can detect and explain a real business invariant violation. Every later capability must strengthen that core.
