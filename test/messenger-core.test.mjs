import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  limits,
  startPeer,
} from "../extensions/session-messenger/messenger-core.mjs";

// Short base path: macOS tmpdir() would exceed the Unix socket path limit.
function makeTempRoot(prefix) {
  return fs.mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), prefix));
}

async function withPeers(run) {
  const root = await makeTempRoot("sm-test-");
  const socketDirectory = path.join(root, "sockets");
  const received = [];
  const peers = [];

  try {
    const suffix = `${process.pid}-${Date.now()}-${Math.random()}`;
    const alpha = await startPeer({
      sessionId: `alpha-${suffix}`,
      alias: "alpha",
      cwd: path.join(root, "alpha"),
      stateRoot: root,
      socketDirectory,
      onMessage: async (message) => received.push(message),
    });
    peers.push(alpha);

    const beta = await startPeer({
      sessionId: `beta-${suffix}`,
      alias: "beta",
      cwd: path.join(root, "beta"),
      stateRoot: root,
      socketDirectory,
    });
    peers.push(beta);

    await run({ alpha, beta, received, root, socketDirectory });
  } finally {
    await Promise.allSettled(peers.map((peer) => peer.stop()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("discovers peers and identifies the current session", async () => {
  await withPeers(async ({ alpha }) => {
    const sessions = await alpha.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions.find((item) => item.alias === "alpha").current, true);
    assert.equal(sessions.find((item) => item.alias === "beta").current, false);
  });
});

test("sends authenticated messages by alias and persists them in the inbox", async () => {
  await withPeers(async ({ alpha, beta, received }) => {
    const result = await beta.sendMessage({
      target: "alpha",
      message: "Please check the API contract.",
      delivery: "prompt",
    });

    assert.equal(result.target.alias, "alpha");
    assert.equal(result.delivery, "prompt");
    assert.equal(result.replyRequested, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].kind, "message");
    assert.equal(received[0].replyRequested, true);
    assert.equal(received[0].from.alias, "beta");
    assert.equal(received[0].message, "Please check the API contract.");

    const inbox = await alpha.readInbox();
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, received[0].id);
  });
});

test("supports alias changes, persistence, and unambiguous prefixes", async () => {
  await withPeers(async ({ alpha, beta, received, root, socketDirectory }) => {
    await alpha.setAlias("backend-review");
    const sessions = await beta.listSessions({ includeCurrent: false });
    assert.equal(sessions[0].alias, "backend-review");

    await beta.sendMessage({
      target: "backend",
      message: "Status?",
      delivery: "notify",
    });
    assert.equal(received[0].delivery, "notify");
    assert.equal(received[0].replyRequested, false);

    const identity = alpha.identity();
    await alpha.stop();
    const resumed = await startPeer({
      sessionId: identity.sessionId,
      cwd: identity.cwd,
      stateRoot: root,
      socketDirectory,
    });
    try {
      assert.equal(resumed.identity().alias, "backend-review");
    } finally {
      await resumed.stop();
    }
  });
});

test("rejects empty and oversized messages", async () => {
  await withPeers(async ({ beta }) => {
    await assert.rejects(
      beta.sendMessage({ target: "alpha", message: "   " }),
      /cannot be empty/
    );
    await assert.rejects(
      beta.sendMessage({ target: "alpha", message: "x".repeat(33 * 1024) }),
      /exceeds/
    );
    await assert.rejects(
      beta.sendMessage({
        target: "alpha",
        message: "Reply required",
        delivery: "notify",
        replyRequested: true,
      }),
      /require delivery='prompt'/
    );
  });
});

test("correlates replies without requesting another reply", async () => {
  await withPeers(async ({ alpha, beta }) => {
    const request = await beta.sendMessage({
      target: "alpha",
      message: "What changed?",
      delivery: "prompt",
    });

    await alpha.sendMessage({
      target: "beta",
      message: "The API contract changed.",
      delivery: "notify",
      kind: "reply",
      replyToMessageId: request.messageId,
      replyRequested: false,
    });

    const inbox = await beta.readInbox();
    assert.equal(inbox[0].kind, "reply");
    assert.equal(inbox[0].replyToMessageId, request.messageId);
    assert.equal(inbox[0].replyRequested, false);
    assert.equal(inbox[0].message, "The API contract changed.");
  });
});

test("rejects replies without correlation metadata", async () => {
  await withPeers(async ({ beta }) => {
    await assert.rejects(
      beta.sendMessage({
        target: "alpha",
        message: "Uncorrelated reply",
        delivery: "notify",
        kind: "reply",
      }),
      /require replyToMessageId/
    );
  });
});

test("assigns a default alias from folder name and session ID", async () => {
  const root = await makeTempRoot("sm-default-");
  const peer = await startPeer({
    sessionId: "fc6e0e4b-4f26-40d1-8634-e5068530a85b",
    cwd: path.join(root, "some-very-long-project-name"),
    stateRoot: root,
    socketDirectory: path.join(root, "sockets"),
  });
  try {
    assert.equal(peer.identity().alias, "some-very-long-project-name-fc");
  } finally {
    await peer.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects ambiguous aliases", async () => {
  const root = await makeTempRoot("sm-ambiguous-");
  const socketDirectory = path.join(root, "sockets");
  const peers = [];
  try {
    const suffix = `${process.pid}-${Date.now()}-${Math.random()}`;
    for (const [id, alias] of [
      ["one", "api-one"],
      ["two", "api-two"],
      ["sender", "sender"],
    ]) {
      peers.push(
        await startPeer({
          sessionId: `${id}-${suffix}`,
          alias,
          cwd: path.join(root, id),
          stateRoot: root,
          socketDirectory,
        })
      );
    }

    await assert.rejects(
      peers[2].sendMessage({ target: "api", message: "Hello" }),
      /ambiguous/
    );
  } finally {
    await Promise.allSettled(peers.map((peer) => peer.stop()));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rejects requests when the registry authentication token is tampered with", async () => {
  await withPeers(async ({ beta, root }) => {
    const sessionsDirectory = path.join(root, "v1", "sessions");
    const files = await fs.readdir(sessionsDirectory);
    for (const file of files) {
      const fullPath = path.join(sessionsDirectory, file);
      const entry = JSON.parse(await fs.readFile(fullPath, "utf8"));
      if (entry.alias !== "alpha") continue;
      entry.token = "0".repeat(entry.token.length);
      await fs.writeFile(fullPath, `${JSON.stringify(entry)}\n`);
    }

    await assert.rejects(
      beta.sendMessage({ target: "alpha", message: "This must be rejected." }),
      /Authentication failed/
    );
  });
});

test("removes stale registry entries even when their pid is alive", async () => {
  await withPeers(async ({ alpha, root }) => {
    const sessionsDirectory = path.join(root, "v1", "sessions");
    const staleFile = path.join(sessionsDirectory, "stale.json");
    await fs.writeFile(
      staleFile,
      `${JSON.stringify({
        protocol: 1,
        sessionId: "stale-session",
        alias: "stale",
        cwd: root,
        pid: process.pid,
        endpoint: "unused",
        token: "unused",
        startedAt: new Date(0).toISOString(),
        updatedAt: new Date(Date.now() - limits.registryTtlMs - 1_000).toISOString(),
      })}\n`
    );

    const sessions = await alpha.listSessions();
    assert.equal(sessions.some((item) => item.alias === "stale"), false);
    await assert.rejects(fs.access(staleFile), /ENOENT/);
  });
});

test("serializes concurrent sends into the inbox without loss", async () => {
  await withPeers(async ({ alpha, beta, received }) => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        beta.sendMessage({ target: "alpha", message: `m${i}`, delivery: "notify" })
      )
    );
    assert.equal(new Set(results.map((r) => r.messageId)).size, 20);
    assert.equal((await alpha.readInbox({ limit: 100 })).length, 20);
    assert.equal(received.length, 20);
  });
});

test("fails fast with a clear error when the target is gone", async () => {
  await withPeers(async ({ alpha, beta }) => {
    await alpha.stop();
    await assert.rejects(
      beta.sendMessage({ target: "alpha", message: "hello", delivery: "notify" }),
      /No active session|no longer active|ECONNREFUSED|ENOENT/
    );
  });
});

// Fake peer: registers a real registry entry backed by a scripted socket server.
async function withFakePeer(root, socketDirectory, behave, run) {
  const sessionId = `fake-${process.pid}-${Date.now()}-${Math.random()}`;
  const id = crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\sm-fake-${id}`
      : path.join(socketDirectory, `${id}.sock`);
  const registryFile = path.join(root, "v1", "sessions", `${id}.json`);
  const state = { connections: 0, sockets: [], registryFile };
  const server = net.createServer((socket) => {
    state.connections += 1;
    state.sockets.push(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      behave(state.connections, socket, JSON.parse(buffer.split("\n")[0]), state);
    });
  });
  await new Promise((resolve) => server.listen(endpoint, resolve));
  await fs.writeFile(
    registryFile,
    JSON.stringify({
      protocol: 1,
      sessionId,
      alias: "fake",
      cwd: root,
      pid: process.pid,
      endpoint,
      token: "t".repeat(64),
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  );
  try {
    await run(state);
  } finally {
    state.sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  }
}

const ack = (socket, request) =>
  socket.end(`${JSON.stringify({ ok: true, messageId: request.id, receivedAt: "now" })}\n`);

test("retries a dropped connection and succeeds with the same message id", async () => {
  await withPeers(async ({ beta, root, socketDirectory }) => {
    const ids = [];
    await withFakePeer(
      root,
      socketDirectory,
      (n, socket, request) => {
        ids.push(request.id);
        if (n === 1) socket.destroy();
        else ack(socket, request);
      },
      async (state) => {
        const result = await beta.sendMessage({ target: "fake", message: "hi", delivery: "notify" });
        assert.equal(state.connections, 2);
        assert.equal(ids[0], ids[1]);
        assert.equal(result.messageId, ids[0]);
      }
    );
  });
});

test("gives up after the configured attempts on persistent drops", async () => {
  await withPeers(async ({ root, socketDirectory }) => {
    const sender = await startPeer({
      sessionId: `sender-${process.pid}-${Math.random()}`,
      alias: "sender",
      cwd: root,
      stateRoot: root,
      socketDirectory,
      sendAttempts: 3,
    });
    try {
      await withFakePeer(root, socketDirectory, (n, socket) => socket.destroy(), async (state) => {
        await assert.rejects(
          sender.sendMessage({ target: "fake", message: "hi", delivery: "notify" }),
          /closed the connection|ECONNRESET|EPIPE/
        );
        assert.equal(state.connections, 3);
      });
    } finally {
      await sender.stop();
    }
  });
});

test("does not retry when the target rejects the request", async () => {
  await withPeers(async ({ beta, root, socketDirectory }) => {
    await withFakePeer(
      root,
      socketDirectory,
      (n, socket) => socket.end(`${JSON.stringify({ ok: false, error: "Authentication failed." })}\n`),
      async (state) => {
        await assert.rejects(
          beta.sendMessage({ target: "fake", message: "hi", delivery: "notify" }),
          /Authentication failed/
        );
        assert.equal(state.connections, 1);
      }
    );
  });
});

test("retries on response timeout, then reports a timeout", async () => {
  await withPeers(async ({ root, socketDirectory }) => {
    const sender = await startPeer({
      sessionId: `sender-${process.pid}-${Math.random()}`,
      alias: "sender",
      cwd: root,
      stateRoot: root,
      socketDirectory,
      connectTimeoutMs: 100,
      sendAttempts: 2,
    });
    try {
      await withFakePeer(root, socketDirectory, () => {}, async (state) => {
        await assert.rejects(
          sender.sendMessage({ target: "fake", message: "hi", delivery: "notify" }),
          /Timed out/
        );
        assert.equal(state.connections, 2);
      });
    } finally {
      await sender.stop();
    }
  });
});

test("reports the target as no longer active when it vanishes between attempts", async () => {
  await withPeers(async ({ beta, root, socketDirectory }) => {
    await withFakePeer(
      root,
      socketDirectory,
      (n, socket, request, state) => {
        fs.rm(state.registryFile, { force: true }).then(() => socket.destroy());
      },
      async (state) => {
        await assert.rejects(
          beta.sendMessage({ target: "fake", message: "hi", delivery: "notify" }),
          /no longer active/
        );
        assert.equal(state.connections, 1);
      }
    );
  });
});

test("acknowledges a duplicate message id without redelivering it", async () => {
  const root = await makeTempRoot("sm-test-");
  const socketDirectory = path.join(root, "sockets");
  const received = [];
  const sessionId = `dup-${process.pid}-${Math.random()}`;
  const peer = await startPeer({
    sessionId,
    alias: "dup",
    cwd: root,
    stateRoot: root,
    socketDirectory,
    onMessage: (message) => received.push(message),
  });
  try {
    const entry = JSON.parse(
      await fs.readFile(
        path.join(
          root,
          "v1",
          "sessions",
          `${crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 24)}.json`
        ),
        "utf8"
      )
    );
    const request = JSON.stringify({
      protocol: 1,
      token: entry.token,
      id: "fixed-id",
      kind: "message",
      replyRequested: false,
      from: { sessionId: "x", alias: "x", cwd: "" },
      to: sessionId,
      message: "once",
      delivery: "notify",
    });
    const post = () =>
      new Promise((resolve, reject) => {
        const socket = net.createConnection(entry.endpoint);
        let data = "";
        socket.setEncoding("utf8");
        socket.on("connect", () => socket.write(`${request}\n`));
        socket.on("data", (chunk) => (data += chunk));
        socket.on("end", () => resolve(JSON.parse(data)));
        socket.on("error", reject);
      });
    const first = await post();
    const second = await post();
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.receivedAt, first.receivedAt);
    assert.equal(received.length, 1);
    assert.equal((await peer.readInbox()).length, 1);
  } finally {
    await peer.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ping reports latency without touching the inbox or delivery", async () => {
  await withPeers(async ({ alpha, beta, received }) => {
    const result = await beta.ping("alpha");
    assert.equal(result.target.alias, "alpha");
    assert.ok(result.latencyMs >= 0);
    assert.equal(received.length, 0);
    assert.equal((await alpha.readInbox()).length, 0);
  });
});

test("clears the inbox and reports how many messages were removed", async () => {
  await withPeers(async ({ alpha, beta }) => {
    await beta.sendMessage({ target: "alpha", message: "a", delivery: "notify" });
    await beta.sendMessage({ target: "alpha", message: "b", delivery: "notify" });
    assert.equal(await alpha.clearInbox(), 2);
    assert.equal((await alpha.readInbox()).length, 0);
  });
});

test("waitForMessage returns a later message and times out otherwise", async () => {
  await withPeers(async ({ alpha, beta }) => {
    assert.equal(await alpha.waitForMessage({ from: "beta", timeoutMs: 200 }), null);
    const pending = alpha.waitForMessage({ from: "beta", timeoutMs: 5_000 });
    await beta.sendMessage({ target: "alpha", message: "ready", delivery: "notify" });
    assert.equal((await pending).message, "ready");
  });
});
