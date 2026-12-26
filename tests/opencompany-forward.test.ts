import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";

const FORWARD_SCRIPT = path.join(process.cwd(), "deploy", "forward", "opencompany-forward.mjs");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Forward {
  port: number;
  output: () => string;
  stop: () => Promise<void>;
}

async function startForward(env: Record<string, string>): Promise<Forward> {
  const port = await freePort();
  const child = spawn(process.execPath, [FORWARD_SCRIPT], {
    env: {
      ...process.env,
      FORWARD_BIND: "127.0.0.1",
      FORWARD_PORT: String(port),
      FORWARD_HOST: "127.0.0.1",
      FORWARD_RETRY_MS: "2500",
      FORWARD_RETRY_INTERVAL_MS: "40",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  const deadline = Date.now() + 5_000;
  while (!output.includes("listening on") && Date.now() < deadline && child.exitCode === null) {
    await sleep(20);
  }
  if (!output.includes("listening on")) {
    child.kill();
    throw new Error(`forward did not start: ${output}`);
  }
  return {
    port,
    output: () => output,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        const force = setTimeout(() => child.kill("SIGKILL"), 1500);
        force.unref();
        child.once("exit", () => {
          clearTimeout(force);
          resolve();
        });
        child.kill("SIGTERM");
      }),
  };
}

function readData(socket: net.Socket, expected: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for "${expected}" (got "${data}")`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      data += chunk.toString();
      if (data.includes(expected)) {
        cleanup();
        resolve(data);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`socket closed before "${expected}" (got "${data}")`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", onError);
  });
}

function waitForClose(socket: net.Socket, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      socket.removeListener("close", onClose);
      reject(new Error("socket did not close in time"));
    }, timeoutMs);
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.once("close", onClose);
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

async function connectClient(port: number): Promise<net.Socket> {
  const client = net.connect(port, "127.0.0.1");
  client.on("error", () => {});
  await once(client, "connect");
  return client;
}

test("the forward holds a client while the port is refused and completes the request when the upstream appears", async () => {
  const targetPort = await freePort();
  const forward = await startForward({
    FORWARD_TARGET_PORT: String(targetPort),
    FORWARD_RETRY_MS: "3000",
    FORWARD_RETRY_INTERVAL_MS: "40",
  });
  let upstreamConnections = 0;
  let upstream: net.Server | null = null;
  const client = await connectClient(forward.port);
  try {
    client.write("request body that must survive the wait");
    // Nothing listens on the target port yet: the forward gets several refusals.
    await sleep(300);
    const reply = readData(client, "echo:");
    upstream = net.createServer((socket) => {
      upstreamConnections += 1;
      socket.on("error", () => {});
      socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
    });
    await new Promise<void>((resolve) => upstream!.listen(targetPort, "127.0.0.1", resolve));

    assert.equal(await reply, "echo:request body that must survive the wait");
    assert.equal(upstreamConnections, 1);
    assert.match(forward.output(), /accepted after \d+ attempt\(s\)/);
  } finally {
    client.destroy();
    await forward.stop();
    if (upstream) await closeServer(upstream);
  }
});

test("the forward holds a large request across the delay and delivers every byte once the upstream appears", async () => {
  const targetPort = await freePort();
  const forward = await startForward({
    FORWARD_TARGET_PORT: String(targetPort),
    FORWARD_RETRY_MS: "3000",
    FORWARD_RETRY_INTERVAL_MS: "40",
  });
  const total = 5 * 1024 * 1024;
  const body = Buffer.alloc(total, 0x61);
  let received = 0;
  let upstream: net.Server | null = null;
  const client = await connectClient(forward.port);
  try {
    // More than the 4 MB hold cap, so the forward pauses the client and resumes
    // it after the upstream accepts the connection.
    client.write(body);
    await sleep(250);
    upstream = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (chunk) => (received += chunk.length));
    });
    await new Promise<void>((resolve) => upstream!.listen(targetPort, "127.0.0.1", resolve));

    const deadline = Date.now() + 5000;
    while (received < total && Date.now() < deadline) await sleep(20);
    assert.equal(received, total);
    assert.match(forward.output(), /accepted after \d+ attempt\(s\)/);
  } finally {
    client.destroy();
    await forward.stop();
    if (upstream) await closeServer(upstream);
  }
});

test("the forward closes the client after the bounded retry window when the upstream never appears", async () => {
  const targetPort = await freePort();
  const forward = await startForward({
    FORWARD_TARGET_PORT: String(targetPort),
    FORWARD_RETRY_MS: "350",
    FORWARD_RETRY_INTERVAL_MS: "50",
  });
  const client = await connectClient(forward.port);
  try {
    const startedAt = Date.now();
    const closed = waitForClose(client);
    client.write("too early");
    await closed;
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 250, `the forward closed too early (${elapsed}ms)`);
    assert.ok(elapsed < 3000, `the forward waited past its bound (${elapsed}ms)`);
    assert.match(forward.output(), /still refused after \d+ attempt\(s\)/);
  } finally {
    client.destroy();
    await forward.stop();
  }
});

test("the forward stops retrying when the client disconnects during the wait", async () => {
  const targetPort = await freePort();
  const forward = await startForward({
    FORWARD_TARGET_PORT: String(targetPort),
    FORWARD_RETRY_MS: "2000",
    FORWARD_RETRY_INTERVAL_MS: "40",
  });
  let upstreamConnections = 0;
  let upstream: net.Server | null = null;
  const client = await connectClient(forward.port);
  try {
    client.write("gone");
    await sleep(120);
    client.destroy();
    await sleep(150);

    upstream = net.createServer((socket) => {
      upstreamConnections += 1;
      socket.on("error", () => {});
      socket.end();
    });
    await new Promise<void>((resolve) => upstream!.listen(targetPort, "127.0.0.1", resolve));
    await sleep(300);

    assert.equal(upstreamConnections, 0, "a closed client must not reach the upstream later");
    assert.doesNotMatch(forward.output(), /accepted after/);
  } finally {
    client.destroy();
    await forward.stop();
    if (upstream) await closeServer(upstream);
  }
});

test("the forward does not retry or replay once the upstream has connected", async () => {
  const targetPort = await freePort();
  const sockets: net.Socket[] = [];
  let upstreamConnections = 0;
  const upstream = net.createServer((socket) => {
    upstreamConnections += 1;
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise<void>((resolve) => upstream.listen(targetPort, "127.0.0.1", resolve));
  const forward = await startForward({
    FORWARD_TARGET_PORT: String(targetPort),
    FORWARD_RETRY_MS: "2000",
    FORWARD_RETRY_INTERVAL_MS: "40",
  });
  const client = await connectClient(forward.port);
  try {
    const reply = readData(client, "first");
    client.write("first");
    assert.equal(await reply, "first");
    assert.equal(upstreamConnections, 1);

    const closed = waitForClose(client);
    for (const socket of sockets) socket.destroy();
    await closed;
    await sleep(250);

    assert.equal(upstreamConnections, 1, "the forward must not reconnect an already connected client");
    assert.doesNotMatch(forward.output(), /accepted after/);
  } finally {
    client.destroy();
    await forward.stop();
    await closeServer(upstream);
  }
});
