import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { LocalDb } from "./localdb";
import { isLocalAddress, machineClockOff, machineWaiting, saveMachineConfig, saveScanning, scanCard, scanSetup, takeReading } from "./scans";

const DAY = "2026-12-23";
/** A time on the school's clock (Karachi, +5) that day. */
const at = (clock: string, day = DAY) => new Date(`${day}T${clock}+05:00`);
const both = { student: true, staff: true };
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

let db: LocalDb;
beforeEach(() => {
  db = new LocalDb(":memory:");
  const page = (table: Parameters<LocalDb["savePage"]>[0], rows: Record<string, unknown>[]) => db.savePage(table, { rows, cursor: null, serverTime: "2026-12-23T00:00:00Z" });
  page("academic_sessions", [{ id: "y", name: "2026-27", isCurrent: true }]);
  page("classes", [{ id: "c", sessionId: "y", name: "Class 5", levelOrder: 5 }]);
  page("sections", [{ id: "s", classId: "c", name: "A" }]);
  page("students", [
    { id: "ali", firstName: "Ali", lastName: "Khan", admissionNo: "1", status: "active" },
    { id: "sara", firstName: "Sara", lastName: null, admissionNo: "2", status: "active" },
    { id: "gone", firstName: "Gone", lastName: null, admissionNo: "3", status: "withdrawn" },
  ]);
  page("enrollments", ["ali", "sara"].map((s, i) => ({ id: `e-${s}`, studentId: s, sessionId: "y", classId: "c", sectionId: "s", rollNo: i + 1, status: "active", enrolledOn: "2026-04-01" })));
  page("attendance_statuses", [
    { id: "P", code: "P", label: "Present", effect: "present" },
    { id: "PL", code: "PL", label: "Late", effect: "present" },
    { id: "A", code: "A", label: "Absent", effect: "absent" },
  ]);
  page("attendance", []);
  page("card_codes", [
    { id: "1", codeHash: hash("card-ali"), studentId: "ali", userId: null, revokedAt: null },
    { id: "2", codeHash: hash("card-old"), studentId: "ali", userId: null, revokedAt: "2026-10-01" },
    { id: "3", codeHash: hash("card-gone"), studentId: "gone", userId: null, revokedAt: null },
    { id: "4", codeHash: hash("card-usman"), studentId: null, userId: "usman", revokedAt: null },
  ]);
  saveScanning(db, {
    timezone: "Asia/Karachi",
    studentLateAfter: "08:15",
    staffLateAfter: "07:45",
    lateStatusId: "PL",
    staff: [{ id: "usman", name: "Usman Farooq", role: "teacher", roleName: "" }],
    staffMarks: { date: DAY, marks: [] },
  });
});

describe("scanning ID cards without the internet", () => {
  it("marks present, then late, by the school's clock", () => {
    expect(scanCard(db, "card-ali", both, at("08:15:30"))).toEqual({
      result: "marked",
      person: { kind: "student", id: "ali", name: "Ali Khan", photo: null, detail: "Class 5 — A", roleKey: null },
      status: { label: "Present", staffKey: null, tone: "present" },
      arrivedAt: "08:15",
      firstToday: true,
    });
    expect(scanCard(db, "card-ali", both, at("08:20:00", "2026-12-24"))).toMatchObject({ result: "marked", status: { label: "Late", tone: "late" } });
    expect(scanCard(db, "card-usman", both, at("07:50:00"))).toMatchObject({ result: "marked", person: { name: "Usman Farooq" }, status: { staffKey: "late" } });
    expect(db.waitingOps(9).map((o) => o.payload)).toEqual([
      { code: "card-ali", scannedAt: "2026-12-23T03:15:30.000Z" },
      { code: "card-ali", scannedAt: "2026-12-24T03:20:00.000Z" },
      { code: "card-usman", scannedAt: "2026-12-23T02:50:00.000Z" },
    ]);
  });

  it("keeps a card held at the reader once, and the first arrival", () => {
    scanCard(db, "card-ali", both, at("08:00:00"));
    scanCard(db, "card-ali", both, at("08:00:10"));
    expect(scanCard(db, "card-ali", both, at("13:00:00"))).toMatchObject({ result: "already", arrivedAt: "08:00", firstToday: false, status: { label: "Present" } });
    expect(db.outboxCount()).toBe(2);
    scanCard(db, "card-usman", both, at("07:30:00"));
    expect(scanSetup(db, both, at("14:00:00"))?.arrived).toEqual({
      students: 1,
      staff: 1,
      recent: [
        { kind: "student", id: "ali", name: "Ali Khan", time: "08:00" },
        { kind: "staff", id: "usman", name: "Usman Farooq", time: "07:30" },
      ],
    });
    expect(scanSetup(db, { student: true, staff: false }, at("14:00:00"))?.arrived).toMatchObject({ staff: 0, recent: [{ id: "ali" }] });
  });

  it("shows the scan on the register, and leaves a teacher's mark alone", () => {
    scanCard(db, "card-ali", both, at("08:20:00"));
    expect(db.register("s", DAY).entries.map((e) => [e.statusId, e.arrivedAt])).toEqual([["PL", "08:20"], [null, null]]);

    // Saved after the scan: the server is told the teacher saw it.
    db.saveRegister({ sectionId: "s", date: DAY, savedOn: DAY, entries: [{ enrollmentId: "e-ali", statusId: "A" }, { enrollmentId: "e-sara", statusId: "A" }] });
    expect(db.waitingOps(9)[1].payload).toMatchObject({ seen: ["e-ali"], knownAt: "2026-12-23T00:00:00Z" });
    expect(db.register("s", DAY).entries.map((e) => e.statusId)).toEqual(["A", "A"]);
    expect(scanCard(db, "card-ali", both, at("09:00:00"))).toMatchObject({ result: "already", status: { label: "Absent", tone: "attention" } });
  });

  it("says why a card did not count", () => {
    const now = at("08:00:00");
    expect(scanCard(db, "card-none", both, now)).toEqual({ result: "unknown" });
    expect(scanCard(db, "card-old", both, now)).toEqual({ result: "replaced" });
    expect(scanCard(db, "card-gone", both, now)).toEqual({ result: "left" });
    expect(scanCard(db, "card-usman", { student: true, staff: false }, now)).toMatchObject({ result: "not_allowed" });
    expect(scanCard(db, "card-ali", { student: false, staff: true }, now)).toMatchObject({ result: "not_allowed" });
    expect(db.outboxCount()).toBe(0);
    expect(scanCard(new LocalDb(":memory:"), "card-ali", both, now)).toBeNull();
  });

  it("forgets a scan the server refused, once it is discarded", () => {
    scanCard(db, "card-ali", both, at("08:00:00"));
    const [op] = db.waitingOps(1);
    db.refuseOp(op.opId, "No.");
    expect(db.register("s", DAY).entries[0]).toMatchObject({ statusId: null, arrivedAt: null });
    db.discardOp(op.opId);
    expect(scanCard(db, "card-ali", both, at("08:01:00"))).toMatchObject({ result: "marked", firstToday: true });
  });
});

describe("the fingerprint machine's records", () => {
  const now = at("09:00:00");
  const read = (records: { user: string; at: string }[], clock = `${DAY} 09:00:00`, when = now) => takeReading(db, { clock, count: records.length, records }, when);
  const sent = () => db.waitingOps(99).flatMap((o) => (o.payload as { entries: { number: number; at: string }[] }).entries);
  beforeEach(() => void saveMachineConfig(db, { host: "192.168.1.201", port: 4370, key: 0 }, now));

  it("takes each record once, from the day it was connected", () => {
    const log = [
      { user: "7", at: `${DAY} 08:01:00` },
      { user: "8", at: `${DAY} 07:40:00` },
      { user: "7", at: "2026-12-22 08:00:00" },
      { user: "admin", at: `${DAY} 07:00:00` },
    ];
    expect(read(log)).toEqual({ taken: 2, ahead: 0, clockWrong: false });
    expect(sent()).toEqual([{ number: 8, at: `${DAY} 07:40:00` }, { number: 7, at: `${DAY} 08:01:00` }]);
    expect(read([...log, { user: "7", at: `${DAY} 08:59:00` }]).taken).toBe(1);
    expect(machineWaiting(db)).toBe(3);
  });

  it("sends a long log in pieces the server can take", () => {
    read(Array.from({ length: 250 }, (_, i) => ({ user: String(i + 1), at: `${DAY} 08:00:00` })));
    expect(db.waitingOps(9).map((o) => (o.payload as { entries: unknown[] }).entries.length)).toEqual([100, 100, 50]);
  });

  it("waits for a record from a clock a little ahead", () => {
    const log = [{ user: "7", at: `${DAY} 09:05:00` }];
    expect(read(log, `${DAY} 09:06:00`)).toMatchObject({ taken: 0, ahead: 1 });
    expect(read(log, `${DAY} 09:12:00`, at("09:06:00")).taken).toBe(1);
  });

  it("never uses times from a clock that is badly wrong, even once it is put right", () => {
    const log = [{ user: "7", at: `${DAY} 05:00:00` }];
    expect(read(log, `${DAY} 05:00:30`)).toEqual({ taken: 0, ahead: 0, clockWrong: true });
    expect(machineClockOff(db, `${DAY} 05:00:30`, now)).toBe(-239);
    expect(read(log).taken).toBe(0);
    expect(read([...log, { user: "7", at: `${DAY} 08:59:00` }]).taken).toBe(1);
  });

  it("reaches only the school's own network", () => {
    for (const ok of ["192.168.1.201", "10.0.0.5", "172.16.0.9"]) expect(isLocalAddress(ok)).toBe(true);
    for (const no of ["8.8.8.8", "172.32.0.1", "192.168.1.999", "example.com", "127.0.0.1", ""]) expect(isLocalAddress(no)).toBe(false);
  });
});
