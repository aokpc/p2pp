// 設定ファイル: 初回対話作成（0600）、読み込み、既定値補完 (§9.1)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { generateSecret } from "./auth.mjs";
import { DEFAULT_POLICY } from "./policy.mjs";

export const DEFAULT_SERVER_URL = "wss://p2p-proxy.aokpcgithub.workers.dev/server";

export function withDefaults(raw = {}) {
  const policy = { ...DEFAULT_POLICY, ...(raw.policy ?? {}) };
  const dns = {
    mode: "doh",
    endpoints: [],
    hosts: {},
    cacheTtlMaxSec: 300,
    fallback: "none",
    fallbackSystemForLocal: true,
    ...(raw.dns ?? {}),
  };
  return {
    serverUrl: raw.serverUrl ?? DEFAULT_SERVER_URL,
    agentName: raw.agentName ?? "",
    agentSecret: raw.agentSecret ?? "",
    productKey: raw.productKey ?? "",
    policy,
    dns,
    maxConcurrentStreams: raw.maxConcurrentStreams ?? 64,
    persistCookies: raw.persistCookies ?? false,
    cookieFile: raw.cookieFile ?? null,
  };
}

export function loadConfig(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const config = withDefaults(raw);
  for (const field of ["agentName", "agentSecret", "productKey"]) {
    if (!config[field]) throw new Error(`config: ${field} is required (${path})`);
  }
  return config;
}

export async function loadOrCreateConfig(path, { input = process.stdin, output = process.stdout } = {}) {
  if (existsSync(path)) return loadConfig(path);
  if (!input.isTTY) {
    throw new Error(
      `config file not found: ${path}\n初回作成には対話端末が必要です。手で作成するかTTYで起動してください。`,
    );
  }
  const rl = createInterface({ input, output });
  const ask = async (q, def = "") => {
    const a = (await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim();
    return a || def;
  };
  const askBool = async (q, def = false) => {
    const a = (await ask(`${q} (y/n)`, def ? "y" : "n")).toLowerCase();
    return a === "y" || a === "yes";
  };
  try {
    output.write(`設定ファイルを作成します: ${path}\n`);
    output.write("注意: agent secret / product key は平文で保存されます（0600）。\n");
    const agentName = await ask("agent名");
    if (!agentName) throw new Error("agent名は必須です");
    let agentSecret = await ask("agent secret（空なら生成）");
    if (!agentSecret) {
      agentSecret = generateSecret();
      output.write(`生成したagent secret（ブラウザ側入力に必要）: ${agentSecret}\n`);
    }
    const productKey = await ask("product key");
    if (!productKey) throw new Error("product keyは必須です");
    const serverUrl = await ask("serverUrl", DEFAULT_SERVER_URL);
    const policy = {
      allowDirectIp: await askBool("直接IP URLを許可"),
      allowLocalhost: await askBool("localhostを許可"),
      allowLan: await askBool("LAN（プライベート帯域）を許可"),
      allowHttp: await askBool("httpを許可"),
      allowPorts: [80, 443],
    };
    const dnsMode = await ask("dns mode (system/doh/dot/plain)", "doh");
    const config = withDefaults({
      serverUrl,
      agentName,
      agentSecret,
      productKey,
      policy,
      dns: { mode: dnsMode },
    });
    writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    output.write(`保存しました: ${path}\n`);
    return config;
  } finally {
    rl.close();
  }
}
