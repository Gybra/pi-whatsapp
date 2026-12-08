import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApprovalController, createProof, createSessionSigner, toSendInput } from "../src/approval.ts";
import { BridgeError, createBridgeClient } from "../src/bridge-client.ts";
import { decodeDraft } from "../src/protocol.ts";
import { fixture, fixtureWire, keyFromSeed, RFC_TEST_SEED, wireFor } from "./helpers.ts";

const TOKEN = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const INPUT = { kind: "text", recipient: "12025550123", message: "hi", media_id: "" } as const;

type Seen = { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string };

async function fakeBridge(handler: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const seen = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(seen);
      handler(req, res, seen);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return { client: createBridgeClient(TOKEN, { port }), requests, close: () => server.close() };
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

test("authenticates to the fixed loopback address and posts the exact input", async () => {
  const bridge = await fakeBridge((_req, res) => json(res, 201, { draft_id: "x" }));
  try {
    assert.deepEqual(await bridge.client.prepare(INPUT, AbortSignal.timeout(5000)), { draft_id: "x" });
    const [seen] = bridge.requests;
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/api/drafts");
    assert.equal(seen.headers.host, "127.0.0.1:8080", "the bridge only accepts its own Host header");
    assert.equal(seen.headers.authorization, `Bearer ${Buffer.from(TOKEN).toString("hex")}`);
    assert.equal(seen.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(seen.body), INPUT);
  } finally {
    bridge.close();
  }
});

// Model the two bridge schemas independently of the extension. Legacy rejects unknown keys.
function strictDraftBridge(pollCapable: boolean) {
  return fakeBridge((_req, res, seen) => {
    const input = JSON.parse(seen.body);
    const poll = input.kind === "poll";
    const expectedKeys = poll ? "kind,media_id,message,options,recipient" : "kind,media_id,message,recipient";
    if (seen.method !== "POST" || seen.url !== "/api/drafts" || Object.keys(input).sort().join() !== expectedKeys ||
        (poll ? !pollCapable || !Array.isArray(input.options) : !["text", "file", "voice"].includes(input.kind)) ||
        ![input.media_id, input.message, input.recipient].every((value) => typeof value === "string")) {
      return json(res, 400, { error: "invalid_request" });
    }
    const legacyPayload = JSON.parse(Buffer.from(fixture.payload_b64, "base64").toString("utf8"));
    const payload = {
      ...legacyPayload,
      kind: input.kind,
      recipient_jid: `${input.recipient}@s.whatsapp.net`,
      message: input.message,
      attachment: input.kind === "file" || input.kind === "voice" ? { ...legacyPayload.attachment, id: input.media_id, name: input.media_id } : null,
      ...(poll ? { options: input.options } : {}),
    };
    json(res, 201, wireFor(payload, fixture.public_key_b64));
  });
}

const fixtureSigner = () => createSessionSigner(keyFromSeed(RFC_TEST_SEED));

test("poll-capable extension prepares nonpoll sends against a strict legacy bridge", async () => {
  const bridge = await strictDraftBridge(false);
  const signer = fixtureSigner();
  try {
    for (const [tool, args, kind] of [
      ["send_message", { recipient: "1", message: "Hi" }, "text"],
      ["send_file", { recipient: "1", media_id: "a.pdf" }, "file"],
      ["send_audio_message", { recipient: "1", media_id: "a.ogg" }, "voice"],
    ] as const) {
      const input = toSendInput(`mcp__whatsapp__${tool}`, args);
      assert.ok(input);
      const draft = decodeDraft(await bridge.client.prepare(input, AbortSignal.timeout(5000)), signer, fixture.now);
      assert.equal(draft.payload.kind, kind);
      assert.equal(Object.hasOwn(draft.payload, "options"), false);
    }
  } finally {
    bridge.close();
  }
});

test("a poll-capable bridge preserves the exact legacy signed schema for legacy requests", async () => {
  const bridge = await strictDraftBridge(true);
  try {
    // The upstream fixture captures a request from the legacy v1 contract.
    const response = await bridge.client.prepare(fixture.input, AbortSignal.timeout(5000)) as ReturnType<typeof fixtureWire>;
    const payload = JSON.parse(Buffer.from(response.payload_b64, "base64").toString("utf8"));
    // Upstream's old decoder requires these exact fields, not even options: null.
    assert.deepEqual(Object.keys(payload).sort(), ["attachment", "draft_id", "expires_at", "kind", "message", "recipient_jid", "version"]);
    assert.deepEqual(payload, JSON.parse(Buffer.from(fixture.payload_b64, "base64").toString("utf8")));
    const signer = fixtureSigner();
    const draft = decodeDraft(response, signer, fixture.now);
    assert.equal(createProof(draft, signer, fixture.now).draft_id, fixture.draft_id);

    const pollInput = toSendInput("mcp__whatsapp__send_poll", { recipient: "1", question: "Which?", options: ["Yes", "No"] });
    assert.ok(pollInput);
    const poll = decodeDraft(await bridge.client.prepare(pollInput, AbortSignal.timeout(5000)), signer, fixture.now);
    assert.deepEqual(poll.payload.options, ["Yes", "No"]);
    assert.deepEqual(JSON.parse(bridge.requests[1].body).options, ["Yes", "No"]);
  } finally {
    bridge.close();
  }
});

test("a strict legacy bridge refuses a poll with no review, proof or text fallback", async () => {
  const bridge = await strictDraftBridge(false);
  let reviews = 0;
  const controller = createApprovalController(bridge.client, fixtureSigner(), async () => { reviews++; return true; }, () => fixture.now);
  const event = { toolName: "mcp__whatsapp__send_poll", input: { recipient: "1", question: "Which?", options: ["Yes", "No"], approval: {} } };
  try {
    const result = await controller.handle(event as never, { mode: "tui", hasUI: true } as never);
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /poll-capable bridge.*nothing was sent.*do not send it as a text message/i);
    assert.equal(reviews, 0);
    assert.equal(Object.hasOwn(event.input, "approval"), false);
    assert.deepEqual(bridge.requests.map(({ body }) => JSON.parse(body)), [{ kind: "poll", recipient: "1", message: "Which?", media_id: "", options: ["Yes", "No"] }]);
  } finally {
    bridge.close();
  }
});

test("surfaces the bridge error code and nothing else", async () => {
  const bridge = await fakeBridge((_req, res) => json(res, 409, { error: "not_paired", message: "detail" }));
  try {
    await assert.rejects(bridge.client.prepare(INPUT, AbortSignal.timeout(5000)), (error: unknown) => error instanceof BridgeError && error.code === "not_paired");
  } finally {
    bridge.close();
  }
});

test("does not follow redirects or accept oversized responses", async () => {
  const redirect = await fakeBridge((_req, res) => {
    res.writeHead(307, { Location: "http://attacker.example/api/drafts" });
    res.end();
  });
  try {
    await assert.rejects(redirect.client.prepare(INPUT, AbortSignal.timeout(5000)), BridgeError);
    assert.equal(redirect.requests.length, 1);
  } finally {
    redirect.close();
  }

  const huge = await fakeBridge((_req, res) => json(res, 200, { padding: "x".repeat(5 * 1024 * 1024) }));
  try {
    // prepare returns the raw body, so only the size limit can reject it
    await assert.rejects(huge.client.prepare(INPUT, AbortSignal.timeout(5000)), (error: unknown) => error instanceof BridgeError && error.code === "bad_response");
  } finally {
    huge.close();
  }
});

test("never retries a write after a dropped connection", async () => {
  const bridge = await fakeBridge((req) => req.socket.destroy());
  try {
    await assert.rejects(bridge.client.prepare(INPUT, AbortSignal.timeout(5000)), (error: unknown) => error instanceof BridgeError && error.code === "unreachable");
    assert.equal(bridge.requests.length, 1);
  } finally {
    bridge.close();
  }
});

test("can be aborted", async () => {
  const bridge = await fakeBridge(() => {}); // never answers
  try {
    const controller = new AbortController();
    const pending = bridge.client.prepare(INPUT, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error: unknown) => error instanceof BridgeError && error.code === "aborted");
  } finally {
    bridge.close();
  }
});

test("validates status responses", async () => {
  const good = { state: "online", connected: true, approver_id: "a".repeat(64)};
  const bridge = await fakeBridge((_req, res) => json(res, 200, good));
  try {
    assert.deepEqual(await bridge.client.status(AbortSignal.timeout(5000)), good);
  } finally {
    bridge.close();
  }
  for (const bad of [{ ...good, state: "hacked" }, { ...good, connected: "yes" }, { ...good, approver_expires_at: 1 }, []]) {
    const other = await fakeBridge((_req, res) => json(res, 200, bad));
    try {
      await assert.rejects(other.client.status(AbortSignal.timeout(5000)), BridgeError);
    } finally {
      other.close();
    }
  }
});

test("fetches previews as bytes and addresses drafts by validated id", async () => {
  const bridge = await fakeBridge((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from([0, 1, 2, 255]));
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  const id = "0123456789abcdef0123456789abcdef";
  try {
    assert.deepEqual(Buffer.from(await bridge.client.preview(id, AbortSignal.timeout(5000))), Buffer.from([0, 1, 2, 255]));
    await bridge.client.cancel(id);
    await bridge.client.revoke();
    assert.deepEqual(
      bridge.requests.map((r) => `${r.method} ${r.url}`),
      [`GET /api/drafts/${id}/preview`, `DELETE /api/drafts/${id}`, "DELETE /api/approver"],
    );
    await assert.rejects(bridge.client.preview("../approver", AbortSignal.timeout(5000)), BridgeError);
    assert.equal(bridge.requests.length, 3);
  } finally {
    bridge.close();
  }
});

test("rejects a token of the wrong size", () => {
  assert.throws(() => createBridgeClient(new Uint8Array(16)));
});
