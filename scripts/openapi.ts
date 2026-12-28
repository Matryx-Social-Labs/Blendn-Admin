/**
 * Prints the OpenAPI spec, the document an admin gets at /api/docs, for the
 * copy in Postman (SCRUM-1856). The repo is the original: never edit the copy.
 *
 *   npx tsx scripts/openapi.ts > openapi.json
 *
 * No npm script: `npm run` prints its own lines into the file.
 */
import { generateOpenApiDocument } from "../lib/openapi/document"

process.stdout.write(JSON.stringify(generateOpenApiDocument(), null, 2) + "\n")
