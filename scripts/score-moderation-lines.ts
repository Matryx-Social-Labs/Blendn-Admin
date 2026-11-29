/**
 * Scores the lines in `__tests__/fixtures/moderation-model-scores.json` that
 * have no scores yet, with the OpenAI moderation model, called as
 * `checkTextContent` calls it (one line per request, the same model name), and
 * writes every category score into the fixture. To re-score a line, delete its
 * `category_scores`. The tests read the fixture; they never call the model.
 *
 *   OPENAI_API_KEY=… npx tsx scripts/score-moderation-lines.ts
 *
 * Prints scores only: a failed call prints its status code, never a body.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const FIXTURE = join(__dirname, "..", "__tests__", "fixtures", "moderation-model-scores.json")
const MODEL = "omni-moderation-latest" // as lib/moderation/openai-moderation.ts sends
const SHOWN_ABOVE = 0.4 // FLAG_THRESHOLD: the scores the app keeps on a flag

type Line = { group: string; text: string; flagged?: boolean; scored_at?: string; category_scores?: Record<string, number> }

async function score(text: string, apiKey: string): Promise<{ model: string; flagged: boolean; category_scores: Record<string, number> }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch("https://api.openai.com/v1/moderations", {
        method: "POST",
        signal: AbortSignal.timeout(8_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: MODEL, input: text }),
      })
      if (!response.ok) throw new Error(`status ${response.status}`)
      const data = await response.json()
      if (!data.results?.[0]?.category_scores) throw new Error("status 200 without a result")
      return { model: data.model, ...data.results[0] }
    } catch (error) {
      // One retry, for a network error only.
      const status = error instanceof Error && error.message.startsWith("status ")
      if (status || attempt >= 1) throw new Error(status ? (error as Error).message : "network error")
    }
  }
}

async function main() {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set")
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { model: string; lines: Line[] }
  let model = fixture.model
  const lines: Line[] = []
  for (const line of fixture.lines) {
    if (line.category_scores) {
      lines.push(line)
      continue
    }
    const result = await score(line.text, apiKey)
    model = result.model
    lines.push({ ...line, flagged: result.flagged, scored_at: new Date().toISOString(), category_scores: result.category_scores })
    const shown = Object.entries(result.category_scores)
      .filter(([, value]) => value >= SHOWN_ABOVE)
      .map(([key, value]) => `${key}=${value.toFixed(3)}`)
    console.log(`${line.group}\t${line.text}\t${shown.join(" ") || "-"}`)
  }
  writeFileSync(FIXTURE, JSON.stringify({ model, lines }, null, 2) + "\n")
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "failed")
  process.exit(1)
})
