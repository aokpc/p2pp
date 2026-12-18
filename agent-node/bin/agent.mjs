#!/usr/bin/env node
// P2P web proxy agent (Node.js)
import { loadOrCreateConfig } from "../src/config.mjs";
import { Resolver } from "../src/dns.mjs";
import { SignalingClient } from "../src/signaling.mjs";

const args = process.argv.slice(2);
let configPath = "agent.config.json";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--config" && args[i + 1]) configPath = args[++i];
  else if (args[i] === "--help" || args[i] === "-h") {
    console.log("Usage: p2p-proxy-agent [--config <path>]");
    process.exit(0);
  }
}

const config = await loadOrCreateConfig(configPath);
const resolver = new Resolver({ ...config.dns, allowLan: config.policy.allowLan });
const client = new SignalingClient({ config, resolver });
client.start();

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    client.stop();
    process.exit(0);
  });
}
