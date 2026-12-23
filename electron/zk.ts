import net from "node:net";

/**
 * Reads the attendance log of a ZKTeco-type fingerprint machine over the
 * school's own network (TCP, usually port 4370). Read only: it never changes
 * the machine's users, clock or log, and never asks for a fingerprint.
 *
 * The protocol has no official description; this follows what the open source
 * readers of it agree on (pyzk and its relatives). One frame is
 *   50 50 82 7d | length (u32) | command, checksum, session, reply (u16 each) | data
 * and everything is little-endian.
 */

const CMD = {
  users: 9,
  log: 13,
  sizes: 50,
  time: 201,
  connect: 1000,
  exit: 1001,
  auth: 1102,
  prepare: 1500,
  data: 1501,
  free: 1502,
  readAll: 1503,
  readChunk: 1504,
  ok: 2000,
  unauthorized: 2005,
} as const;
const USERS = 5;

const MAGIC = Buffer.from([0x50, 0x50, 0x82, 0x7d]);
const CHUNK = 0xffc0;
/** A full log on the largest machines is some 40 MB; more than this is not one. */
const MAX_BYTES = 64 * 1024 * 1024;

export type MachineErrorCode = "unreachable" | "wrongKey" | "unsupported";
export class MachineError extends Error {
  constructor(readonly code: MachineErrorCode) {
    super(code);
  }
}

export type MachineReading = {
  /** The machine's own clock, "YYYY-MM-DD HH:MM:SS". */
  clock: string;
  /** How many records its log holds. */
  count: number;
  /** Empty when `count` is what the caller already had. */
  records: { /** The number the person is enrolled under. */ user: string; at: string }[];
};

/** One's complement of the sum of the 16-bit words, as the machine checks it. */
export function checksum(packet: Buffer): number {
  let sum = 0;
  for (let i = 0; i < packet.length; i += 2) sum += i + 1 < packet.length ? packet.readUInt16LE(i) : packet[i];
  return 0xffff - (sum % 0xffff);
}

export function frame(command: number, session: number, reply: number, data: Buffer = Buffer.alloc(0)): Buffer {
  const packet = Buffer.concat([Buffer.alloc(8), data]);
  packet.writeUInt16LE(command, 0);
  packet.writeUInt16LE(session, 4);
  packet.writeUInt16LE(reply, 6);
  packet.writeUInt16LE(checksum(packet), 2);
  const head = Buffer.alloc(8);
  MAGIC.copy(head);
  head.writeUInt32LE(packet.length, 4);
  return Buffer.concat([head, packet]);
}

/** The comm key, scrambled with the session the machine gave. */
export function commKey(key: number, session: number, ticks = 50): Buffer {
  let reversed = 0;
  for (let i = 0; i < 32; i++) reversed = ((reversed << 1) | ((key >>> i) & 1)) >>> 0;
  const k = Buffer.alloc(4);
  k.writeUInt32LE((reversed + session) >>> 0);
  // XOR with "ZKSO", swap the halves, XOR with the tick count, which itself takes the third place.
  return Buffer.from([k[2] ^ 0x53 ^ ticks, k[3] ^ 0x4f ^ ticks, ticks, k[1] ^ 0x4b ^ ticks]);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Seconds counted in 31-day months from the year 2000. */
export function decodeTime(t: number): string {
  const part = (size: number) => {
    const n = t % size;
    t = Math.floor(t / size);
    return n;
  };
  const [second, minute, hour, day, month] = [part(60), part(60), part(24), part(31) + 1, part(12) + 1];
  return `${2000 + t}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

const text = (bytes: Buffer) => {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString("latin1").trim();
};

/** The size of one record: of those a machine may use, the one that best fits how many it said it has. */
export function recordSize(total: number, count: number, sizes: readonly number[]): number {
  const [best] = sizes.filter((s) => total % s === 0).sort((a, b) => Math.abs(total / a - count) - Math.abs(total / b - count));
  // Someone may use the machine between its count and its log.
  if (!best || Math.abs(total / best - count) > 5) throw new MachineError("unsupported");
  return best;
}

type Frame = { command: number; session: number; data: Buffer };

class Connection {
  private buffer: Buffer = Buffer.alloc(0);
  private frames: Frame[] = [];
  private failure: MachineError | null = null;
  private wake: (() => void) | null = null;
  private session = 0;
  private reply = 0;

  private constructor(
    private readonly socket: net.Socket,
    private readonly timeout: number,
  ) {
    socket.on("data", (chunk) => this.receive(chunk));
    socket.on("error", () => this.fail(new MachineError("unreachable")));
    socket.on("close", () => this.fail(new MachineError("unreachable")));
  }

  static open(host: string, port: number, timeout: number): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const refuse = () => {
        clearTimeout(timer);
        socket.destroy();
        reject(new MachineError("unreachable"));
      };
      const timer = setTimeout(refuse, timeout);
      socket.once("error", refuse);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", refuse);
        resolve(new Connection(socket, timeout));
      });
    });
  }

  private fail(error: MachineError) {
    this.failure ??= error;
    this.wake?.();
  }

  private receive(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const length = this.buffer.readUInt32LE(4);
      if (!this.buffer.subarray(0, 4).equals(MAGIC) || length < 8 || length > MAX_BYTES) return this.fail(new MachineError("unsupported"));
      if (this.buffer.length < 8 + length) return;
      const packet = this.buffer.subarray(8, 8 + length);
      this.frames.push({ command: packet.readUInt16LE(0), session: packet.readUInt16LE(4), data: packet.subarray(8) });
      this.buffer = this.buffer.subarray(8 + length);
      this.wake?.();
    }
  }

  private async next(): Promise<Frame> {
    if (!this.frames.length && !this.failure) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => this.fail(new MachineError("unreachable")), this.timeout);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = null;
          resolve();
        };
      });
    }
    const got = this.frames.shift();
    if (!got) throw this.failure ?? new MachineError("unreachable");
    return got;
  }

  private async ask(command: number, data?: Buffer): Promise<Frame> {
    this.socket.write(frame(command, this.session, this.reply, data));
    this.reply = (this.reply + 1) % 0xffff;
    return this.next();
  }

  async signIn(key: number) {
    const hello = await this.ask(CMD.connect);
    this.session = hello.session;
    if (hello.command === CMD.ok) return;
    if (hello.command !== CMD.unauthorized) throw new MachineError("unsupported");
    const answer = await this.ask(CMD.auth, commKey(key, this.session));
    if (answer.command !== CMD.ok) throw new MachineError("wrongKey");
  }

  async value(command: number, atLeast: number): Promise<Buffer> {
    const answer = await this.ask(command);
    if (answer.command !== CMD.ok || answer.data.length < atLeast) throw new MachineError("unsupported");
    return answer.data;
  }

  /** A whole table, in as many pieces as the machine sends it. */
  async table(command: number, part = 0): Promise<Buffer> {
    const request = Buffer.alloc(11);
    request.writeInt8(1, 0);
    request.writeInt16LE(command, 1);
    request.writeInt32LE(part, 3);
    const answer = await this.ask(CMD.readAll, request);
    if (answer.command === CMD.data) return answer.data;
    if (answer.command !== CMD.ok || answer.data.length < 5) throw new MachineError("unsupported");
    const size = answer.data.readUInt32LE(1);
    if (size > MAX_BYTES) throw new MachineError("unsupported");
    const pieces: Buffer[] = [];
    for (let start = 0; start < size; start += CHUNK) pieces.push(await this.piece(start, Math.min(CHUNK, size - start)));
    await this.ask(CMD.free);
    return Buffer.concat(pieces);
  }

  private async piece(start: number, size: number): Promise<Buffer> {
    const request = Buffer.alloc(8);
    request.writeInt32LE(start, 0);
    request.writeInt32LE(size, 4);
    const first = await this.ask(CMD.readChunk, request);
    if (first.command === CMD.data) return first.data;
    if (first.command !== CMD.prepare || first.data.length < 4) throw new MachineError("unsupported");
    const expected = first.data.readUInt32LE(0);
    const parts: Buffer[] = [];
    let got = 0;
    while (got < expected) {
      const part = await this.next();
      if (part.command !== CMD.data || part.data.length === 0) throw new MachineError("unsupported");
      parts.push(part.data);
      got += part.data.length;
    }
    if ((await this.next()).command !== CMD.ok) throw new MachineError("unsupported");
    return Buffer.concat(parts);
  }

  close() {
    if (!this.failure) this.socket.write(frame(CMD.exit, this.session, this.reply));
    this.socket.end();
    // A machine that never answers the goodbye must not keep the socket.
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }
}

/** Small machines log an inner number; their user table says which number the school gave it. */
async function userNumbers(machine: Connection, count: number): Promise<Map<number, string>> {
  const raw = await machine.table(CMD.users, USERS);
  if (raw.length <= 4) return new Map();
  const total = raw.readUInt32LE(0);
  const size = recordSize(total, count, [28, 72]);
  const users = new Map<number, string>();
  for (let at = 4; at + size <= raw.length; at += size) {
    const row = raw.subarray(at, at + size);
    users.set(row.readUInt16LE(0), size === 28 ? String(row.readUInt32LE(24)) : text(row.subarray(48, 72)));
  }
  return users;
}

/** `known`: the count at the last reading. When it is still that, nobody has used the machine and the log is not read. */
export async function readMachine(target: { host: string; port: number; key: number }, known: number | null = null, timeout = 8000): Promise<MachineReading> {
  const machine = await Connection.open(target.host, target.port, timeout);
  try {
    await machine.signIn(target.key);
    const clock = decodeTime((await machine.value(CMD.time, 4)).readUInt32LE(0));
    const sizes = await machine.value(CMD.sizes, 36);
    const [userCount, count] = [sizes.readInt32LE(16), sizes.readInt32LE(32)];
    if (count <= 0 || count === known) return { clock, count: Math.max(count, 0), records: [] };

    const raw = await machine.table(CMD.log);
    if (raw.length <= 4) return { clock, count, records: [] };
    const size = recordSize(raw.readUInt32LE(0), count, [8, 16, 40]);
    const users = size === 8 ? await userNumbers(machine, userCount) : null;
    const records: MachineReading["records"] = [];
    for (let at = 4; at + size <= raw.length; at += size) {
      const row = raw.subarray(at, at + size);
      if (size === 40) records.push({ user: text(row.subarray(2, 26)), at: decodeTime(row.readUInt32LE(27)) });
      else if (size === 16) records.push({ user: String(row.readUInt32LE(0)), at: decodeTime(row.readUInt32LE(4)) });
      else records.push({ user: users!.get(row.readUInt16LE(0)) ?? String(row.readUInt16LE(0)), at: decodeTime(row.readUInt32LE(3)) });
    }
    return { clock, count, records };
  } finally {
    machine.close();
  }
}
