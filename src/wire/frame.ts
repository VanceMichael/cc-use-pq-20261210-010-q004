import { checkInt, concatenate, crc32, FormatError, Reader, Writer } from "./bytes.js";
import { MAX_PLAIN_BYTES, MAX_STORED_BYTES, pack, unpack } from "./packing.js";

export const MARKER = Uint8Array.of(0x51, 0x5a, 0x4a, 0x1d);
export const HEADER_BYTES = 24;
export const LANE_HEADER_BYTES = 28;
export const FOOTER_BYTES = 4;
export const MAX_FRAME_BYTES = LANE_HEADER_BYTES + MAX_STORED_BYTES + FOOTER_BYTES;

export const codes = {
  shift: 1,
  job: 2,
  correction: 3,
  void: 4,
  seal: 5,
} as const;

export interface Header {
  revision: 1 | 2 | 3;
  kind: number;
  machine: number;
  lane: number;
  sequence: number;
  storedBytes: number;
  plainBytes: number;
  packed: boolean;
}
export interface Frame {
  header: Header;
  plain: Uint8Array;
}

export function startsWithMarker(bytes: Uint8Array, at = 0): boolean {
  return MARKER.every((value, i) => bytes[at + i] === value);
}

export function headerBytes(revision: number): number {
  return revision === 3 ? LANE_HEADER_BYTES : HEADER_BYTES;
}

function checkLane(value: number): number {
  return checkInt(value, 1, 0xffffffff, "线路编号");
}

export function readHeader(bytes: Uint8Array): Header {
  if (bytes.length < 5) {
    throw new FormatError("HEADER_SHORT", "凭证帧头不完整");
  }
  if (!startsWithMarker(bytes)) {
    throw new FormatError("MARKER", "凭证标记不一致");
  }
  const revision = bytes[4]!;
  const size = headerBytes(revision);
  if (bytes.length < size) {
    throw new FormatError("HEADER_SHORT", "凭证帧头不完整");
  }
  const fields = new Reader(bytes.subarray(4, size - 4));
  fields.u8();
  const kind = fields.u8();
  const flags = fields.u8();
  const reserved = fields.u8();
  const machine = fields.u32();
  const sequence = fields.u32();
  const lane = revision === 3 ? checkLane(fields.u32()) : 1;
  const storedBytes = fields.u16();
  const plainBytes = fields.u16();
  const checksum = new Reader(bytes.subarray(size - 4, size)).u32();
  if (checksum !== crc32(bytes.subarray(4, size - 4))) {
    throw new FormatError("HEADER_CHECKSUM", "凭证帧头校验失败");
  }
  const version = revision as 1 | 2 | 3;
  if (version < 1 || version > 3) {
    throw new FormatError("REVISION", "凭证帧版本不受支持");
  }
  if (kind === 0 || machine === 0 || sequence === 0 || reserved !== 0 || (flags & ~1) !== 0) {
    throw new FormatError("HEADER_FIELDS", "凭证帧头字段无效");
  }
  const packed = flags === 1;
  if (packed && version === 1) {
    throw new FormatError("HEADER_ENCODING", "旧记录只接受原始字节");
  }
  if (storedBytes > MAX_STORED_BYTES || plainBytes > MAX_PLAIN_BYTES || (!packed && storedBytes !== plainBytes)) {
    throw new FormatError("FRAME_LIMIT", "凭证帧长度不满足协议");
  }
  return { revision: version, kind, machine, lane, sequence, storedBytes, plainBytes, packed };
}

export function frameBytes(header: Pick<Header, "revision" | "storedBytes">): number {
  return headerBytes(header.revision) + header.storedBytes + FOOTER_BYTES;
}

export function decodeFrame(bytes: Uint8Array, header = readHeader(bytes)): Frame {
  if (bytes.length !== frameBytes(header)) {
    throw new FormatError("FRAME_LENGTH", "凭证帧长与登记长度不一致");
  }
  const size = headerBytes(header.revision);
  const transmitted = bytes.subarray(size, bytes.length - FOOTER_BYTES);
  const footer = new Reader(bytes.subarray(bytes.length - FOOTER_BYTES));
  if (footer.u32() !== crc32(transmitted)) {
    throw new FormatError("BODY_CHECKSUM", "凭证正文校验失败");
  }
  const plain = header.packed ? unpack(transmitted, header.plainBytes) : Uint8Array.from(transmitted);
  return { header, plain };
}

export function encodeFrame(input: Pick<Header, "revision" | "kind" | "machine" | "sequence"> &
                            Partial<Pick<Header, "lane">>, plain: Uint8Array): Uint8Array {
  if (plain.length > MAX_PLAIN_BYTES) {
    throw new FormatError("PLAIN_LIMIT", "凭证正文超出大小上限");
  }
  if (input.revision === 3) {
    checkLane(input.lane ?? 0);
  } else if (input.lane !== undefined && input.lane !== 1) {
    throw new FormatError("LANE_REVISION", "旧版凭证帧不能携带线路编号");
  }
  const alternative = input.revision === 2 || input.revision === 3 ? pack(plain) : plain;
  const packed = alternative.length < plain.length;
  const stored = packed ? alternative : plain;
  const fields = new Writer(20);
  fields.u8(input.revision);
  fields.u8(input.kind);
  fields.u8(Number(packed));
  fields.u8(0);
  fields.u32(input.machine);
  fields.u32(input.sequence);
  if (input.revision === 3) {
    fields.u32(input.lane ?? 0);
  }
  fields.u16(stored.length);
  fields.u16(plain.length);
  const fixed = fields.finish();
  const headerChecksum = new Writer(4);
  headerChecksum.u32(crc32(fixed));
  const bodyChecksum = new Writer(4);
  bodyChecksum.u32(crc32(stored));
  const header = concatenate([MARKER, fixed, headerChecksum.finish()]);
  readHeader(header);
  return concatenate([header, stored, bodyChecksum.finish()]);
}
