import { readRootEnv } from "../../../scripts/root-env.ts";
import { migrate } from "./migrations.ts";

const direction = process.argv[2] ?? "up";
const url = readRootEnv(["DATABASE_MIGRATOR_URL"]).DATABASE_MIGRATOR_URL;

if (direction !== "up" && direction !== "down") {
  console.error("Usage: migrate [up|down]");
  process.exit(1);
}
if (!url) {
  console.error("DATABASE_MIGRATOR_URL is not set. Run `make setup`.");
  process.exit(1);
}
try {
  const names = await migrate(
    url,
    direction,
    direction === "down" ? 1 : undefined,
  );
  console.log(
    names.length === 0
      ? "No migrations to run."
      : `Migrated ${direction}: ${names.join(", ")}`,
  );
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Migration failed, nothing was changed: ${message}`);
  console.error(
    "If PostgreSQL or its roles are missing, run `make db-bootstrap`.",
  );
  process.exit(1);
}
