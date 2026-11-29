import { defineRailway, github, project, service } from "railway/iac";

// The web service's deploy settings per environment (railway.json until Railway's 2026-12-01 cutoff). Applied by
// hand per environment with `railway config apply` (Railway does not read `.railway/` during deploys). The one file
// names both, so applying it to the wrong environment cannot point a service at the other's branch or domains.
export const partial = "Blendn-Admin";

export default defineRailway((ctx) => {
  const prod = ctx.environment === "production";
  const BlendnAdmin = service("Blendn-Admin", {
    source: github("Matryx-Social-Labs/Blendn-Admin", { branch: prod ? "prod" : "staging", checkSuites: true }),
    build: { buildEnvironment: "V3", builder: "RAILPACK" },
    // Node itself, not `npm run start`: npm runs the script under `sh -c`, which does not exec, so a deploy's SIGTERM
    // reached npm and the shell and Node was killed without running its shutdown. Railpack's image runs this under
    // `bash -c` (its Entrypoint), which execs a single command, so Node is PID 1 and gets the signal; the boot line's
    // `(pid 1)` confirms it. Not `exec node …`: that fails to start if the command is ever run without a shell.
    start: "node dist/server.js",
    healthcheck: "/api/health",
    healthcheckTimeout: 300,
    // The test accounts are staging's; `db:migrate` also exists on a prod branch older than `railway:predeploy`.
    preDeploy: prod ? "npm run db:migrate" : "npm run railway:predeploy",
    replicas: { "asia-southeast1-eqsg3a": 1 },
    // Restart on failure is Railway's default and is not stored; naming it here plans a change forever.
    // Teardown: Railway's defaults are 0 and 0, so every deploy SIGKILLed the old process at once. Draining 15 s
    // gives server.ts's shutdown (flush, pool close, io.close, its own 10 s force-exit) the time to finish once
    // `start` hands it the SIGTERM; overlap 0 keeps one process, so sweepers never run twice and no socket is split.
    deploy: { restartPolicyMaxRetries: 3, ipv6EgressEnabled: prod, overlapSeconds: 0, drainingSeconds: 15 },
    domains: prod ? ["api.blendn.app", "dashboard.blendn.app"] : ["staging-api.blendn.app", "staging-dashboard.blendn.app"],
    networking: { privateNetworkEndpoint: "blendn-admin" },
  });

  return project("Blendn", {
    variables: { managed: false },
    resources: [BlendnAdmin],
  });
});
