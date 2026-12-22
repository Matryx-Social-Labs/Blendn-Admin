import { execFileSync } from "child_process"
import { join } from "path"

/**
 * The CI memory sampler's grouping (scripts/ci-mem.awk). A wrong group sends a process's memory to the
 * wrong owner in the baseline: Playwright's Chromium lives under `ms-playwright/`, and `next build`
 * forks `jest-worker` children, so a looser order would bill the browser to the test runner and the
 * build to jest.
 */
const AWK = join(__dirname, "..", "scripts", "ci-mem.awk")
const group = (ps: string) =>
  Object.fromEntries(
    execFileSync("awk", ["-f", AWK], { input: ps, encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [g, mb, n] = l.split(" ")
        return [g, { mb: Number(mb), n: Number(n) }]
      }),
  )

describe("ci-mem.awk", () => {
  it("bills each process to what CI runs, summing a group's processes", () => {
    const ps = [
      "614400 node dist/server.js",
      "1048576 /home/runner/.cache/ms-playwright/chromium_headless_shell-1200/chrome-linux/headless_shell --type=renderer",
      "524288 /home/runner/.cache/ms-playwright/chromium_headless_shell-1200/chrome-linux/headless_shell --type=gpu-process",
      "1228800 node /home/runner/work/x/node_modules/.bin/playwright test",
      "307200 /opt/node/bin/node /home/runner/work/x/node_modules/playwright/lib/worker/workerProcessEntry.js",
      "409600 node /home/runner/work/x/node_modules/next/dist/compiled/jest-worker/processChild.js",
      "3145728 next-build (v16.4.2)",
      "512000 node /home/runner/work/x/node_modules/jest-worker/build/workers/processChild.js",
      "256000 node /home/runner/work/x/node_modules/.bin/jest --ci",
      "2097152 node /home/runner/work/x/node_modules/.bin/tsc --noEmit -p tsconfig.json",
      "102400 postgres: postgres blendn_test 172.18.0.1(5432) idle",
      "8192 /usr/sbin/sshd -D",
      "204800 /usr/bin/dockerd -H fd://",
    ].join("\n")

    expect(group(ps)).toEqual({
      "next-server": { mb: 600, n: 1 },
      chromium: { mb: 1536, n: 2 },
      "pw-runner": { mb: 1200, n: 1 },
      "pw-worker": { mb: 300, n: 1 },
      "next-build": { mb: 3472, n: 2 },
      "jest-worker": { mb: 500, n: 1 },
      jest: { mb: 250, n: 1 },
      tsc: { mb: 2048, n: 1 },
      postgres: { mb: 100, n: 1 },
      "other:dockerd": { mb: 200, n: 1 },
    })
  })

  it("prints nothing for a runner running none of them, beyond small processes", () => {
    expect(group("8192 /usr/sbin/sshd -D\n4096 bash")).toEqual({})
  })
})
