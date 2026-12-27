// The public front proxies to i1 on port 3000; Coolify's Traefik proxy on the same
// host listens on port 80 and routes Host opencompany.innotel.site to the OpenCompany
// container on the coolify network. This forwards port 3000 to 127.0.0.1:80, so the
// public URL keeps one origin and one copy of the application, with no DNS or proxy
// change when the container is replaced. Set FORWARD_HOST to target another host.
// Set FORWARD_TARGET_PORT=3001 only for the port-mapped rollback in
// docs/ROLLING-UPDATES.md.
//
// Plain TCP on purpose: the TLS-terminating proxy in front still owns the certificate,
// the Host header arrives unchanged, and the application never learns it moved.
//
// While Coolify replaces the container nothing listens on the application port, so
// every connect is refused. Closing the client at once is what the public front
// reports as 502 Bad Gateway. Instead, the forward holds the client connection and
// retries the connect for a bounded time. A refused connect means the request was
// never sent, so the retry is safe for every method, including POST. Once the
// upstream has accepted the connection, an error closes both sides and nothing is
// replayed.
//
// Environment:
//   FORWARD_PORT                port to listen on (default 3000)
//   FORWARD_BIND                address to listen on (default 0.0.0.0)
//   FORWARD_HOST                application host (default 127.0.0.1)
//   FORWARD_TARGET_PORT         proxy or application port (default 80)
//   FORWARD_RETRY_MS            longest wait for a refused upstream (default 30000;
//                               the NPM Edge in front has a 90 s read timeout, so
//                               keep this at or below 60000)
//   FORWARD_RETRY_INTERVAL_MS   wait between connect attempts (default 500)
//
// Installed by deploy/install-forward.sh as opencompany-forward.service.
import net from "node:net";

// Request bytes held while the upstream is still refused. Above this the client is
// paused (backpressure) until the upstream accepts the connection or the wait ends.
const MAX_HOLD_BYTES = 4 * 1024 * 1024;

const readNumber = (name, fallback, minimum) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
};

const listenHost = process.env.FORWARD_BIND?.trim() || "0.0.0.0";
const listenPort = readNumber("FORWARD_PORT", 3000, 0);
const targetHost = process.env.FORWARD_HOST?.trim() || "127.0.0.1";
const targetPort = readNumber("FORWARD_TARGET_PORT", 80, 1);
const retryWindowMs = readNumber("FORWARD_RETRY_MS", 30_000, 0);
const retryIntervalMs = readNumber("FORWARD_RETRY_INTERVAL_MS", 500, 1);

const server = net.createServer((client) => {
  let upstream = null;
  let retryTimer = null;
  let attempts = 0;
  let connected = false;
  let closed = false;
  let pendingBytes = 0;
  let pausedForBackpressure = false;
  const pending = [];
  const waitStartedAt = Date.now();

  const stopWaiting = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    stopWaiting();
    client.destroy();
    if (upstream) upstream.destroy();
  };

  // Keep reading while we wait so a client that goes away is noticed at once. The
  // request bytes are held here and written to the upstream when it accepts, which
  // keeps them in order and still lets the retry work for every HTTP method.
  const holdClientData = (chunk) => {
    if (connected) return;
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (pendingBytes >= MAX_HOLD_BYTES && !pausedForBackpressure) {
      pausedForBackpressure = true;
      client.pause();
    }
  };
  client.on("data", holdClientData);
  client.on("error", closeBoth);
  client.on("close", () => {
    // The client went away (for example the public front gave up): stop retrying
    // and release the upstream attempt or connection.
    if (!connected) closed = true;
    stopWaiting();
    if (upstream) upstream.destroy();
  });

  const attempt = () => {
    if (closed || connected) return;
    attempts += 1;
    const socket = net.connect({ host: targetHost, port: targetPort });
    upstream = socket;

    const onWaitError = (error) => {
      socket.removeListener("connect", onWaitConnect);
      socket.destroy();
      if (upstream === socket) upstream = null;
      if (closed || connected) return;
      if (error?.code !== "ECONNREFUSED") {
        console.error(`[forward] upstream ${targetHost}:${targetPort} failed: ${String(error)}`);
        closeBoth();
        return;
      }
      const elapsed = Date.now() - waitStartedAt;
      if (elapsed >= retryWindowMs) {
        console.error(
          `[forward] upstream ${targetHost}:${targetPort} still refused after ${attempts} attempt(s) in ${(elapsed / 1000).toFixed(1)}s; closing client`,
        );
        closeBoth();
        return;
      }
      const delay = Math.max(0, Math.min(retryIntervalMs, retryWindowMs - elapsed));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        attempt();
      }, delay);
    };

    const onWaitConnect = () => {
      socket.removeListener("error", onWaitError);
      if (closed) {
        socket.destroy();
        return;
      }
      connected = true;
      stopWaiting();
      if (attempts > 1) {
        console.log(
          `[forward] upstream ${targetHost}:${targetPort} accepted after ${attempts} attempt(s) in ${((Date.now() - waitStartedAt) / 1000).toFixed(1)}s`,
        );
      }
      client.removeListener("data", holdClientData);
      for (const chunk of pending) socket.write(chunk);
      pending.length = 0;
      pendingBytes = 0;
      pausedForBackpressure = false;
      client.pipe(socket);
      socket.pipe(client);
      socket.on("error", closeBoth);
      client.on("end", () => socket.end());
      socket.on("end", () => client.end());
    };

    socket.once("connect", onWaitConnect);
    socket.once("error", onWaitError);
  };

  attempt();
});

// A connection to a stopped application must not take the listener down with it.
server.on("error", (error) => {
  console.error(`[forward] ${String(error)}`);
});

server.listen(listenPort, listenHost, () => {
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : listenPort;
  console.log(
    `[forward] listening on ${listenHost}:${boundPort} -> ${targetHost}:${targetPort} (refused retry up to ${retryWindowMs}ms every ${retryIntervalMs}ms)`,
  );
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    console.log(`[forward] ${signal}; closing ${listenHost}:${listenPort}`);
    server.close(() => process.exit(0));
  });
}
