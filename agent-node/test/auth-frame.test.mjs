import { test } from "node:test";
import assert from "node:assert/strict";
import { roomId, productProof, dcProof, verifyDcProof, fingerprintFromSdp } from "../src/auth.mjs";
import { encodeFrame, encodeJsonFrame, decodeFrames, FrameType } from "../src/frame.mjs";

test("roomId / proof 既知ベクタ", () => {
  assert.equal(roomId("myagent", "s3cret"), "UfKKjeTMJ2pGsxnNNHSSfItakw4wDtPBdZHpxkwosik");
  assert.equal(
    productProof("prodkey", "server", roomId("myagent", "s3cret"), "nonce123"),
    "Nd7hPAJBw9mEifHdDDRxrXIGoWofAq4w3Q_6W7vE4nU",
  );
  assert.equal(
    dcProof("s3cret", "server", "peernonce", "aa:bb", "cc:dd"),
    "bL4XeEg5xah7sxW-jmXzyw1Tw_FPSCjiog22YiijHcM",
  );
});

test("dc proof 検証: 正しいproofのみ通る", () => {
  const proof = dcProof("s3cret", "connect", "ournonce", "peerfp", "ourfp");
  assert.equal(verifyDcProof("s3cret", "connect", "ournonce", "peerfp", "ourfp", proof), true);
  assert.equal(verifyDcProof("s3cret", "connect", "other", "peerfp", "ourfp", proof), false);
  assert.equal(verifyDcProof("wrong", "connect", "ournonce", "peerfp", "ourfp", proof), false);
  assert.equal(verifyDcProof("s3cret", "connect", "ournonce", "peerfp", "ourfp", ""), false);
});

test("fingerprint抽出（小文字化）", () => {
  const sdp = "v=0\r\na=fingerprint:sha-256 AB:CD:EF:01\r\n";
  assert.equal(fingerprintFromSdp(sdp), "ab:cd:ef:01");
  assert.equal(fingerprintFromSdp("v=0\r\n"), null);
  assert.equal(fingerprintFromSdp(null), null);
});

test("フレーミング往復", () => {
  const buf = Buffer.concat([
    encodeJsonFrame(0, FrameType.HELLO, { nonce: "x" }),
    encodeFrame(7, FrameType.DATA, Buffer.from("hello")),
    encodeFrame(7, FrameType.EOF),
  ]);
  const frames = decodeFrames(buf);
  assert.equal(frames.length, 3);
  assert.equal(frames[0].streamId, 0);
  assert.equal(frames[0].type, FrameType.HELLO);
  assert.deepEqual(JSON.parse(frames[0].payload.toString()), { nonce: "x" });
  assert.equal(frames[1].streamId, 7);
  assert.equal(frames[1].payload.toString(), "hello");
  assert.equal(frames[2].type, FrameType.EOF);
  assert.equal(frames[2].payload.length, 0);
});

test("フレーミング: ヘッダ形式", () => {
  const buf = encodeFrame(0x01020304, FrameType.DATA, Buffer.from([1, 2, 3]), 0x02);
  assert.equal(buf.readUInt32BE(0), 0x01020304);
  assert.equal(buf[4], FrameType.DATA);
  assert.equal(buf[5], 0x02);
  assert.equal(buf.readUInt32BE(6), 3);
});

test("フレーミング: 不正入力で例外", () => {
  assert.throws(() => decodeFrames(Buffer.from([1, 2, 3])));
  const truncated = encodeFrame(1, FrameType.DATA, Buffer.alloc(10)).subarray(0, 12);
  assert.throws(() => decodeFrames(truncated));
});
