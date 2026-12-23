import { createHash, randomUUID } from "node:crypto";
import type { MachineReading } from "./zk";
import type { LocalDb } from "./localdb";

/**
 * Arrivals on this PC: ID cards scanned without the internet, and what the
 * school's fingerprint machine recorded. Both leave through the outbox. The
 * rules are the server's (src/data/attendance-scans.ts in ilmways), which
 * judges every arrival again when it gets it; here they decide only what the
 * screen says meanwhile. No Electron here; main.ts checks who is asking.
 */

/** GET /api/desktop/v1/scanning. */
export type ScanningInfo = {
  timezone: string;
  studentLateAfter: string | null;
  staffLateAfter: string | null;
  lateStatusId: string | null;
  staff: { id: string; name: string; role: string; roleName: string }[];
  staffMarks: { date: string; marks: { userId: string; status: string }[] };
};

export type ScanPermissions = { student: boolean; staff: boolean };

type Person = { kind: "student" | "staff"; id: string; name: string; photo: null; detail: string | null; roleKey: string | null };
type Tone = "present" | "late" | "attention";

/** ScanResult in src/lib/arrivals.ts, ilmways. */
export type ScanResult =
  | { result: "marked" | "already"; person: Person; status: { label: string | null; staffKey: string | null; tone: Tone }; arrivedAt: string; firstToday: boolean }
  | { result: "not_enrolled" | "no_status" | "not_allowed"; person: Person }
  | { result: "unknown" | "replaced" | "left" };

const SAME_SCAN_MS = 60_000;
const KEEP_DAYS = 30;
const TONE: Record<string, Tone> = { present: "present", late: "late" };

export function saveScanning(db: LocalDb, info: ScanningInfo) {
  db.setMeta("scanning", JSON.stringify(info));
}

export function scanning(db: LocalDb): ScanningInfo | null {
  const saved = db.getMeta("scanning");
  return saved ? (JSON.parse(saved) as ScanningInfo) : null;
}

/** "YYYY-MM-DD HH:MM:SS" on the school's clock, whatever zone this PC is set to. */
export function schoolTime(timeZone: string, at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium" }).format(at);
}

const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000);

/** The day's arrivals this PC knows of, first scan each. Refused ones are not arrivals. */
const ARRIVALS = `
  select s.kind, s.person_id as id, s.name, min(s.at) as at, s.clock as time
  from scans s left join outbox o on o.op_id = s.op_id
  where s.day = ? and ifnull(o.status, 'sent') <> 'issue'
  group by s.kind, s.person_id`;

export function scanSetup(db: LocalDb, can: ScanPermissions, now = new Date()) {
  const info = scanning(db);
  if (!info) return null;
  const day = schoolTime(info.timezone, now).slice(0, 10);
  const rows = (db.db.prepare(`${ARRIVALS} order by at desc`).all(day) as { kind: "student" | "staff"; id: string; name: string; time: string }[]).filter((r) => can[r.kind]);
  return {
    students: can.student,
    staff: can.staff,
    studentLateAfter: info.studentLateAfter,
    staffLateAfter: info.staffLateAfter,
    arrived: {
      students: rows.filter((r) => r.kind === "student").length,
      staff: rows.filter((r) => r.kind === "staff").length,
      recent: rows.slice(0, 8).map(({ kind, id, name, time }) => ({ kind, id, name, time })),
    },
  };
}

/** One ID card. Null: nothing on this PC to check it against yet. */
export function scanCard(db: LocalDb, code: string, can: ScanPermissions, now = new Date()): ScanResult | null {
  const info = scanning(db);
  if (!info || db.getSyncState("card_codes").since === null) return null;
  const card = db.db
    .prepare("select student_id as studentId, user_id as userId, revoked_at as revokedAt from card_codes where code_hash = ?")
    .get(createHash("sha256").update(code).digest("hex")) as { studentId: string | null; userId: string | null; revokedAt: string | null } | undefined;
  if (!card) return { result: "unknown" };
  if (card.revokedAt) return { result: "replaced" };

  const local = schoolTime(info.timezone, now);
  const scan = { code, at: now, day: local.slice(0, 10), clock: local.slice(11, 16) };
  return card.studentId ? scanStudent(db, info, card.studentId, scan, can) : scanStaff(db, info, card.userId as string, scan, can);
}

type Scan = { code: string; at: Date; day: string; clock: string };

function scanStudent(db: LocalDb, info: ScanningInfo, studentId: string, scan: Scan, can: ScanPermissions): ScanResult {
  const s = db.db.prepare("select first_name as firstName, last_name as lastName, status from students where id = ?").get(studentId) as
    | { firstName: string; lastName: string | null; status: string }
    | undefined;
  if (!s || s.status !== "active") return { result: "left" };
  const person: Person = { kind: "student", id: studentId, name: [s.firstName, s.lastName].filter(Boolean).join(" "), photo: null, detail: null, roleKey: null };
  if (!can.student) return { result: "not_allowed", person };

  const enrollment = db.db
    .prepare(
      `select e.id, e.section_id as sectionId, c.name || ' — ' || sc.name as label
       from enrollments e
       join academic_sessions y on y.id = e.session_id and y.is_current = 1
       join classes c on c.id = e.class_id
       join sections sc on sc.id = e.section_id
       where e.student_id = ? and e.status = 'active' and e.enrolled_on <= ? limit 1`,
    )
    .get(studentId, scan.day) as { id: string; sectionId: string; label: string } | undefined;
  if (!enrollment) return { result: "not_enrolled", person };
  person.detail = enrollment.label;

  const statuses = db.db.prepare("select id, code, label, effect from attendance_statuses order by code").all() as { id: string; code: string; label: string; effect: string }[];
  const present = statuses.filter((x) => x.effect === "present" && x.id !== info.lateStatusId);
  const plain = present.find((x) => x.code === "P") ?? present.find((x) => x.code !== "PL") ?? present[0];
  const late = info.studentLateAfter !== null && scan.clock > info.studentLateAfter;
  const status = (late ? statuses.find((x) => x.id === info.lateStatusId) : undefined) ?? plain;
  if (!status) return { result: "no_status", person };

  // What the register shows now: the server's mark, an earlier scan, or one waiting on this PC.
  const before = db.register(enrollment.sectionId, scan.day).entries.find((e) => e.enrollmentId === enrollment.id)?.statusId ?? null;
  const arrival = logScan(db, person, scan, { enrollmentId: enrollment.id, status: status.id });
  const held = statuses.find((x) => x.id === before) ?? status;
  const tone = held.id === info.lateStatusId ? "late" : (TONE[held.effect] ?? "attention");
  return { result: before ? "already" : "marked", person, status: { label: held.label, staffKey: null, tone }, ...arrival };
}

function scanStaff(db: LocalDb, info: ScanningInfo, userId: string, scan: Scan, can: ScanPermissions): ScanResult {
  // This PC keeps the staff's names only for someone who marks them.
  if (!can.staff) return { result: "not_allowed", person: { kind: "staff", id: userId, name: "", photo: null, detail: null, roleKey: null } };
  const member = info.staff.find((m) => m.id === userId);
  if (!member) return { result: "left" };
  const person: Person = { kind: "staff", id: userId, name: member.name, photo: null, detail: member.roleName || null, roleKey: member.role || null };

  const known = info.staffMarks.date === scan.day ? info.staffMarks.marks.find((m) => m.userId === userId)?.status : undefined;
  const scanned = db.db
    .prepare(
      `select s.status from scans s left join outbox o on o.op_id = s.op_id
       where s.day = ? and s.kind = 'staff' and s.person_id = ? and ifnull(o.status, 'sent') <> 'issue' order by s.at limit 1`,
    )
    .get(scan.day, userId) as { status: string } | undefined;
  const before = known ?? scanned?.status;
  const status = info.staffLateAfter !== null && scan.clock > info.staffLateAfter ? "late" : "present";
  const arrival = logScan(db, person, scan, { enrollmentId: null, status });
  const held = before ?? status;
  return { result: before ? "already" : "marked", person, status: { label: null, staffKey: held, tone: TONE[held] ?? "attention" }, ...arrival };
}

/** Keeps the scan here and in the outbox. A card held at the reader is one scan. */
function logScan(db: LocalDb, person: Person, scan: Scan, mark: { enrollmentId: string | null; status: string }): { arrivedAt: string; firstToday: boolean } {
  const earlier = db.db
    .prepare(
      `select s.at, s.clock from scans s left join outbox o on o.op_id = s.op_id
       where s.day = ? and s.kind = ? and s.person_id = ? and ifnull(o.status, 'sent') <> 'issue' order by s.at`,
    )
    .all(scan.day, person.kind, person.id) as { at: number; clock: string }[];
  if (!earlier.some((e) => Math.abs(scan.at.getTime() - e.at) < SAME_SCAN_MS)) {
    const opId = randomUUID();
    db.db.transaction(() => {
      db.db
        .prepare("insert into outbox (op_id, action, payload, title, created_at) values (?, 'attendance.scan', ?, ?, ?)")
        .run(opId, JSON.stringify({ code: scan.code, scannedAt: scan.at.toISOString() }), `${person.name} · ${scan.day} ${scan.clock}`, new Date().toISOString());
      db.db
        .prepare("insert into scans (op_id, kind, person_id, enrollment_id, name, status, day, clock, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(opId, person.kind, person.id, mark.enrollmentId, person.name, mark.status, scan.day, scan.clock, scan.at.getTime());
      db.db.prepare("delete from scans where at < ?").run(daysBefore(scan.at, KEEP_DAYS).getTime());
    })();
  }
  return { arrivedAt: earlier[0]?.clock ?? scan.clock, firstToday: earlier.length === 0 };
}

/* ------------------------------------------------------------------ */
/* The fingerprint machine                                             */
/* ------------------------------------------------------------------ */

export type MachineConfig = {
  host: string;
  port: number;
  /** The machine's comm key; 0 when it has none. */
  key: number;
  /** Nothing before this counts: connecting a machine never marks days gone by. */
  from: string;
};

export function machineConfig(db: LocalDb): MachineConfig | null {
  const saved = db.getMeta("machine");
  return saved ? (JSON.parse(saved) as MachineConfig) : null;
}

export function saveMachineConfig(db: LocalDb, input: { host: string; port: number; key: number }, now = new Date()): boolean {
  const info = scanning(db);
  if (!info) return false;
  const before = machineConfig(db);
  const from = before?.host === input.host ? before.from : `${schoolTime(info.timezone, now).slice(0, 10)} 00:00:00`;
  db.setMeta("machine", JSON.stringify({ ...input, from }));
  return true;
}

/** An address on the school's own network. The page asking is the website's, and must not reach anywhere else through this PC. */
export function isLocalAddress(host: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number);
  if (!parts || parts.some((p) => p > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** A machine further out than this is not believed at all. */
export const MACHINE_CLOCK_MAX = 60;
/** The server takes a week back. */
const TAKE_DAYS = 7;
/** Per change sent: each entry is a few database steps on the server. */
const PER_CHANGE = 100;
const NUMBER_MAX = 999_999_999;

const asMs = (local: string) => Date.parse(`${local.replace(" ", "T")}Z`);

/** Minutes the machine's clock is ahead of the school's time, as this PC has it. */
export function machineClockOff(db: LocalDb, clock: string, now = new Date()): number {
  const info = scanning(db);
  return info ? Math.round((asMs(clock) - asMs(schoolTime(info.timezone, now))) / 60_000) : 0;
}

/**
 * What the machine holds that this PC has not taken yet, into the outbox.
 * Taken records are remembered, so the machine's log is never cleared and
 * can be read over and over. Returns how many were taken, and how many wait
 * because the machine's clock is a little ahead.
 */
export function takeReading(db: LocalDb, reading: MachineReading, now = new Date()): { taken: number; ahead: number; clockWrong: boolean } {
  const info = scanning(db);
  const config = machineConfig(db);
  if (!info || !config) return { taken: 0, ahead: 0, clockWrong: false };
  const local = schoolTime(info.timezone, now);
  const oldest = schoolTime(info.timezone, daysBefore(now, TAKE_DAYS));
  const from = config.from > oldest ? config.from : oldest;
  // With the clock this wrong, the times mean nothing: they are passed over for good, also after it is put right.
  const clockWrong = Math.abs(machineClockOff(db, reading.clock, now)) > MACHINE_CLOCK_MAX;

  let ahead = 0;
  const fresh: { number: number; at: string }[] = [];
  db.db.transaction(() => {
    const remember = db.db.prepare("insert or ignore into machine_log (number, at) values (?, ?)");
    for (const { user, at } of reading.records) {
      const number = /^\d{1,9}$/.test(user) ? Number(user) : 0;
      if (number < 1 || number > NUMBER_MAX) continue;
      if (clockWrong) {
        remember.run(number, at);
        continue;
      }
      if (at < from) continue;
      if (at > local) {
        ahead += 1;
        continue;
      }
      if (remember.run(number, at).changes > 0) fresh.push({ number, at });
    }
    fresh.sort((a, b) => a.at.localeCompare(b.at));
    const send = db.db.prepare("insert into outbox (op_id, action, payload, title, created_at) values (?, 'attendance.machine', ?, ?, ?)");
    for (let i = 0; i < fresh.length; i += PER_CHANGE) {
      const entries = fresh.slice(i, i + PER_CHANGE);
      send.run(randomUUID(), JSON.stringify({ entries }), `${entries[0].at.slice(0, 16)} · ${entries.length}`, new Date().toISOString());
    }
    db.db.prepare("delete from machine_log where at < ?").run(schoolTime(info.timezone, daysBefore(now, KEEP_DAYS)));
  })();
  return { taken: fresh.length, ahead, clockWrong };
}

/** Records read here and not yet on the server. */
export function machineWaiting(db: LocalDb): number {
  return (db.db.prepare("select ifnull(sum(json_array_length(payload, '$.entries')), 0) as n from outbox where action = 'attendance.machine'").get() as { n: number }).n;
}
