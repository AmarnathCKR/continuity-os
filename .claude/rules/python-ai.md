---
paths:
  - "services/ai-investigator/**/*.py"
  - "agents/**/*.py"
  - "scripts/**/*.py"
---
# Python and local AI rules
- Use the repository's pinned Python version and selected environment/dependency manager.
- Add type hints to public functions and non-trivial internal APIs. Keep functions small and deterministic where possible.
- Validate and size-limit prompts, retrieved documents, tool inputs, and model outputs. Treat model output as untrusted input.
- Local inference only: connect to the Ollama endpoint on loopback. No hosted model endpoints, API keys, telemetry opt-ins, or external agent services.
- AI output is advisory. It cannot authorize refunds, data deletion, credential changes, production actions, or recovery execution.
- Ground incident explanations in retrieved evidence and include source event IDs/time ranges. State uncertainty; do not fabricate root causes.
- Add tests for prompt injection, malformed model output, timeouts, model-unavailable behavior, and safe fallback paths.
