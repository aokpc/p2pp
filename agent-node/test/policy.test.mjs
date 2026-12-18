import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyIp, checkUrl, checkResolved, DEFAULT_POLICY } from "../src/policy.mjs";

test("IP帯域分類", () => {
  const table = [
    ["127.0.0.1", "loopback"],
    ["127.5.0.9", "loopback"],
    ["::1", "loopback"],
    ["10.0.0.5", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["172.32.0.1", "public"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "private"],
    ["169.254.169.254", "linklocal"],
    ["169.254.1.1", "linklocal"],
    ["fe80::1", "linklocal"],
    ["fc00::1", "private"],
    ["fd12:3456::1", "private"],
    ["224.0.0.1", "multicast"],
    ["ff02::1", "multicast"],
    ["0.0.0.0", "reserved"],
    ["192.0.2.1", "reserved"],
    ["198.51.100.1", "reserved"],
    ["203.0.113.1", "reserved"],
    ["255.255.255.255", "reserved"],
    ["2001:db8::1", "reserved"],
    ["::", "reserved"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:8.8.8.8", "public"],
    ["8.8.8.8", "public"],
    ["1.1.1.1", "public"],
    ["2606:4700:4700::1111", "public"],
    ["not-an-ip", "reserved"],
  ];
  for (const [ip, expected] of table) {
    assert.equal(classifyIp(ip), expected, ip);
  }
});

const policy = { ...DEFAULT_POLICY };

test("checkUrl: スキームと直接IP", () => {
  assert.doesNotThrow(() => checkUrl(new URL("https://example.com/"), policy));
  assert.throws(() => checkUrl(new URL("http://example.com/"), policy), /http not allowed/);
  assert.doesNotThrow(() =>
    checkUrl(new URL("http://example.com/"), { ...policy, allowHttp: true }),
  );
  assert.throws(() => checkUrl(new URL("https://8.8.8.8/"), policy), /direct IP/);
  assert.doesNotThrow(() =>
    checkUrl(new URL("https://8.8.8.8/"), { ...policy, allowDirectIp: true }),
  );
  assert.throws(() => checkUrl(new URL("ftp://example.com/"), policy), /scheme/);
  assert.throws(() => checkUrl(new URL("ws://example.com/"), policy), /http not allowed/);
  assert.doesNotThrow(() => checkUrl(new URL("wss://example.com/"), policy));
});

test("checkResolved: 帯域ポリシー", () => {
  const url = new URL("https://example.com/");
  assert.doesNotThrow(() => checkResolved(url, [{ address: "93.184.216.34" }], policy));
  assert.throws(() => checkResolved(url, [{ address: "127.0.0.1" }], policy), /localhost/);
  assert.throws(() => checkResolved(url, [{ address: "192.168.1.1" }], policy), /private/);
  // 公開+プライベート混在（リバインディング）は拒否
  assert.throws(
    () => checkResolved(url, [{ address: "93.184.216.34" }, { address: "10.0.0.1" }], policy),
    /private/,
  );
  // メタデータIPはallowLanでも常時拒否
  assert.throws(
    () =>
      checkResolved(url, [{ address: "169.254.169.254" }], {
        ...policy,
        allowLan: true,
        allowLocalhost: true,
      }),
    /linklocal/,
  );
  assert.doesNotThrow(() =>
    checkResolved(url, [{ address: "127.0.0.1" }], { ...policy, allowLocalhost: true }),
  );
  assert.doesNotThrow(() =>
    checkResolved(url, [{ address: "192.168.1.1" }], { ...policy, allowLan: true }),
  );
  assert.throws(() => checkResolved(url, [], policy), /no addresses/);
});

test("checkResolved: ポート", () => {
  assert.throws(
    () => checkResolved(new URL("https://example.com:8443/"), [{ address: "93.184.216.34" }], policy),
    /port not allowed/,
  );
  assert.doesNotThrow(() =>
    checkResolved(new URL("https://example.com:8443/"), [{ address: "93.184.216.34" }], {
      ...policy,
      allowPorts: [80, 443, 8443],
    }),
  );
  // localhost許可時は任意ポート
  assert.doesNotThrow(() =>
    checkResolved(new URL("http://localhost:3000/"), [{ address: "127.0.0.1" }], {
      ...policy,
      allowLocalhost: true,
      allowHttp: true,
    }),
  );
  // LAN許可時も任意ポート
  assert.doesNotThrow(() =>
    checkResolved(new URL("http://nas.local:5000/"), [{ address: "192.168.1.10" }], {
      ...policy,
      allowLan: true,
      allowHttp: true,
    }),
  );
});
