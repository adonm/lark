// Lark wire protocol v2 (TCP-only, little-endian binary frames).
// Must stay byte-for-byte identical to firmware/main/proto.h.

export const PROTO_MAGIC = 0x4c; // 'L'
export const PROTO_VERSION = 2;
export const PROTO_HDR_LEN = 8;
export const PROTO_MAX_PAYLOAD = 327680;
export const DEFAULT_DEVICE_PORT = 8766;

export const MsgType = {
  Hello: 0x01,
  Telemetry: 0x03,
  Tap: 0x04,
  RecPCM: 0x05,
  RecEnd: 0x07,
  TTSAck: 0x08,
  Input: 0x09,
  Sensors: 0x0a,
  Ping: 0x0f,
  Pong: 0x10,

  Welcome: 0x81,
  Reject: 0x82,
  Frame: 0x83,
  RecCtrl: 0x86,
  TTSCtrl: 0x87,
  TTSPCM: 0x88,
  Chime: 0x8a,
  Power: 0x8b,
  Volume: 0x8c,
  Led: 0x8d,
} as const;

export type MsgTypeValue = (typeof MsgType)[keyof typeof MsgType];

export const HelloFlag = {
  Battery: 1 << 0,
  Audio: 1 << 1,
  Led: 1 << 2,
  Buttons: 1 << 3,
  Imu: 1 << 4,
  EnvSensor: 1 << 5,
  MuteSwitch: 1 << 6,
} as const;

export const TelemetryFlag = {
  Sleeping: 1 << 0,
  Charging: 1 << 1,
} as const;

export const InputKind = {
  ButtonClick: 0,
  ButtonLong: 1,
  MuteChanged: 2,
  ImuShake: 3,
  ImuFlip: 4,
} as const;

export const SensorFlag = {
  Muted: 1 << 0,
  EnvValid: 1 << 1,
  ImuValid: 1 << 2,
} as const;

export const SENSOR_TEMP_ABSENT = -32768;
export const SENSOR_HUMIDITY_ABSENT = 0xffff;

export const LedModeCode = {
  Off: 0,
  On: 1,
  BlinkSlow: 2,
  BlinkFast: 3,
  Pulse: 4,
} as const;

export const Shape = {
  Round: 0,
  Rect: 1,
} as const;

export const FrameCodec = {
  Raw: 0,
  LZ4: 1,
} as const;

export const RecOp = {
  Stop: 0,
  Start: 1,
  Cancel: 2,
} as const;

export const TTSOp = {
  Stop: 0,
  Start: 1,
  End: 2,
} as const;

export const RejectReason = {
  BadToken: 1,
  BadVersion: 2,
  BadHello: 3,
} as const;

export const ChimeKind = {
  Tap: 0,
  Think: 1,
  Cancel: 2,
  Intercom: 3,
  Ring: 4,
} as const;

export interface WireEnvelope {
  type: number;
  seq: number;
  payload: Buffer;
}

export interface HelloMsg {
  protoVersion: number;
  flags: number;
  width: number;
  height: number;
  shape: number;
  id: string;
  board: string;
  firmware: string;
  token: string;
}

export interface TelemetryMsg {
  wifiRssi: number;
  batteryPct: number;
  cpuPct: number;
  flags: number;
  freeHeap: number;
  uptimeS: number;
}

export interface TapMsg {
  x: number;
  y: number;
  revLo: number;
}

export interface RecPCMMsg {
  session: number;
  pcm: Buffer;
}

export interface RecEndMsg {
  session: number;
  cancelled: boolean;
}

export interface TTSAckMsg {
  aborted: boolean;
  audioId: number;
}

export interface InputMsg {
  kind: number;
  id: number;
  value: number;
}

export interface SensorsMsg {
  tempCX100: number;
  humidityX100: number;
  batteryMv: number;
  flags: number;
  reserved?: number;
}

export interface LedMsg {
  mode: number;
  r: number;
  g: number;
  b: number;
  periodMs: number;
}

export interface WelcomeMsg {
  protoVersion: number;
}

export interface RejectMsg {
  reason: number;
  msg: string;
}

export interface FrameMsg {
  x: number;
  y: number;
  w: number;
  h: number;
  revLo: number;
  codec: number;
  data: Buffer;
}

export interface RecCtrlMsg {
  op: number;
  session: number;
}

export interface TTSCtrlMsg {
  op: number;
  audioId: number;
}

// ---- Outer envelope --------------------------------------------------------

export function encodeEnvelope(type: number, seq: number, payload: Buffer): Buffer {
  if (payload.length > PROTO_MAX_PAYLOAD) {
    throw new Error(`payload ${payload.length} exceeds PROTO_MAX_PAYLOAD (${PROTO_MAX_PAYLOAD})`);
  }
  const out = Buffer.allocUnsafe(PROTO_HDR_LEN + payload.length);
  out[0] = PROTO_MAGIC;
  out[1] = type & 0xff;
  out.writeUInt16LE(seq & 0xffff, 2);
  out.writeUInt32LE(payload.length >>> 0, 4);
  payload.copy(out, PROTO_HDR_LEN);
  return out;
}

/**
 * Incremental TCP stream decoder for 8-byte 'L' envelopes.
 * Calls `onMessage` for each complete frame; throws on bad magic or oversized length.
 */
export class EnvelopeDecoder {
  #buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer, onMessage: (msg: WireEnvelope) => void): void {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    while (this.#buf.length >= PROTO_HDR_LEN) {
      if (this.#buf[0] !== PROTO_MAGIC) {
        throw new Error(`bad protocol magic 0x${this.#buf[0]!.toString(16)}`);
      }
      const type = this.#buf[1]!;
      const seq = this.#buf.readUInt16LE(2);
      const len = this.#buf.readUInt32LE(4);
      if (len > PROTO_MAX_PAYLOAD) {
        throw new Error(`payload length ${len} exceeds limit ${PROTO_MAX_PAYLOAD}`);
      }
      const total = PROTO_HDR_LEN + len;
      if (this.#buf.length < total) return;
      const payload = Buffer.from(this.#buf.subarray(PROTO_HDR_LEN, total));
      this.#buf = this.#buf.length === total ? Buffer.alloc(0) : Buffer.from(this.#buf.subarray(total));
      onMessage({ type, seq, payload });
    }
  }
}

// ---- UTF-8 str8 helpers (matching packed C layout: all u8 lengths, then all bodies) ----

function clipStr8(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  return b.length > 255 ? b.subarray(0, 255) : b;
}

function decodeStrs8(buf: Buffer, lensOffset: number, count: number): string[] {
  const bodiesStart = lensOffset + count;
  if (buf.length < bodiesStart) {
    throw new Error("truncated str8 header");
  }
  const lens: number[] = [];
  let need = bodiesStart;
  for (let i = 0; i < count; i++) {
    const l = buf[lensOffset + i]!;
    lens.push(l);
    need += l;
  }
  if (buf.length < need) {
    throw new Error("truncated str8 body");
  }
  const out: string[] = [];
  let off = bodiesStart;
  for (const l of lens) {
    out.push(buf.toString("utf8", off, off + l));
    off += l;
  }
  return out;
}

// ---- Terminal -> Edge messages --------------------------------------------

export function encodeHello(m: HelloMsg): Buffer {
  const id = clipStr8(m.id);
  const board = clipStr8(m.board);
  const fw = clipStr8(m.firmware);
  const tok = clipStr8(m.token);
  const out = Buffer.allocUnsafe(11 + id.length + board.length + fw.length + tok.length);
  out[0] = m.protoVersion & 0xff;
  out[1] = m.flags & 0xff;
  out.writeUInt16LE(m.width & 0xffff, 2);
  out.writeUInt16LE(m.height & 0xffff, 4);
  out[6] = m.shape & 0xff;
  out[7] = id.length;
  out[8] = board.length;
  out[9] = fw.length;
  out[10] = tok.length;
  let off = 11;
  id.copy(out, off);
  off += id.length;
  board.copy(out, off);
  off += board.length;
  fw.copy(out, off);
  off += fw.length;
  tok.copy(out, off);
  return out;
}

export function decodeHello(buf: Buffer): HelloMsg {
  if (buf.length < 11) throw new Error("HELLO too short");
  const [id, board, firmware, token] = decodeStrs8(buf, 7, 4);
  return {
    protoVersion: buf[0]!,
    flags: buf[1]!,
    width: buf.readUInt16LE(2),
    height: buf.readUInt16LE(4),
    shape: buf[6]!,
    id: id!,
    board: board!,
    firmware: firmware!,
    token: token!,
  };
}

export function encodeTelemetry(m: TelemetryMsg): Buffer {
  const out = Buffer.allocUnsafe(12);
  out.writeInt8(Math.max(-128, Math.min(127, m.wifiRssi)), 0);
  out.writeInt8(Math.max(-128, Math.min(127, m.batteryPct)), 1);
  out[2] = m.cpuPct & 0xff;
  out[3] = m.flags & 0xff;
  out.writeUInt32LE(m.freeHeap >>> 0, 4);
  out.writeUInt32LE(m.uptimeS >>> 0, 8);
  return out;
}

export function decodeTelemetry(buf: Buffer): TelemetryMsg {
  if (buf.length < 12) throw new Error("TELEMETRY too short");
  return {
    wifiRssi: buf.readInt8(0),
    batteryPct: buf.readInt8(1),
    cpuPct: buf[2]!,
    flags: buf[3]!,
    freeHeap: buf.readUInt32LE(4),
    uptimeS: buf.readUInt32LE(8),
  };
}

export function encodeTap(m: TapMsg): Buffer {
  const out = Buffer.allocUnsafe(6);
  out.writeUInt16LE(m.x & 0xffff, 0);
  out.writeUInt16LE(m.y & 0xffff, 2);
  out.writeUInt16LE(m.revLo & 0xffff, 4);
  return out;
}

export function decodeTap(buf: Buffer): TapMsg {
  if (buf.length < 6) throw new Error("TAP too short");
  return {
    x: buf.readUInt16LE(0),
    y: buf.readUInt16LE(2),
    revLo: buf.readUInt16LE(4),
  };
}

export function encodeRecPCM(m: RecPCMMsg): Buffer {
  const out = Buffer.allocUnsafe(2 + m.pcm.length);
  out.writeUInt16LE(m.session & 0xffff, 0);
  m.pcm.copy(out, 2);
  return out;
}

export function decodeRecPCM(buf: Buffer): RecPCMMsg {
  if (buf.length < 2) throw new Error("REC_PCM too short");
  return {
    session: buf.readUInt16LE(0),
    pcm: buf.subarray(2),
  };
}

export function encodeRecEnd(m: RecEndMsg): Buffer {
  const out = Buffer.allocUnsafe(3);
  out.writeUInt16LE(m.session & 0xffff, 0);
  out[2] = m.cancelled ? 1 : 0;
  return out;
}

export function decodeRecEnd(buf: Buffer): RecEndMsg {
  if (buf.length < 3) throw new Error("REC_END too short");
  return {
    session: buf.readUInt16LE(0),
    cancelled: buf[2]! !== 0,
  };
}

export function encodeTTSAck(m: TTSAckMsg): Buffer {
  const out = Buffer.allocUnsafe(5);
  out[0] = m.aborted ? 1 : 0;
  out.writeUInt32LE(m.audioId >>> 0, 1);
  return out;
}

export function decodeTTSAck(buf: Buffer): TTSAckMsg {
  if (buf.length < 5) throw new Error("TTS_ACK too short");
  return {
    aborted: buf[0]! !== 0,
    audioId: buf.readUInt32LE(1),
  };
}

export function encodeInput(m: InputMsg): Buffer {
  const out = Buffer.allocUnsafe(3);
  out[0] = m.kind & 0xff;
  out[1] = m.id & 0xff;
  out[2] = m.value & 0xff;
  return out;
}

export function decodeInput(buf: Buffer): InputMsg {
  if (buf.length < 3) throw new Error("INPUT too short");
  return {
    kind: buf[0]!,
    id: buf[1]!,
    value: buf[2]!,
  };
}

export function encodeSensors(m: SensorsMsg): Buffer {
  const out = Buffer.allocUnsafe(8);
  out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(m.tempCX100))), 0);
  out.writeUInt16LE(Math.max(0, Math.min(0xffff, Math.round(m.humidityX100))), 2);
  out.writeUInt16LE(Math.max(0, Math.min(0xffff, Math.round(m.batteryMv))), 4);
  out[6] = m.flags & 0xff;
  out[7] = (m.reserved ?? 0) & 0xff;
  return out;
}

export function decodeSensors(buf: Buffer): SensorsMsg {
  if (buf.length < 8) throw new Error("SENSORS too short");
  return {
    tempCX100: buf.readInt16LE(0),
    humidityX100: buf.readUInt16LE(2),
    batteryMv: buf.readUInt16LE(4),
    flags: buf[6]!,
    reserved: buf[7]!,
  };
}

export function encodePingPong(tsLow32: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32LE(tsLow32 >>> 0, 0);
  return out;
}

export function decodePingPong(buf: Buffer): number {
  if (buf.length < 4) throw new Error("PING/PONG too short");
  return buf.readUInt32LE(0);
}

// ---- Edge -> Terminal messages --------------------------------------------

export function encodeWelcome(protoVersion = PROTO_VERSION): Buffer {
  return Buffer.from([protoVersion & 0xff]);
}

export function decodeWelcome(buf: Buffer): WelcomeMsg {
  if (buf.length < 1) throw new Error("WELCOME too short");
  return { protoVersion: buf[0]! };
}

export function encodeReject(m: RejectMsg): Buffer {
  const msg = clipStr8(m.msg);
  const out = Buffer.allocUnsafe(2 + msg.length);
  out[0] = m.reason & 0xff;
  out[1] = msg.length;
  msg.copy(out, 2);
  return out;
}

export function decodeReject(buf: Buffer): RejectMsg {
  if (buf.length < 2) throw new Error("REJECT too short");
  const [msg] = decodeStrs8(buf, 1, 1);
  return { reason: buf[0]!, msg: msg! };
}

export function encodeFrame(m: FrameMsg): Buffer {
  const out = Buffer.allocUnsafe(11 + m.data.length);
  out.writeUInt16LE(m.x & 0xffff, 0);
  out.writeUInt16LE(m.y & 0xffff, 2);
  out.writeUInt16LE(m.w & 0xffff, 4);
  out.writeUInt16LE(m.h & 0xffff, 6);
  out.writeUInt16LE(m.revLo & 0xffff, 8);
  out[10] = m.codec & 0xff;
  m.data.copy(out, 11);
  return out;
}

export function decodeFrame(buf: Buffer): FrameMsg {
  if (buf.length < 11) throw new Error("FRAME too short");
  return {
    x: buf.readUInt16LE(0),
    y: buf.readUInt16LE(2),
    w: buf.readUInt16LE(4),
    h: buf.readUInt16LE(6),
    revLo: buf.readUInt16LE(8),
    codec: buf[10]!,
    data: buf.subarray(11),
  };
}

export function encodeRecCtrl(m: RecCtrlMsg): Buffer {
  const out = Buffer.allocUnsafe(3);
  out[0] = m.op & 0xff;
  out.writeUInt16LE(m.session & 0xffff, 1);
  return out;
}

export function decodeRecCtrl(buf: Buffer): RecCtrlMsg {
  if (buf.length < 3) throw new Error("REC_CTRL too short");
  return {
    op: buf[0]!,
    session: buf.readUInt16LE(1),
  };
}

export function encodeTTSCtrl(m: TTSCtrlMsg): Buffer {
  const out = Buffer.allocUnsafe(5);
  out[0] = m.op & 0xff;
  out.writeUInt32LE(m.audioId >>> 0, 1);
  return out;
}

export function decodeTTSCtrl(buf: Buffer): TTSCtrlMsg {
  if (buf.length < 5) throw new Error("TTS_CTRL too short");
  return {
    op: buf[0]!,
    audioId: buf.readUInt32LE(1),
  };
}

export function encodeChime(kind: number): Buffer {
  return Buffer.from([kind & 0xff]);
}

export function encodePower(level: number): Buffer {
  return Buffer.from([Math.max(0, Math.min(100, Math.round(level)))]);
}

export function encodeVolume(level: number): Buffer {
  return Buffer.from([Math.max(0, Math.min(100, Math.round(level)))]);
}

export function encodeLed(m: LedMsg): Buffer {
  const out = Buffer.allocUnsafe(6);
  out[0] = m.mode & 0xff;
  out[1] = Math.max(0, Math.min(255, Math.round(m.r)));
  out[2] = Math.max(0, Math.min(255, Math.round(m.g)));
  out[3] = Math.max(0, Math.min(255, Math.round(m.b)));
  out.writeUInt16LE(Math.max(0, Math.min(0xffff, Math.round(m.periodMs))), 4);
  return out;
}

export function decodeLed(buf: Buffer): LedMsg {
  if (buf.length < 6) throw new Error("LED too short");
  return {
    mode: buf[0]!,
    r: buf[1]!,
    g: buf[2]!,
    b: buf[3]!,
    periodMs: buf.readUInt16LE(4),
  };
}
