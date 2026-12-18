import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { SignalingClient } from "../src/signaling.mjs";

test("ping が来なければ WS を切って再接続する", async () => {
  let connections = 0;
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.on("listening", r));
  wss.on("connection", (ws) => {
    connections++;
    ws.send(JSON.stringify({ type: "auth-challenge", nonce: "x" }));
    ws.on("message", () => ws.send(JSON.stringify({ type: "auth-ok" })));
    // ping は送らない
  });
  const client = new SignalingClient({
    config: {
      serverUrl: `ws://127.0.0.1:${wss.address().port}/server`,
      agentName: "a", agentSecret: "s", productKey: "k",
    },
    resolver: null,
    log: { info() {}, error() {} },
    pingTimeoutMs: 300,
  });
  client.start();
  const deadline = Date.now() + 8000;
  while (connections < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  client.stop();
  wss.close();
  assert.ok(connections >= 2, `connections=${connections}`);
});
