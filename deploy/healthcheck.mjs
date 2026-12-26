// Coolify healthcheck for the rolling-update readiness check.
//
// This is the script Coolify runs as the container health check. It requests the
// application's public liveness route on the container's own port and exits 0
// only when the application is ready to take traffic.
//
// Keep the command short and the logic in code: Coolify's CMD healthcheck field
// has character limits, and a script is easier to change than a packed shell
// one-liner. The image ALSO carries a Docker HEALTHCHECK so the label is not the
// only copy of this probe.
//
// Readiness, not liveliness. Exit 0 only on HTTP 200 with ok: true. /api/health
// answers 200 once the database opens; it does not require a worker heartbeat, so
// a web-only standby container can pass this check while the old container still
// holds the background lease.
//
// Environment (from the container runtime, not this script):
//   HEALTHCHECK_PORT   port to check on localhost (default 3000)
//   HEALTHCHECK_TIMEOUT_MS  request timeout in milliseconds (default 4000)
import http from "node:http";

const port = Number(process.env.HEALTHCHECK_PORT) || 3000;
const timeoutMs = Number(process.env.HEALTHCHECK_TIMEOUT_MS) || 4000;

const deadline = setTimeout(() => {
  console.error(`[healthcheck] timed out after ${timeoutMs}ms`);
  process.exit(1);
}, timeoutMs);

const request = http.get(`http://127.0.0.1:${port}/api/health`, (response) => {
  clearTimeout(deadline);

  if (response.statusCode !== 200) {
    console.error(`[healthcheck] /api/health returned ${response.statusCode}`);
    process.exit(1);
  }

  let body = "";
  response.on("data", (chunk) => (body += chunk));
  response.on("end", () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      console.error("[healthcheck] /api/health did not return JSON");
      process.exit(1);
    }
    if (parsed == null || typeof parsed.ok !== "boolean" || parsed.ok !== true) {
      console.error(
        `[healthcheck] /api/health ok is not true: ${JSON.stringify(parsed)}`,
      );
      process.exit(1);
    }
    process.exit(0);
  });
});

request.on("error", (error) => {
  clearTimeout(deadline);
  console.error(`[healthcheck] could not reach /api/health: ${error.message}`);
  process.exit(1);
});

request.setTimeout(timeoutMs, () => {
  request.destroy();
});
