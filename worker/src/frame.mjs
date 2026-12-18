// DESIGN §7 フレーミング: streamId u32be | type u8 | flags u8 | length u32be | payload
export const FT = {
  HELLO: 0x01,
  HTTP_HEAD: 0x02,
  DATA: 0x03,
  EOF: 0x04,
  RST: 0x05,
  WINDOW_UPDATE: 0x06,
  WS_OPEN: 0x07,
  WS_MSG: 0x08,
  WS_CLOSE: 0x09,
  PING: 0x0a, // PONG も同 type、flags bit1 (0x02) で区別
};

export const HEADER_LEN = 10;
export const MAX_FRAME_PAYLOAD = 1024 * 1024;

export function encodeFrame(streamId, type, payload, flags = 0) {
  const body =
    payload === undefined || payload === null
      ? new Uint8Array(0)
      : typeof payload === "string"
        ? new TextEncoder().encode(payload)
        : payload;
  const out = new Uint8Array(HEADER_LEN + body.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, streamId >>> 0);
  out[4] = type;
  out[5] = flags;
  dv.setUint32(6, body.length);
  out.set(body, HEADER_LEN);
  return out;
}

export function encodeJsonFrame(streamId, type, obj) {
  return encodeFrame(streamId, type, JSON.stringify(obj));
}

// ストリームパーサ: WS メッセージ境界に依存せずフレームを取り出す
export class FrameParser {
  constructor() {
    this.buf = new Uint8Array(0);
  }
  // 戻り値: フレーム配列。不正なら throw
  push(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    const frames = [];
    while (this.buf.length >= HEADER_LEN) {
      const dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
      const streamId = dv.getUint32(0);
      const type = this.buf[4];
      const flags = this.buf[5];
      const length = dv.getUint32(6);
      if (length > MAX_FRAME_PAYLOAD) throw new Error("frame too large");
      if (this.buf.length < HEADER_LEN + length) break;
      const payload = this.buf.slice(HEADER_LEN, HEADER_LEN + length);
      frames.push({ streamId, type, flags, payload });
      this.buf = this.buf.slice(HEADER_LEN + length);
    }
    return frames;
  }
}

export function parseJsonPayload(payload) {
  return JSON.parse(new TextDecoder().decode(payload));
}
