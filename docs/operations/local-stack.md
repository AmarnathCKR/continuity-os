# Local stack troubleshooting

| Symptom | Cause and fix |
|---|---|
| `run make setup` error from Compose | `.env` is missing or lacks a value. Run `make setup`, or compare it with `.env.example`. |
| Password authentication failed | `.env` was recreated after the database volume. Passwords are only applied on first start. Restore the old `.env`, or run `make infra-reset` (deletes local data). |
| Port already in use | Change `POSTGRES_PORT`, `REDIS_PORT` or `KEYCLOAK_PORT` in `.env`, and the matching URLs. |
| Realm file changes have no effect | Keycloak imports the realm only if it does not exist. Run `make infra-reset`. |
| Keycloak is slow or restarts | Give the container runtime at least 4 GB of memory. |

`make infra-down` keeps data. `make infra-reset` deletes it.
