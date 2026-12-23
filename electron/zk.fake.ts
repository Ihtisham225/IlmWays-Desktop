import net from "node:net";
import { checksum, commKey, frame } from "./zk";

/** A stand-in for a ZKTeco-type machine, for the tests: answers the way pyzk expects one to. */
export type FakeRecord = { user: string; uid?: number; at: string };

export function encodeTime(at: string): number {
  const [y, mo, d, h, mi, s] = at.split(/[- :]/).map(Number);
  return ((((y - 2000) * 12 + mo - 1) * 31 + d - 1) * 24 + h) * 3600 + mi * 60 + s;
}

export async function fakeMachine(options: { records: FakeRecord[]; clock: string; host?: string; size?: 8 | 16 | 40; key?: number; split?: number; port?: number }) {
  const state = { ...options, size: options.size ?? 40, logReads: 0, badChecksums: 0 };
  const table = (command: number): Buffer => {
    const rows =
      command === 13
        ? state.records.map((r) => {
            const row = Buffer.alloc(state.size);
            if (state.size === 40) {
              row.writeUInt16LE(r.uid ?? 1, 0);
              row.write(r.user, 2, "latin1");
              row.writeUInt32LE(encodeTime(r.at), 27);
            } else if (state.size === 16) {
              row.writeUInt32LE(Number(r.user), 0);
              row.writeUInt32LE(encodeTime(r.at), 4);
            } else {
              row.writeUInt16LE(r.uid!, 0);
              row.writeUInt32LE(encodeTime(r.at), 3);
            }
            return row;
          })
        : [...new Map(state.records.map((r) => [r.uid, r.user]))].map(([uid, user]) => {
            const row = Buffer.alloc(28);
            row.writeUInt16LE(uid!, 0);
            row.writeUInt32LE(Number(user), 24);
            return row;
          });
    const total = Buffer.alloc(4);
    total.writeUInt32LE(rows.reduce((n, r) => n + r.length, 0));
    return Buffer.concat([total, ...rows]);
  };

  const server = net.createServer((socket) => {
    const session = 0x1234;
    let signedIn = false;
    let pending: Buffer = Buffer.alloc(0);
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8 && buffer.length >= 8 + buffer.readUInt32LE(4)) {
        const length = buffer.readUInt32LE(4);
        const packet = Buffer.from(buffer.subarray(8, 8 + length));
        buffer = buffer.subarray(8 + length);
        const sent = packet.readUInt16LE(2);
        packet.writeUInt16LE(0, 2);
        if (checksum(packet) !== sent) state.badChecksums += 1;
        answer(packet.readUInt16LE(0), packet.readUInt16LE(6), packet.subarray(8));
      }
    });
    const send = (command: number, reply: number, data?: Buffer) => {
      const bytes = frame(command, session, reply, data);
      // Real networks cut frames anywhere.
      const step = state.split ?? bytes.length;
      for (let i = 0; i < bytes.length; i += step) socket.write(bytes.subarray(i, i + step));
    };
    const answer = (command: number, reply: number, data: Buffer) => {
      if (command === 1000) {
        signedIn = !state.key;
        return send(state.key ? 2005 : 2000, reply);
      }
      if (command === 1102) {
        signedIn = data.equals(commKey(state.key ?? 0, session));
        return send(signedIn ? 2000 : 2005, reply);
      }
      if (command === 1001) return socket.end();
      if (!signedIn) return send(2005, reply);
      if (command === 201) {
        const time = Buffer.alloc(4);
        time.writeUInt32LE(encodeTime(state.clock));
        return send(2000, reply, time);
      }
      if (command === 50) {
        const sizes = Buffer.alloc(80);
        sizes.writeInt32LE(new Set(state.records.map((r) => r.uid)).size, 16);
        sizes.writeInt32LE(state.records.length, 32);
        return send(2000, reply, sizes);
      }
      if (command === 1503) {
        const which = data.readInt16LE(1);
        if (which === 13) state.logReads += 1;
        pending = table(which);
        if (pending.length < 1000) return send(1501, reply, pending);
        const size = Buffer.alloc(5);
        size.writeUInt32LE(pending.length, 1);
        return send(2000, reply, size);
      }
      if (command === 1504) {
        const part = pending.subarray(data.readInt32LE(0), data.readInt32LE(0) + data.readInt32LE(4));
        const size = Buffer.alloc(4);
        size.writeUInt32LE(part.length);
        send(1500, reply, size);
        for (let i = 0; i < part.length; i += 1024) send(1501, reply, part.subarray(i, i + 1024));
        return send(2000, reply);
      }
      if (command === 1502) return send(2000, reply);
      send(0xffff, reply);
    };
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve));
  return { state, port: (server.address() as net.AddressInfo).port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
