import { db } from "./db"

/**
 * Reads that do not wait for each other's answers. On the pool (`db`) they go out together. Any other client is a
 * transaction, where they go one after the other: it is one connection, which runs one query at a time either way (pg 8
 * queues a second and warns, pg 9 refuses it).
 */
export async function readAll<const T extends readonly (() => Promise<unknown>)[]>(
  client: object,
  reads: T
): Promise<{ -readonly [K in keyof T]: T[K] extends () => Promise<infer R> ? R : never }> {
  if (client === db) return (await Promise.all(reads.map((read) => read()))) as never
  const answers: unknown[] = []
  for (const read of reads) answers.push(await read())
  return answers as never
}
