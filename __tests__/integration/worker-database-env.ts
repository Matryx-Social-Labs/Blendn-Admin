import { TEMPLATE_URL, workerDatabaseUrl } from "./worker-databases"

// setupFiles: before any module reads it, DATABASE_URL is this worker's copy. In band jest still sets JEST_WORKER_ID=1.
const templateUrl = process.env[TEMPLATE_URL]
if (!templateUrl) throw new Error(`${TEMPLATE_URL} is not set: run the suites through jest.integration.config.ts`)
process.env.DATABASE_URL = workerDatabaseUrl(templateUrl, process.env.JEST_WORKER_ID ?? "1")
