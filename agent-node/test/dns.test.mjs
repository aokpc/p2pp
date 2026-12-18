import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeDnsQuery,
  parseDnsResponse,
  formatIpv6,
  Resolver,
  QTYPE,
} from "../src/dns.mjs";

// 手組みDNS応答: example.com A 93.184.216.34 / AAAA 2606:2800:21f:cb07:6820:80da:af6b:8b2c
// 回答名は圧縮ポインタ(0xc00c)を使う
function buildResponse({ qtype = QTYPE.A, answers = [], rcode = 0, ad = false }) {
  const query = encodeDnsQuery("example.com", qtype, 0x1234);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x1234, 0);
  head.writeUInt16BE(0x8180 | rcode | (ad ? 0x0020 : 0), 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(answers.length, 6);
  const question = query.subarray(12);
  const parts = [head, question];
  for (const ans of answers) {
    const fixed = Buffer.alloc(12);
    fixed.writeUInt16BE(0xc00c, 0); // name pointer
    fixed.writeUInt16BE(ans.type, 2);
    fixed.writeUInt16BE(1, 4);
    fixed.writeUInt32BE(ans.ttl ?? 300, 6);
    fixed.writeUInt16BE(ans.rdata.length, 10);
    parts.push(fixed, ans.rdata);
  }
  return Buffer.concat(parts);
}

test("DNS wire: クエリ生成", () => {
  const q = encodeDnsQuery("example.com", QTYPE.A, 0x1234);
  assert.equal(q.readUInt16BE(0), 0x1234);
  assert.equal(q.readUInt16BE(2), 0x0100); // RD
  assert.equal(q.readUInt16BE(4), 1);
  assert.equal(q[12], 7);
  assert.equal(q.subarray(13, 20).toString(), "example");
  assert.equal(q.readUInt16BE(q.length - 4), QTYPE.A);
});

test("DNS wire: A応答解析（圧縮ポインタ）", () => {
  const buf = buildResponse({
    answers: [{ type: QTYPE.A, ttl: 300, rdata: Buffer.from([93, 184, 216, 34]) }],
  });
  const resp = parseDnsResponse(buf);
  assert.equal(resp.rcode, 0);
  assert.equal(resp.answers.length, 1);
  assert.equal(resp.answers[0].name, "example.com");
  assert.equal(resp.answers[0].address, "93.184.216.34");
  assert.equal(resp.answers[0].family, 4);
  assert.equal(resp.answers[0].ttl, 300);
});

test("DNS wire: AAAA応答解析", () => {
  const rdata = Buffer.from([
    0x26, 0x06, 0x28, 0x00, 0x02, 0x1f, 0xcb, 0x07,
    0x68, 0x20, 0x80, 0xda, 0xaf, 0x6b, 0x8b, 0x2c,
  ]);
  const resp = parseDnsResponse(
    buildResponse({ qtype: QTYPE.AAAA, answers: [{ type: QTYPE.AAAA, rdata }] }),
  );
  assert.equal(resp.answers[0].address, "2606:2800:21f:cb07:6820:80da:af6b:8b2c");
  assert.equal(resp.answers[0].family, 6);
});

test("DNS wire: CNAME応答解析", () => {
  // cname先 "cdn.example.net" を非圧縮で埋める
  const cnameRdata = Buffer.concat([
    Buffer.from([3]), Buffer.from("cdn"),
    Buffer.from([7]), Buffer.from("example"),
    Buffer.from([3]), Buffer.from("net"),
    Buffer.from([0]),
  ]);
  const resp = parseDnsResponse(
    buildResponse({ answers: [{ type: QTYPE.CNAME, rdata: cnameRdata }] }),
  );
  assert.equal(resp.answers[0].cname, "cdn.example.net");
});

test("formatIpv6 圧縮", () => {
  assert.equal(formatIpv6(new Uint8Array(16)), "::");
  const loop = new Uint8Array(16); loop[15] = 1;
  assert.equal(formatIpv6(loop), "::1");
  const b = new Uint8Array([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(formatIpv6(b), "2001:db8::1");
});

test("Resolver: hosts上書きとlocalhost", async () => {
  const r = new Resolver({ mode: "doh", hosts: { "nas.local": "192.168.1.10" } });
  assert.deepEqual(await r.resolve("nas.local"), [{ address: "192.168.1.10", family: 4 }]);
  const lo = await r.resolve("localhost");
  assert.deepEqual(lo.map((a) => a.address), ["127.0.0.1", "::1"]);
  const sub = await r.resolve("app.localhost");
  assert.equal(sub[0].address, "127.0.0.1");
});

test("Resolver: DoH経由（fetchモック）+キャッシュ", async () => {
  let calls = 0;
  const fetchImpl = async (url, opts) => {
    calls++;
    const qtype = opts.body.readUInt16BE(opts.body.length - 4);
    const answers =
      qtype === QTYPE.A
        ? [{ type: QTYPE.A, rdata: Buffer.from([93, 184, 216, 34]) }]
        : [];
    return {
      ok: true,
      arrayBuffer: async () => buildResponse({ qtype, answers }),
    };
  };
  const r = new Resolver({ mode: "doh" }, { fetchImpl });
  const addrs = await r.resolve("example.com");
  assert.deepEqual(addrs, [{ address: "93.184.216.34", family: 4 }]);
  const callsAfterFirst = calls;
  await r.resolve("example.com");
  assert.equal(calls, callsAfterFirst, "2回目はキャッシュ");
});

test("Resolver: DoH障害時はfail-closed（fallback none）", async () => {
  const fetchImpl = async () => { throw new Error("network down"); };
  const r = new Resolver({ mode: "doh", fallback: "none" }, { fetchImpl });
  await assert.rejects(() => r.resolve("example.com"), /network down/);
});

test("Resolver: NXDOMAIN", async () => {
  const fetchImpl = async (url, opts) => {
    const qtype = opts.body.readUInt16BE(opts.body.length - 4);
    return { ok: true, arrayBuffer: async () => buildResponse({ qtype, rcode: 3 }) };
  };
  const r = new Resolver({ mode: "doh" }, { fetchImpl });
  await assert.rejects(() => r.resolve("nope.example.com"), /NXDOMAIN/);
});

test("Resolver: .localはallowLanなしで拒否", async () => {
  const r = new Resolver({ mode: "doh", allowLan: false });
  await assert.rejects(() => r.resolve("printer.local"), /\.local/);
});
