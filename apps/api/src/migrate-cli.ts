// One-shot: brings the database up to date as app_migrator, then exits. Run by the compose `migrate` service.
import { migrate } from "@doc-chat/db";

const url = process.env.DATABASE_URL_MIGRATOR;
if (!url) {
  console.error("Invalid or missing environment variables: DATABASE_URL_MIGRATOR");
  process.exit(1);
}
try {
  await migrate(url);
  console.log("migrations applied");
} catch (error) {
  // The message can carry connection details, so print the error's name and code only.
  const e = error as { name?: unknown; code?: unknown };
  console.error(`migration failed: ${String(e.name)} ${String(e.code ?? "")}`);
  process.exit(1);
}
