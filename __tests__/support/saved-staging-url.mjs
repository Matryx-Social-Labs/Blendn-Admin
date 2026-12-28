/**
 * Loaded with `node --import` into a seed that a test starts. It answers the read of the address `npm run -s qa bootstrap`
 * saves: with TEST_SAVED_STAGING_URL, or as a missing file without it. The machine's own file is never opened.
 */
import fs from "node:fs"
import { userInfo } from "node:os"
import { join } from "node:path"

const FILE = join(userInfo().homedir, ".blendn-qa", "pgurl")
const read = fs.readFileSync

fs.readFileSync = (path, ...rest) => {
  if (path !== FILE) return read(path, ...rest)
  if (process.env.TEST_SAVED_STAGING_URL) return `${process.env.TEST_SAVED_STAGING_URL}\n`
  throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
}
