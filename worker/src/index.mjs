// p2p-proxy Worker: WS のみ担当（/connect/<roomId> /server/<roomId> /demo）
// コントロールページは pages.dev の静的サイト（別担当）。静的配信・/config.js は無い。
import { envFlag, ipPrefix, jstDateString, sha256Hex } from "./util.mjs";

export { Room } from "./room.mjs";
export { DemoIp, DemoGlobal } from "./demo.mjs";

const ROOM_ID_RE = /^[A-Za-z0-9_-]{43}$/;

function clientIp(request, env) {
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) return ip;
  if (envFlag(env, "ALLOW_IP_FALLBACK")) return "127.0.0.1"; // ローカル開発・テスト専用
  return null;
}

// ブラウザからの接続はコントロールオリジンのみ許可。
// Origin ヘッダが無い接続（agent の server、テスト）は許可。
function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const allowed = env.CONTROL_ORIGIN || "https://p2p-proxy.pages.dev";
  return origin === allowed;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health" && request.method === "GET") {
      return Response.json({ ok: true, service: "p2p-proxy" });
    }

    const roomMatch = path.match(/^\/(connect|server)\/([^/]+)$/);
    if (roomMatch) {
      const [, role, roomId] = roomMatch;
      if (!ROOM_ID_RE.test(roomId)) return new Response("not found", { status: 404 });
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("websocket required", { status: 426 });
      }
      if (role === "connect" && !originAllowed(request, env)) {
        return new Response("forbidden origin", { status: 403 });
      }
      const ip = clientIp(request, env);
      const ipHash = ip ? (await sha256Hex(ipPrefix(ip) || ip)).slice(0, 16) : "-";
      const id = env.ROOM.idFromName(roomId);
      const stub = env.ROOM.get(id);
      const inner = new URL(request.url);
      inner.searchParams.set("role", role);
      inner.searchParams.set("roomId", roomId);
      inner.searchParams.set("ipHash", ipHash);
      return stub.fetch(new Request(inner.toString(), request));
    }

    if (path === "/demo") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("websocket required", { status: 426 });
      }
      if (!originAllowed(request, env)) {
        return new Response("forbidden origin", { status: 403 });
      }
      const ip = clientIp(request, env);
      if (!ip) return new Response("client ip unknown", { status: 400 });
      const prefix = ipPrefix(ip);
      if (!prefix) return new Response("client ip unknown", { status: 400 });
      const name = await sha256Hex(prefix + "\0" + jstDateString());
      const id = env.DEMO_IP.idFromName(name);
      const stub = env.DEMO_IP.get(id);
      return stub.fetch(request);
    }

    return new Response("not found", { status: 404 });
  },
};
