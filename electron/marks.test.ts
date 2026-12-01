import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { LocalDb } from "./localdb";
import { markSplit, marksGrid, marksSetup, saveMarks } from "./marks";

/** Marks entry on the PC, from a copy filled the way the pull fills it. */
const id = () => randomUUID();
const ids = { session: id(), klass: id(), section: id(), exam: id(), maths: id(), quran: id(), mathsPaper: id(), quranPaper: id(), ali: id(), sara: id(), aliE: id(), saraE: id() };

function filled() {
  const db = new LocalDb(":memory:");
  const page = (table: Parameters<LocalDb["savePage"]>[0], rows: Record<string, unknown>[]) => db.savePage(table, { rows, cursor: null, serverTime: "1" });
  page("academic_sessions", [{ id: ids.session, name: "2026-27", isCurrent: true }]);
  page("classes", [{ id: ids.klass, sessionId: ids.session, name: "Class 5", levelOrder: 5 }]);
  page("sections", [{ id: ids.section, classId: ids.klass, name: "A" }]);
  page("students", [
    { id: ids.ali, admissionNo: "1", firstName: "Ali", status: "active" },
    { id: ids.sara, admissionNo: "2", firstName: "Sara", status: "active" },
  ]);
  page("enrollments", [
    { id: ids.aliE, studentId: ids.ali, sessionId: ids.session, classId: ids.klass, sectionId: ids.section, rollNo: 1, status: "active" },
    { id: ids.saraE, studentId: ids.sara, sessionId: ids.session, classId: ids.klass, sectionId: ids.section, rollNo: 2, status: "active" },
  ]);
  page("subjects", [
    { id: ids.maths, name: "Maths", code: "M" },
    { id: ids.quran, name: "Nazra", code: "Q" },
  ]);
  page("exams", [{ id: ids.exam, sessionId: ids.session, name: "Mid-term", status: "active" }]);
  page("exam_class_subjects", [
    { id: ids.mathsPaper, examId: ids.exam, classId: ids.klass, subjectId: ids.maths, maxMarks: 100, vivaMaxMarks: null, paperKind: "written" },
    { id: ids.quranPaper, examId: ids.exam, classId: ids.klass, subjectId: ids.quran, maxMarks: 50, vivaMaxMarks: 20, paperKind: "written_viva" },
  ]);
  page("marks", [{ id: id(), enrollmentId: ids.aliE, examClassSubjectId: ids.mathsPaper, obtainedMarks: "72.00", writtenMarks: null, vivaMarks: null, isAbsent: false, version: 3 }]);
  return db;
}
const k = (e: string, p: string) => `${e}__${p}`;

describe("marks entry on the PC", () => {
  let db: LocalDb;
  beforeEach(() => (db = filled()));

  it("lays out the grid as the web does, written + viva where a paper is split", () => {
    expect(marksSetup(db, true).exams).toEqual([{ id: ids.exam, name: "Mid-term", locked: false }]);
    const grid = marksGrid(db, ids.exam, ids.section)!;
    expect(grid.papers.map((p) => [p.subject, p.maxMarks, p.split])).toEqual([
      ["Maths", 100, null],
      ["Nazra", 50, { written: 30, viva: 20 }],
    ]);
    expect(grid.students.map((s) => s.name)).toEqual(["Ali", "Sara"]);
    expect(grid.cells[k(ids.aliE, ids.mathsPaper)]).toEqual({ mark: "72", viva: "", absent: false, legacy: false });
    expect(markSplit("written_viva", 50, 50)).toBeNull();
  });

  it("sends only the cells that changed, with the version each had", () => {
    const grid = marksGrid(db, ids.exam, ids.section)!;
    const cells = {
      ...grid.cells,
      [k(ids.aliE, ids.mathsPaper)]: { mark: "80", viva: "", absent: false, legacy: false },
      [k(ids.saraE, ids.quranPaper)]: { mark: "25", viva: "18", absent: false, legacy: false },
      [k(ids.saraE, ids.mathsPaper)]: { mark: "", viva: "", absent: true, legacy: false },
    };
    expect(saveMarks(db, ids.exam, ids.section, cells)).toEqual({ ok: true });
    const [op] = db.waitingOps(5);
    expect(op.action).toBe("marks.save");
    expect(op.payload).toMatchObject({ examId: ids.exam });
    const entries = (op.payload as { entries: Record<string, unknown>[] }).entries;
    expect(entries).toHaveLength(3);
    expect(entries).toContainEqual({ enrollmentId: ids.aliE, examClassSubjectId: ids.mathsPaper, mark: "80", viva: null, absent: false, version: 3, legacy: false });
    expect(entries).toContainEqual({ enrollmentId: ids.saraE, examClassSubjectId: ids.quranPaper, mark: "25", viva: "18", absent: false, version: null, legacy: false });

    // Shown at once, and a second save joins the first.
    expect(marksGrid(db, ids.exam, ids.section)!.cells[k(ids.aliE, ids.mathsPaper)].mark).toBe("80");
    expect(saveMarks(db, ids.exam, ids.section, { [k(ids.aliE, ids.mathsPaper)]: { mark: "81", viva: "", absent: false, legacy: false } })).toEqual({ ok: true });
    expect(db.waitingOps(5)).toHaveLength(1);
    expect((db.waitingOps(5)[0].payload as { entries: unknown[] }).entries).toHaveLength(3);
  });

  it("refuses marks over a paper's maximum, and any change to a locked exam", () => {
    expect(saveMarks(db, ids.exam, ids.section, { [k(ids.saraE, ids.quranPaper)]: { mark: "31", viva: "", absent: false, legacy: false } })).toEqual({
      ok: false,
      message: `badMark:${k(ids.saraE, ids.quranPaper)}`,
    });
    db.savePage("exams", { rows: [{ id: ids.exam, sessionId: ids.session, name: "Mid-term", status: "locked" }], cursor: null, serverTime: "2" });
    expect(saveMarks(db, ids.exam, ids.section, { [k(ids.saraE, ids.mathsPaper)]: { mark: "50", viva: "", absent: false, legacy: false } })).toEqual({ ok: false, message: "examLocked" });
  });

  it("after a conflict, trying again keeps this PC's marks against the server's newer version", () => {
    saveMarks(db, ids.exam, ids.section, { [k(ids.aliE, ids.mathsPaper)]: { mark: "80", viva: "", absent: false, legacy: false } });
    const [op] = db.waitingOps(5);
    db.refuseOp(op.opId, "Someone changed some of these marks.");
    // The pull brings the other version.
    db.savePage("marks", { rows: [{ id: id(), enrollmentId: ids.aliE, examClassSubjectId: ids.mathsPaper, obtainedMarks: "65.00", isAbsent: false, version: 4 }], cursor: null, serverTime: "2" });
    // Still shows this PC's mark, with the issue.
    expect(marksGrid(db, ids.exam, ids.section)!).toMatchObject({ issue: "Someone changed some of these marks." });
    expect(marksGrid(db, ids.exam, ids.section)!.cells[k(ids.aliE, ids.mathsPaper)].mark).toBe("80");

    db.retryOp(op.opId);
    const [again] = db.waitingOps(5);
    expect((again.payload as { entries: { version: number }[] }).entries[0].version).toBe(4);

    db.completeOp(again);
    expect(marksGrid(db, ids.exam, ids.section)!.cells[k(ids.aliE, ids.mathsPaper)].mark).toBe("80");
  });
});
