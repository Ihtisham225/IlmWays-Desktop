import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { checksum, commKey, decodeTime, frame, readMachine, recordSize } from "./zk";
import { encodeTime, fakeMachine } from "./zk.fake";

const clock = "2026-12-23 08:00:00";
let machine: Awaited<ReturnType<typeof fakeMachine>> | null = null;
afterEach(async () => {
  await machine?.close();
  machine = null;
});
const start = async (options: Partial<Parameters<typeof fakeMachine>[0]>) => {
  machine = await fakeMachine({ records: [], clock, ...options });
  return { host: "127.0.0.1", port: machine.port, key: 0 };
};

describe("the machine's protocol", () => {
  it("makes the well-known first frame, checksum included", () => {
    expect(frame(1000, 0, 0).toString("hex")).toBe("5050827d08000000e80317fc00000000");
    // An odd byte at the end counts on its own.
    expect(checksum(Buffer.from([1, 0, 2]))).toBe(0xffff - 3);
  });

  it("scrambles the comm key as the maker's own software does", () => {
    // Worked by hand from pyzk's make_commkey: key 0, session 0 leaves only "ZKSO" and the ticks.
    expect([...commKey(0, 0)]).toEqual([0x53 ^ 50, 0x4f ^ 50, 50, 0x4b ^ 50]);
    expect(commKey(1, 0)).not.toEqual(commKey(0, 0));
  });

  it("reads its odd calendar", () => {
    for (const at of ["2026-12-31 23:59:59", "2028-02-29 00:00:00", "2026-01-01 07:45:09"]) expect(decodeTime(encodeTime(at))).toBe(at);
  });

  it("tells the size of a record although someone used the machine meanwhile", () => {
    expect(recordSize(400, 10, [8, 16, 40])).toBe(40);
    expect(recordSize(80, 1, [8, 16, 40])).toBe(40);
    expect(() => recordSize(490, 10, [8, 16, 40])).toThrow("unsupported");
  });
});

describe("reading the log", () => {
  const some = (n: number) => Array.from({ length: n }, (_, i) => ({ user: String(100 + (i % 50)), uid: (i % 50) + 1, at: decodeTime(encodeTime("2026-12-01 07:00:00") + i * 60) }));

  for (const size of [40, 16, 8] as const) {
    it(`reads ${size}-byte records, small and in many pieces`, async () => {
      for (const n of [3, 5000]) {
        const target = await start({ records: some(n), size, split: n > 3 ? 700 : 3 });
        const reading = await readMachine(target);
        expect(reading).toMatchObject({ clock, count: n });
        expect(reading.records).toEqual(some(n).map(({ user, at }) => ({ user, at })));
        expect(machine!.state.badChecksums).toBe(0);
        await machine!.close();
        machine = null;
      }
    });
  }

  it("leaves the log alone when nobody has used the machine since", async () => {
    const target = await start({ records: some(3) });
    expect((await readMachine(target, 3)).records).toEqual([]);
    expect(machine!.state.logReads).toBe(0);
    expect((await readMachine(target, 2)).records).toHaveLength(3);
  });

  it("signs in with the comm key, and says when it is wrong", async () => {
    const target = await start({ records: some(1), key: 4321 });
    expect((await readMachine({ ...target, key: 4321 })).records).toHaveLength(1);
    await expect(readMachine(target)).rejects.toMatchObject({ code: "wrongKey" });
  });

  it("says when nothing answers, or something else does", async () => {
    const target = await start({});
    await machine!.close();
    machine = null;
    await expect(readMachine(target)).rejects.toMatchObject({ code: "unreachable" });

    const web = net.createServer((s) => s.end("HTTP/1.1 400 Bad Request\r\n\r\n")).listen(0, "127.0.0.1");
    await new Promise((r) => web.once("listening", r));
    await expect(readMachine({ ...target, port: (web.address() as net.AddressInfo).port })).rejects.toMatchObject({ code: "unsupported" });
    web.close();

    const silent = net.createServer(() => {}).listen(0, "127.0.0.1");
    await new Promise((r) => silent.once("listening", r));
    await expect(readMachine({ ...target, port: (silent.address() as net.AddressInfo).port }, null, 200)).rejects.toMatchObject({ code: "unreachable" });
    silent.close();
  });
});
