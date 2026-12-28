import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import {
  buildWorkerPrompt,
  createDeliveryQueue,
  createSmsController,
  createWorktree,
  extractAssistantContent,
  fitReply,
  formatQueue,
  formatWorkers,
  limits,
  parseSpawnArgs,
  takeToken,
  startPeer,
} from "../com.github.copilot/extensions/session-messenger/messenger-core.mjs";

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
    let request = JSON.stringify({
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

    // A retry can arrive while the first delivery is still being written.
    request = request.replace("fixed-id", "racing-id");
    const [left, right] = await Promise.all([post(), post()]);
    assert.equal(left.ok, true);
    assert.equal(right.receivedAt, left.receivedAt);
    assert.equal(received.length, 2);
    assert.equal((await peer.readInbox()).length, 2);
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

test("parses worker spawn arguments with options before the task", () => {
  assert.deepEqual(parseSpawnArgs("api fix the bug"), {
    name: "api", cwd: undefined, worktree: false, task: "fix the bug",
  });
  assert.deepEqual(parseSpawnArgs('web --cwd "/tmp/my proj" --worktree add --cwd docs'), {
    name: "web", cwd: "/tmp/my proj", worktree: true, task: "add --cwd docs",
  });
  assert.throws(() => parseSpawnArgs("api"), /task is required/);
  assert.throws(() => parseSpawnArgs("api --cwd"), /requires a path/);
  assert.throws(() => parseSpawnArgs("bad/name task"), /Worker name/);
  assert.throws(() => parseSpawnArgs(""), /name is required/);
});

test("worker prompt names the coordinator and the reporting channel", () => {
  const prompt = buildWorkerPrompt({
    name: "api", task: "do x", cwd: "/w", branch: "sms/api",
    coordinator: { alias: "boss", sessionId: "s1" },
  });
  assert.match(prompt, /worker 'api'.*'boss'/);
  assert.match(prompt, /session_messenger_send/);
  assert.match(prompt, /send_session_message.*"s1"/);
  assert.match(prompt, /sms\/api/);
});

test("creates an isolated git worktree and rejects non-repositories", async () => {
  const root = await makeTempRoot("sm-wt-");
  try {
    const repo = path.join(root, "repo");
    await fs.mkdir(repo);
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i");

    const first = await createWorktree(repo, "w1");
    assert.equal(first.branch, "sms/w1");
    assert.equal(first.worktree, path.join(`${await fs.realpath(repo)}.worktrees`, "w1"));
    assert.ok((await fs.stat(first.worktree)).isDirectory());

    await assert.rejects(createWorktree(repo, "w1"), /already|exists/i);
    await assert.rejects(createWorktree(root, "w2"), /not inside a git repository/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(path.join(root, "repo.worktrees"), { recursive: true, force: true });
  }
});

test("spawn argument edge cases: option order, quoting, lookalike flags, name length", () => {
  assert.deepEqual(parseSpawnArgs("a --worktree --cwd /p do it"), {
    name: "a", cwd: "/p", worktree: true, task: "do it",
  });
  assert.equal(parseSpawnArgs("a --cwd '/x y' t").cwd, "/x y");
  assert.equal(parseSpawnArgs("a --cwdx t").task, "--cwdx t");
  assert.equal(parseSpawnArgs("a --worktrees t").worktree, false);
  assert.throws(() => parseSpawnArgs("a --worktree"), /task is required/);
  assert.doesNotThrow(() => parseSpawnArgs(`${"n".repeat(40)} t`));
  assert.throws(() => parseSpawnArgs(`${"n".repeat(41)} t`), /Worker name/);
  assert.throws(() => parseSpawnArgs("-bad t"), /Worker name/);
});

async function makeRepo(root) {
  const repo = path.join(root, "repo");
  await fs.mkdir(path.join(repo, "src", "deep"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i");
  return { repo, git };
}

test("worktree from a subdirectory lands beside the repository root", async () => {
  const root = await makeTempRoot("sm-wt-");
  try {
    const { repo } = await makeRepo(root);
    const result = await createWorktree(path.join(repo, "src", "deep"), "sub");
    assert.equal(result.worktree, path.join(`${await fs.realpath(repo)}.worktrees`, "sub"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("worktree reuses an existing branch after its worktree was removed", async () => {
  const root = await makeTempRoot("sm-wt-");
  try {
    const { repo, git } = await makeRepo(root);
    const first = await createWorktree(repo, "again");
    git("worktree", "remove", "--force", first.worktree);
    const second = await createWorktree(repo, "again");
    assert.equal(second.branch, "sms/again");
    assert.ok((await fs.stat(second.worktree)).isDirectory());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("two workers get separate worktrees and branches", async () => {
  const root = await makeTempRoot("sm-wt-");
  try {
    const { repo } = await makeRepo(root);
    const [a, b] = await Promise.all([createWorktree(repo, "wa"), createWorktree(repo, "wb")]);
    assert.notEqual(a.worktree, b.worktree);
    assert.notEqual(a.branch, b.branch);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ping against a peer that does not know it fails with its error and is not retried", async () => {
  await withPeers(async ({ beta, root, socketDirectory }) => {
    await withFakePeer(
      root,
      socketDirectory,
      (n, socket) => socket.end(`${JSON.stringify({ ok: false, error: "Message cannot be empty." })}\n`),
      async (state) => {
        await assert.rejects(beta.ping("fake"), /Message cannot be empty/);
        assert.equal(state.connections, 1);
      }
    );
  });
});

test("ping to a stopped peer fails and ping with a wrong token is rejected", async () => {
  const root = await makeTempRoot("sm-test-");
  const socketDirectory = path.join(root, "sockets");
  const sessionId = `ptok-${process.pid}-${Math.random()}`;
  const peer = await startPeer({ sessionId, alias: "ptok", cwd: root, stateRoot: root, socketDirectory });
  try {
    const id = crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
    const entry = JSON.parse(await fs.readFile(path.join(root, "v1", "sessions", `${id}.json`), "utf8"));
    const reply = await new Promise((resolve, reject) => {
      const socket = net.createConnection(entry.endpoint);
      let data = "";
      socket.setEncoding("utf8");
      socket.on("connect", () =>
        socket.write(`${JSON.stringify({ protocol: 1, type: "ping", token: "wrong", to: sessionId })}\n`)
      );
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(JSON.parse(data)));
      socket.on("error", reject);
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.pong, undefined);
    assert.match(reply.error, /Authentication failed/);
  } finally {
    await peer.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("waitForMessage ignores older messages and other senders", async () => {
  await withPeers(async ({ alpha, beta, root, socketDirectory }) => {
    await beta.sendMessage({ target: "alpha", message: "old", delivery: "notify" });
    const gamma = await startPeer({
      sessionId: `gamma-${process.pid}-${Math.random()}`,
      alias: "gamma",
      cwd: root,
      stateRoot: root,
      socketDirectory,
    });
    try {
      const since = Date.now() + 5;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const pending = alpha.waitForMessage({ from: "beta", sinceMs: since, timeoutMs: 2_000 });
      await gamma.sendMessage({ target: "alpha", message: "wrong sender", delivery: "notify" });
      await beta.sendMessage({ target: "alpha", message: "fresh", delivery: "notify" });
      assert.equal((await pending).message, "fresh");
    } finally {
      await gamma.stop();
    }
  });
});

test("clearing the inbox while sends are in flight loses no message sent afterwards", async () => {
  await withPeers(async ({ alpha, beta }) => {
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        beta.sendMessage({ target: "alpha", message: `pre${i}`, delivery: "notify" })
      )
    );
    const clearing = alpha.clearInbox();
    await clearing;
    await beta.sendMessage({ target: "alpha", message: "post", delivery: "notify" });
    const inbox = await alpha.readInbox({ limit: 100 });
    assert.deepEqual(inbox.map((m) => m.message), ["post"]);
    assert.equal(await alpha.clearInbox(), 1);
    assert.equal(await alpha.clearInbox(), 0);
  });
});

const sha = (value) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
const registryPath = (root, sessionId) => path.join(root, "v1", "sessions", `${sha(sessionId)}.json`);

function rawRequest(endpoint, payload, { raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(raw ? payload : `${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => (data += chunk));
    socket.on("end", () => resolve(JSON.parse(data)));
    socket.on("error", reject);
  });
}

async function withSoloPeer(run, options = {}) {
  const root = await makeTempRoot("sm-test-");
  const sessionId = `solo-${process.pid}-${Math.random()}`;
  const peer = await startPeer({
    sessionId,
    alias: "solo",
    cwd: root,
    stateRoot: root,
    socketDirectory: path.join(root, "sockets"),
    ...options,
  });
  try {
    const entry = JSON.parse(await fs.readFile(registryPath(root, sessionId), "utf8"));
    await run({ peer, root, sessionId, entry });
  } finally {
    await peer.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("retry re-resolves a restarted target and uses its new token", async () => {
  await withPeers(async ({ beta, root, socketDirectory }) => {
    const tokens = [];
    await withFakePeer(
      root,
      socketDirectory,
      (n, socket, request, state) => {
        tokens.push(request.token);
        if (n > 1) return ack(socket, request);
        fs.readFile(state.registryFile, "utf8")
          .then((text) =>
            fs.writeFile(
              state.registryFile,
              JSON.stringify({ ...JSON.parse(text), token: "n".repeat(64), updatedAt: new Date().toISOString() })
            )
          )
          .then(() => socket.destroy());
      },
      async () => {
        await beta.sendMessage({ target: "fake", message: "hi", delivery: "notify" });
        assert.equal(tokens.length, 2);
        assert.notEqual(tokens[0], tokens[1]);
        assert.equal(tokens[1], "n".repeat(64));
      }
    );
  });
});

test("a non-transient socket error (EACCES) is not retried", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  await withPeers(async ({ beta, root }) => {
    const endpoint = path.join(root, "locked.sock");
    const server = net.createServer();
    await new Promise((resolve) => server.listen(endpoint, resolve));
    await fs.chmod(endpoint, 0);
    await fs.writeFile(
      path.join(root, "v1", "sessions", "locked.json"),
      JSON.stringify({
        protocol: 1, sessionId: "locked", alias: "locked", cwd: root, pid: process.pid,
        endpoint, token: "t", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      })
    );
    try {
      const started = Date.now();
      await assert.rejects(
        beta.sendMessage({ target: "locked", message: "hi", delivery: "notify" }),
        (error) => error.code === "EACCES"
      );
      assert.ok(Date.now() - started < 200, "a retry would add at least 250 ms of backoff");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("rejects reply options that contradict each other", async () => {
  await withPeers(async ({ beta }) => {
    await assert.rejects(
      beta.sendMessage({ target: "alpha", message: "x", delivery: "notify", replyRequested: true }),
      /require delivery='prompt'/
    );
    await assert.rejects(
      beta.sendMessage({
        target: "alpha", message: "x", delivery: "prompt", kind: "reply",
        replyToMessageId: "m1", replyRequested: true,
      }),
      /cannot request another automatic reply/
    );
  });
});

test("rejects requests with a wrong protocol version or recipient", async () => {
  await withSoloPeer(async ({ entry, sessionId }) => {
    const base = { token: entry.token, to: sessionId, message: "x", delivery: "notify" };
    assert.match((await rawRequest(entry.endpoint, { ...base, protocol: 99 })).error, /Unsupported protocol/);
    assert.match(
      (await rawRequest(entry.endpoint, { ...base, protocol: 1, to: "someone-else" })).error,
      /different session/
    );
  });
});

test("rejects oversized requests on the server side", async () => {
  await withSoloPeer(async ({ entry }) => {
    const reply = await rawRequest(entry.endpoint, "x".repeat(limits.maxWireBytes + 10), { raw: true });
    assert.match(reply.error, /wire-size limit/);
  });
});

test("accepts a maximum-size message whose JSON escaping expands it", async () => {
  await withPeers(async ({ alpha, beta }) => {
    // Escape characters take six bytes each once serialized (\\u001b).
    const message = `${"\u001b".repeat(limits.maxMessageBytes - 1)}x`;
    await beta.sendMessage({ target: "alpha", message, delivery: "notify" });
    assert.equal((await alpha.readInbox({ limit: 1 }))[0].message, message);
  });
});

test("rotates the inbox past 1 MB keeping the newest messages", async () => {
  await withPeers(async ({ alpha, beta, root }) => {
    const filler = "x".repeat(5_000);
    for (let i = 0; i < 230; i += 1) {
      await beta.sendMessage({ target: "alpha", message: `m${i} ${filler}`, delivery: "notify" });
    }
    const files = await fs.readdir(path.join(root, "v1", "inbox"));
    const content = await fs.readFile(path.join(root, "v1", "inbox", files[0]), "utf8");
    const lines = content.split("\n").filter(Boolean);
    assert.ok(lines.length < 230 && lines.length >= 200);
    assert.ok(Buffer.byteLength(content) < 1.2 * 1024 * 1024);
    assert.match(JSON.parse(lines.at(-1)).message, /^m229 /);
    assert.equal((await alpha.readInbox({ limit: 1 }))[0].message.slice(0, 4), "m229");
  });
});

test("registry cleanup removes corrupted entries and dead processes with fresh timestamps", async () => {
  await withPeers(async ({ beta, root }) => {
    const dir = path.join(root, "v1", "sessions");
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    await fs.writeFile(path.join(dir, "corrupt.json"), "{not json");
    await fs.writeFile(path.join(dir, "partial.json"), JSON.stringify({ protocol: 1, sessionId: "p" }));
    await fs.writeFile(
      path.join(dir, "dead.json"),
      JSON.stringify({
        protocol: 1, sessionId: "dead", alias: "dead", cwd: root, pid: deadPid,
        endpoint: "/x", token: "t", startedAt: "x", updatedAt: new Date().toISOString(),
      })
    );
    const aliases = (await beta.listSessions()).map((x) => x.alias);
    assert.deepEqual(aliases.sort(), ["alpha", "beta"]);
    const left = await fs.readdir(dir);
    assert.ok(!left.includes("corrupt.json") && !left.includes("dead.json") && !left.includes("partial.json"));
  });
});

test("stop does not remove a registry file now owned by another process", async () => {
  const root = await makeTempRoot("sm-test-");
  const sessionId = `own-${process.pid}-${Math.random()}`;
  const peer = await startPeer({
    sessionId, alias: "own", cwd: root, stateRoot: root, socketDirectory: path.join(root, "sockets"),
  });
  try {
    const file = registryPath(root, sessionId);
    const entry = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...entry, token: "someone-else" }));
    await peer.stop();
    assert.ok((await fs.stat(file)).isFile());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fitReply never splits multibyte characters and respects the byte limit", () => {
  const text = "😀".repeat(50);
  const fitted = fitReply(text, 60);
  assert.ok(Buffer.byteLength(fitted) <= 60);
  assert.match(fitted, /\[Reply truncated by Session Messenger\]$/);
  assert.doesNotMatch(fitted, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  assert.equal(fitReply("short", 60), "short");
});

test("extractAssistantContent handles the supported response shapes", () => {
  assert.equal(extractAssistantContent({ data: { content: "  hi " } }), "hi");
  assert.equal(extractAssistantContent({ content: [{ text: "a" }, "b", { content: "c" }, {}] }), "a\nb\nc");
  assert.equal(extractAssistantContent({ data: {} }), "");
  assert.equal(extractAssistantContent(undefined), "");
});

test("takeToken handles plain, quoted and missing tokens", () => {
  assert.deepEqual(takeToken("a b c"), { token: "a", rest: "b c" });
  assert.deepEqual(takeToken('"x y" rest'), { token: "x y", rest: "rest" });
  assert.deepEqual(takeToken("   "), { token: null, rest: "" });
});

test("delivery queue keeps order when a task fails and tracks its state", async () => {
  const queue = createDeliveryQueue();
  const order = [];
  const results = [
    queue.enqueue("a", async () => { await new Promise((r) => setTimeout(r, 30)); order.push("a"); }),
    queue.enqueue("b", async () => { order.push("b"); throw new Error("boom"); }),
    queue.enqueue("c", async () => { order.push("c"); }),
  ];
  assert.equal(queue.state.pending, 3);
  const settled = await Promise.allSettled(results);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(settled[1].status, "rejected");
  assert.equal(settled[2].status, "fulfilled");
  assert.deepEqual([queue.state.pending, queue.state.current], [0, null]);
  assert.match(formatQueue(queue.state), /vuota/);
});

test("a worker counts as reported only after a REPORT: message", () => {
  const workers = [{ name: "w", sessionId: "s1", cwd: "/w", branch: null }];
  const msg = (message) => ({ message, from: { sessionId: "s1" }, receivedAt: "2026-01-01T10:20:00Z" });
  const live = new Set(["s1"]);
  assert.match(formatWorkers(workers, live, []), /in corso/);
  assert.match(formatWorkers(workers, live, [msg("progress 50%")]), /in corso/);
  assert.match(formatWorkers(workers, live, [msg("REPORT: done"), msg("progress")]), /ha riferito/);
  assert.match(formatWorkers(workers, new Set(), [msg("progress")]), /non attivo/);
  for (const text of ["Report: done", "Report w: done", "**REPORT**: done", "> report: ok"]) {
    assert.match(formatWorkers(workers, live, [msg(text)]), /ha riferito/, text);
  }
  for (const text of ["Report progress: 50%", "reporting: x", "see report: later", "Report w2: done"]) {
    assert.match(formatWorkers(workers, live, [msg(text)]), /in corso/, text);
  }
  assert.match(formatWorkers([], live, []), /Nessun worker/);
});

function makeController(overrides = {}) {
  const calls = { create: [], close: [], send: [] };
  const peer = {
    identity: () => ({ alias: "boss", sessionId: "boss-1" }),
    listSessions: async () => overrides.sessions ?? [],
    readInbox: async () => overrides.inbox ?? [],
    sendMessage: async (request) => {
      calls.send.push(request);
      return { target: { alias: "t" }, messageId: "abcdef123456" };
    },
  };
  const management = {
    create: overrides.create ?? (async (request) => {
      calls.create.push(request);
      return { sessionId: `sess-${calls.create.length}-0000` };
    }),
    close: overrides.close ?? (async (request) => { calls.close.push(request); }),
  };
  const sms = createSmsController({
    getPeer: () => peer, log: async () => {}, management, cwd: () => overrides.cwd ?? process.cwd(),
  });
  return { sms, calls };
}

test("/sms new rejects a duplicate name, even when two calls race", async () => {
  const { sms, calls } = makeController({
    create: async (request) => {
      await new Promise((r) => setTimeout(r, 30));
      return { sessionId: `sess-${request.name}-0000` };
    },
  });
  const outcomes = await Promise.all([sms.run("new dup do a"), sms.run("new dup do b")]);
  assert.equal(outcomes.filter((o) => /Worker 'dup' creato/.test(o)).length, 1);
  assert.equal(outcomes.filter((o) => /Esiste già/.test(o)).length, 1);
  assert.equal(sms.workers.size, 1);
  assert.match(await sms.run("new dup again"), /Esiste già/);
  assert.equal(calls.create.length, 0);
});

test("/sms new rolls back a fresh worktree and branch when session creation fails", async () => {
  const root = await makeTempRoot("sm-wt-");
  try {
    const { repo, git } = await makeRepo(root);
    const { sms } = makeController({
      cwd: repo,
      create: async () => { throw new Error("This session management tool is disabled"); },
    });
    await assert.rejects(sms.run("new fail --worktree task"), /disabled.*Worktree e branch rimossi/);
    assert.equal(git("branch", "--list", "sms/fail").toString().trim(), "");
    assert.equal(git("worktree", "list").toString().trim().split("\n").length, 1);
    assert.equal(sms.workers.size, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rollback keeps a branch that existed before the worktree", async () => {
  const root = await makeTempRoot("sm-wt-");
  try {
    const { repo, git } = await makeRepo(root);
    git("branch", "sms/keep");
    const { sms } = makeController({ cwd: repo, create: async () => { throw new Error("nope"); } });
    await assert.rejects(sms.run("new keep --worktree task"), /nope/);
    assert.match(git("branch", "--list", "sms/keep").toString(), /sms\/keep/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("/sms new passes the worker prompt and chosen cwd to the session API", async () => {
  const { sms, calls } = makeController();
  const out = await sms.run('new api --cwd "/tmp" fix the bug');
  assert.match(out, /Worker 'api' creato/);
  assert.equal(calls.create[0].cwd, path.resolve("/tmp"));
  assert.equal(calls.create[0].name, "api");
  assert.match(calls.create[0].prompt, /fix the bug/);
  assert.match(calls.create[0].prompt, /REPORT:/);
});

test("/sms close clears the worker, falls back to alias lookup, and reports unknown names", async () => {
  const { sms, calls } = makeController({ sessions: [{ alias: "other", sessionId: "other-id" }] });
  await sms.run("new w1 task");
  assert.match(await sms.run("close w1"), /chiusa/);
  assert.equal(calls.close[0].targetSessionId, "sess-1-0000");
  assert.equal(sms.workers.size, 0);
  assert.match(await sms.run("close other"), /chiusa/);
  assert.equal(calls.close[1].targetSessionId, "other-id");
  assert.match(await sms.run("close ghost"), /Nessuna sessione/);
  assert.equal(calls.close.length, 2);
});

test("/sms close forgets a worker whose session is gone and frees its name", async () => {
  const { sms } = makeController({ close: async () => { throw new Error("Session not found"); } });
  await sms.run("new w1 task");
  assert.match(await sms.run("close w1"), /Session not found.*non risulta attiva/);
  assert.equal(sms.workers.size, 0);
  assert.match(await sms.run("new w1 again"), /creato/);
});

test("/sms close keeps a worker that is still active when closing fails", async () => {
  const { sms } = makeController({
    sessions: [{ alias: "w1", sessionId: "sess-1-0000" }],
    close: async () => { throw new Error("disabled"); },
  });
  await sms.run("new w1 task");
  await assert.rejects(sms.run("close w1"), /disabled/);
  assert.equal(sms.workers.size, 1);
});

test("/sms reply resolves ids by prefix and rejects ambiguous or unknown ones", async () => {
  const inbox = [
    { id: "aa11", from: { sessionId: "s1", alias: "x" }, message: "m", receivedAt: "2026-01-01T00:00:00Z", kind: "message", delivery: "notify" },
    { id: "aa22", from: { sessionId: "s2", alias: "y" }, message: "m", receivedAt: "2026-01-01T00:00:00Z", kind: "message", delivery: "notify" },
  ];
  const { sms, calls } = makeController({ inbox });
  assert.match(await sms.run("reply aa answer"), /ambiguo/);
  assert.match(await sms.run("reply zz answer"), /Nessun messaggio/);
  assert.match(await sms.run("reply aa22 the answer"), /Risposta inviata/);
  assert.deepEqual(
    [calls.send[0].target, calls.send[0].kind, calls.send[0].replyToMessageId, calls.send[0].message],
    ["s2", "reply", "aa22", "the answer"]
  );
});

test("/sms send accepts a quoted target containing spaces", async () => {
  const { sms, calls } = makeController();
  await sms.run('send "my alias" hello there');
  assert.equal(calls.send[0].target, "my alias");
  assert.equal(calls.send[0].message, "hello there");
  assert.match(await sms.run("send onlytarget"), /Uso:/);
});
