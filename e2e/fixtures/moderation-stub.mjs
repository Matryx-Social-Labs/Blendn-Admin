/**
 * The OpenAI moderation model for CI's e2e server, from its recorded scores.
 *
 * Loaded into the server with `node --import` (the "Start the production
 * server" step), it answers `POST /v1/moderations` in-process: a line in
 * `__tests__/fixtures/moderation-model-scores.json` gets the scores the model
 * gave it, any other text scores zero in every category (clean), and an
 * image or any other input is refused (400), so it stays unchecked. Every other
 * OpenAI call is refused as a bad key would be (401), which each caller treats
 * as a misconfiguration and falls back from at once. Anything else goes to the
 * network untouched.
 */
import { readFileSync } from "node:fs"

const recorded = JSON.parse(readFileSync(new URL("../../__tests__/fixtures/moderation-model-scores.json", import.meta.url), "utf8"))
const scored = recorded.lines.filter((line) => line.category_scores)
const answers = new Map(scored.map((line) => [line.text, { flagged: line.flagged, category_scores: line.category_scores }]))
const clean = { flagged: false, category_scores: Object.fromEntries(Object.keys(scored[0].category_scores).map((key) => [key, 0])) }
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const network = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.startsWith("https://api.openai.com/")) return network(input, init)
  if (!url.startsWith("https://api.openai.com/v1/moderations")) return json(401, { error: { message: "e2e: no OpenAI here" } })
  const { input: given } = JSON.parse(String(init?.body ?? "{}"))
  const inputs = Array.isArray(given) ? given : [given]
  // Text only: an image (or anything else) is refused, so it stays unchecked as it would with no model at all.
  if (!inputs.every((one) => typeof one === "string")) return json(400, { error: { message: "e2e: text only" } })
  return json(200, { model: recorded.model, results: inputs.map((one) => answers.get(one) ?? clean) })
}
