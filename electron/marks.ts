import { randomUUID } from "node:crypto";
import type { MarksCell, MarksGrid, MarksPaper, MarksSetup, SaveResult } from "../shared/types";
import type { LocalDb, MarksSavePayload } from "./localdb";

/**
 * Marks entry on the PC (Phase 6): the web's marks grid
 * (src/app/(app)/exams/[examId]/marks in ilmways) from the offline copy.
 * One exam, one section; a column per paper, written + viva where the
 * paper is split. A save sends only the cells that changed, each with the
 * version it had when this PC last downloaded it, as the web's grid does,
 * so a mark changed elsewhere meanwhile is never silently overwritten.
 */

const key = (enrollmentId: string, paperId: string) => `${enrollmentId}__${paperId}`;
const gridKey = (examId: string, sectionId: string) => `marks:${examId}:${sectionId}`;

/** As the web splits a paper (src/lib/exam-kinds.ts). */
export function markSplit(kind: string | null, max: number, vivaMax: number | null): { written: number; viva: number } | null {
  if (kind !== "written_viva" || !vivaMax || vivaMax <= 0 || vivaMax >= max) return null;
  return { written: max - vivaMax, viva: vivaMax };
}

const shown = (v: unknown) => (v === null || v === undefined || v === "" ? "" : String(Number(v)));

export function marksSetup(db: LocalDb, canEnter: boolean): MarksSetup {
  const session = db.db.prepare("select id from academic_sessions where is_current = 1 and archived_at is null limit 1").get() as { id: string } | undefined;
  if (!session) return { exams: [], sections: [], canEnter };
  const exams = db.db
    .prepare("select id, name, status from exams where session_id = ? and archived_at is null order by name")
    .all(session.id) as { id: string; name: string; status: string }[];
  const sections = db.db
    .prepare(
      `select s.id, c.name || ' — ' || s.name as label from sections s join classes c on c.id = s.class_id
       where c.session_id = ? and s.archived_at is null and c.archived_at is null order by c.level_order, s.name`,
    )
    .all(session.id) as { id: string; label: string }[];
  return { exams: exams.map((e) => ({ id: e.id, name: e.name, locked: e.status === "locked" })), sections, canEnter };
}

function papersFor(db: LocalDb, examId: string, sectionId: string): MarksPaper[] {
  const rows = db.db
    .prepare(
      `select p.id, ifnull(sub.name, '') as subject, p.max_marks as maxMarks, p.viva_max_marks as vivaMax, p.paper_kind as kind
       from exam_class_subjects p join sections s on s.class_id = p.class_id left join subjects sub on sub.id = p.subject_id
       where p.exam_id = ? and s.id = ? order by sub.name`,
    )
    .all(examId, sectionId) as { id: string; subject: string; maxMarks: number; vivaMax: number | null; kind: string | null }[];
  return rows.map((r) => ({ id: r.id, subject: r.subject, maxMarks: r.maxMarks, split: markSplit(r.kind, r.maxMarks, r.vivaMax) }));
}

/** The server's cells, with their versions. */
function serverCells(db: LocalDb, papers: MarksPaper[], enrollmentIds: string[]) {
  const cells = new Map<string, MarksCell & { version: number | null }>();
  const get = db.db.prepare(
    "select obtained_marks as obtained, written_marks as written, viva_marks as viva, is_absent as absent, version from marks where enrollment_id = ? and exam_class_subject_id = ?",
  );
  for (const e of enrollmentIds) {
    for (const p of papers) {
      const row = get.get(e, p.id) as { obtained: unknown; written: unknown; viva: unknown; absent: number; version: number | null } | undefined;
      if (!row) continue;
      const legacy = Boolean(p.split) && row.obtained !== null && row.written === null && row.viva === null;
      const split = Boolean(p.split) && !legacy;
      cells.set(key(e, p.id), {
        mark: shown(split ? row.written : row.obtained),
        viva: split ? shown(row.viva) : "",
        absent: Boolean(row.absent),
        legacy,
        version: row.version ?? null,
      });
    }
  }
  return cells;
}

export function marksGrid(db: LocalDb, examId: string, sectionId: string): MarksGrid | null {
  const exam = db.db.prepare("select status from exams where id = ?").get(examId) as { status: string } | undefined;
  if (!exam) return null;
  const papers = papersFor(db, examId, sectionId);
  const students = (
    db.db
      .prepare(
        `select e.id as enrollmentId, s.first_name, s.last_name, s.admission_no as admissionNo, e.roll_no as rollNo
         from enrollments e join students s on s.id = e.student_id
         where e.section_id = ? and e.status = 'active'
         order by e.roll_no is null, e.roll_no, s.first_name`,
      )
      .all(sectionId) as { enrollmentId: string; first_name: string; last_name: string | null; admissionNo: string; rollNo: number | null }[]
  ).map((r) => ({ enrollmentId: r.enrollmentId, name: [r.first_name, r.last_name].filter(Boolean).join(" "), admissionNo: r.admissionNo, rollNo: r.rollNo }));

  const cells: Record<string, MarksCell> = {};
  for (const [k, { version: _v, ...cell }] of serverCells(db, papers, students.map((s) => s.enrollmentId))) {
    void _v;
    cells[k] = cell;
  }
  const op = db.db.prepare("select payload, status, message from outbox where register_key = ?").get(gridKey(examId, sectionId)) as
    | { payload: string; status: string; message: string | null }
    | undefined;
  if (op) {
    for (const e of (JSON.parse(op.payload) as MarksSavePayload).entries) {
      cells[key(e.enrollmentId, e.examClassSubjectId)] = { mark: e.mark, viva: e.viva ?? "", absent: e.absent, legacy: e.legacy };
    }
  }
  return { examId, sectionId, locked: exam.status === "locked", papers, students, cells, waiting: Boolean(op), issue: op?.status === "issue" ? (op.message ?? "") : null };
}

/** Over its maximum, or not a number: the first such cell, for the screen to show. */
function badCell(papers: MarksPaper[], cells: Record<string, MarksCell>): string | null {
  const byId = new Map(papers.map((p) => [p.id, p]));
  const bad = (v: string, max: number) => v.trim() !== "" && (!/^\d+(\.\d{1,2})?$/.test(v.trim()) || Number(v) > max);
  for (const [k, cell] of Object.entries(cells)) {
    const paper = byId.get(k.split("__")[1]);
    if (!paper || cell.absent) continue;
    const split = paper.split && !cell.legacy ? paper.split : null;
    if (split ? bad(cell.mark, split.written) || bad(cell.viva, split.viva) : bad(cell.mark, paper.maxMarks)) return k;
  }
  return null;
}

/**
 * Save a grid: the cells that differ from what is shown now, one change in
 * the outbox per exam and section (a newer save joins a waiting one).
 */
export function saveMarks(db: LocalDb, examId: string, sectionId: string, edited: Record<string, MarksCell>): SaveResult {
  const grid = marksGrid(db, examId, sectionId);
  if (!grid) return { ok: false, message: "stale" };
  if (grid.locked) return { ok: false, message: "examLocked" };
  const bad = badCell(grid.papers, edited);
  if (bad) return { ok: false, message: `badMark:${bad}` };

  const papers = new Set(grid.papers.map((p) => p.id));
  const enrolled = new Set(grid.students.map((s) => s.enrollmentId));
  const server = serverCells(db, grid.papers, [...enrolled]);
  const same = (a: MarksCell | undefined, b: MarksCell) =>
    (a?.mark ?? "") === b.mark.trim() && (a?.viva ?? "") === b.viva.trim() && Boolean(a?.absent) === b.absent;

  const existing = db.db.prepare("select op_id, payload from outbox where register_key = ?").get(gridKey(examId, sectionId)) as
    | { op_id: string; payload: string }
    | undefined;
  const entries = new Map((existing ? (JSON.parse(existing.payload) as MarksSavePayload).entries : []).map((e) => [key(e.enrollmentId, e.examClassSubjectId), e]));

  for (const [k, cell] of Object.entries(edited)) {
    const [enrollmentId, paperId] = k.split("__");
    if (!enrolled.has(enrollmentId) || !papers.has(paperId)) continue;
    const shownNow = grid.cells[k];
    if (same(shownNow, cell)) continue;
    const paper = grid.papers.find((p) => p.id === paperId)!;
    const onServer = server.get(k);
    entries.set(k, {
      enrollmentId,
      examClassSubjectId: paperId,
      mark: cell.absent ? "" : cell.mark.trim(),
      viva: paper.split ? (cell.absent ? "" : cell.viva.trim()) : null,
      absent: cell.absent,
      version: onServer?.version ?? null,
      legacy: Boolean(onServer?.legacy) && cell.viva.trim() === "",
    });
  }
  if (entries.size === 0) return { ok: false, message: "nothingChanged" };

  const exam = db.db.prepare("select name from exams where id = ?").get(examId) as { name: string };
  const section = db.db.prepare("select c.name || ' — ' || s.name as label from sections s join classes c on c.id = s.class_id where s.id = ?").get(sectionId) as { label: string } | undefined;
  const payload: MarksSavePayload = { examId, entries: [...entries.values()] };
  db.db.transaction(() => {
    if (existing) db.db.prepare("delete from outbox where op_id = ?").run(existing.op_id);
    db.db
      .prepare("insert into outbox (op_id, action, payload, register_key, title, created_at) values (?, 'marks.save', ?, ?, ?, ?)")
      .run(randomUUID(), JSON.stringify(payload), gridKey(examId, sectionId), `${exam.name} · ${section?.label ?? ""}`, new Date().toISOString());
  })();
  return { ok: true };
}
