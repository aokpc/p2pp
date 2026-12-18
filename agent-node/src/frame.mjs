// §7 フレーミング: streamId u32be | type u8 | flags u8 | length u32be | payload

export const FrameType = {
  HELLO: 0x01,
  HTTP_HEAD: 0x02,
  DATA: 0x03,
  EOF: 0x04,
  RST: 0x05,
  WINDOW_UPDATE: 0x06,
  WS_OPEN: 0x07,
  WS_MSG: 0x08,
  WS_CLOSE: 0x09,
  PING: 0x0a,
  HELLO_PROOF: 0x0b,
};

export const HEADER_LEN = 10;
export const MAX_CHUNK = 64 * 1024;
export const INITIAL_WINDOW = 256 * 1024;
const MAX_PAYLOAD = 1024 * 1024; // 暴走防止。DATAは64KiB以下のはず

export function encodeFrame(streamId, type, payload = Buffer.alloc(0), flags = 0) {
  if (typeof payload === "string") payload = Buffer.from(payload);
  const buf = Buffer.alloc(HEADER_LEN + payload.length);
  buf.writeUInt32BE(streamId >>> 0, 0);
  buf.writeUInt8(type, 4);
  buf.writeUInt8(flags, 5);
  buf.writeUInt32BE(payload.length, 6);
  payload.copy(buf, HEADER_LEN);
  return buf;
}

export function encodeJsonFrame(streamId, type, obj) {
  return encodeFrame(streamId, type, Buffer.from(JSON.stringify(obj)));
}

// 1メッセージ=1フレーム前提（DataChannel / WS ともメッセージ境界がある）。
// ただし将来の連結に備え、複数フレーム入りでも分割して返す。
export function decodeFrames(buf) {
  if (typeof buf === "string") buf = Buffer.from(buf);
  const frames = [];
  let off = 0;
  while (off < buf.length) {
    if (buf.length - off < HEADER_LEN) throw new Error("frame too short");
    const streamId = buf.readUInt32BE(off);
    const type = buf.readUInt8(off + 4);
    const flags = buf.readUInt8(off + 5);
    const length = buf.readUInt32BE(off + 6);
    if (length > MAX_PAYLOAD) throw new Error(`frame payload too large: ${length}`);
    if (buf.length - off - HEADER_LEN < length) throw new Error("frame truncated");
    const payload = buf.subarray(off + HEADER_LEN, off + HEADER_LEN + length);
    frames.push({ streamId, type, flags, payload });
    off += HEADER_LEN + length;
  }
  return frames;
}

export function parseJsonPayload(frame) {
  return JSON.parse(frame.payload.toString("utf8"));
}
