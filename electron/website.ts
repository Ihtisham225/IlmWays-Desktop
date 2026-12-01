import type { LocalDb } from "./localdb";
import { feeSetup, ledger } from "./fees";

/**
 * What the IlmWays website's own pages read from this PC's copy when the
 * internet drops (src/lib/desktop-bridge.ts in ilmways), in the shapes those
 * pages use online. No Electron here; main.ts checks who is asking.
 */

/** The students list (src/app/(app)/students), everyone, with their place this session. */
export function studentRows(db: LocalDb) {
  const session = db.db.prepare("select id, name from academic_sessions where is_current = 1 and archived_at is null limit 1").get() as
    | { id: string; name: string }
    | undefined;
  const rows = db.db
    .prepare(
      `select s.id, s.data, c.name as className, sc.name as sectionName, e.roll_no as rollNo
       from students s
       left join enrollments e on e.student_id = s.id and e.session_id = ?
       left join sections sc on sc.id = e.section_id
       left join classes c on c.id = e.class_id`,
    )
    .all(session?.id ?? "") as { id: string; data: string; className: string | null; sectionName: string | null; rollNo: number | null }[];
  return rows.map((r) => {
    const d = JSON.parse(r.data) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return {
      id: r.id,
      admissionNo: str(d.admissionNo) ?? "",
      firstName: str(d.firstName) ?? "",
      lastName: str(d.lastName),
      fatherName: str(d.fatherName),
      gender: str(d.gender),
      status: str(d.status) ?? "active",
      admittedOn: str(d.admittedOn),
      className: r.className,
      sectionName: r.sectionName,
      rollNo: r.rollNo,
      sessionName: session?.name ?? null,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Fee collection (src/app/(app)/fees/collect)                         */
/* ------------------------------------------------------------------ */

const currentSessionId = (db: LocalDb) =>
  (db.db.prepare("select id from academic_sessions where is_current = 1 and archived_at is null limit 1").get() as { id: string } | undefined)?.id ?? "";

/** The page's search (name, father, admission number, roll number; class and section) and the chosen student. */
export function feesPage(
  db: LocalDb,
  input: { q: string; classId: string | null; sectionId: string | null; studentId: string | null },
  today: string,
  canCollect: boolean,
) {
  const setup = feeSetup(db, { canCollect }, today);
  const sessionId = currentSessionId(db);
  const kinds = new Map(
    (db.db.prepare("select id, kind from money_accounts").all() as { id: string; kind: string | null }[]).map((a) => [a.id, a.kind]),
  );
  const accounts = setup.accounts.map((a) => {
    const kind = kinds.get(a.id);
    return { ...a, kind: kind === "bank" || kind === "wallet" ? kind : ("cash" as const) };
  });

  const classes = db.db
    .prepare("select id, name from classes where session_id = ? and archived_at is null order by level_order, name")
    .all(sessionId) as { id: string; name: string }[];
  const sections = db.db.prepare("select id, class_id as classId, name from sections where archived_at is null order by name").all() as {
    id: string;
    classId: string;
    name: string;
  }[];
  const classOptions = classes.map((c) => ({ id: c.id, name: c.name, sections: sections.filter((s) => s.classId === c.id).map(({ id, name }) => ({ id, name })) }));

  const q = input.q.trim().toLowerCase();
  const searching = Boolean(q || input.classId || input.sectionId);
  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const matches = searching
    ? (
        db.db
          .prepare(
            `select s.id, s.first_name, s.last_name, s.father_name as fatherName, s.admission_no as admissionNo,
               c.name as className, sc.name as sectionName, e.roll_no as rollNo
             from students s
             left join enrollments e on e.student_id = s.id and e.session_id = ? and e.status = 'active'
             left join classes c on c.id = e.class_id
             left join sections sc on sc.id = e.section_id
             where (? = '' or lower(s.first_name || ' ' || ifnull(s.last_name, '')) like ? escape '\\'
                      or lower(ifnull(s.father_name, '')) like ? escape '\\'
                      or lower(s.admission_no) like ? escape '\\'
                      or cast(e.roll_no as text) = ?)
               and (? is null or e.class_id = ?)
               and (? is null or e.section_id = ?)
             order by s.status = 'active' desc, c.level_order is null, c.level_order, sc.name, e.roll_no is null, e.roll_no, s.first_name
             limit 200`,
          )
          .all(sessionId, q, like, like, like, q, input.classId, input.classId, input.sectionId, input.sectionId) as {
          id: string;
          first_name: string;
          last_name: string | null;
          fatherName: string | null;
          admissionNo: string;
          className: string | null;
          sectionName: string | null;
          rollNo: number | null;
        }[]
      ).map((r) => ({
        id: r.id,
        name: [r.first_name, r.last_name].filter(Boolean).join(" "),
        admissionNo: r.admissionNo,
        fatherName: r.fatherName,
        className: r.className,
        sectionName: r.sectionName,
        rollNo: r.rollNo,
        outstanding: ledger(db, r.id)?.outstanding ?? 0,
      }))
    : [];

  const book = input.studentId ? ledger(db, input.studentId) : null;
  const row = input.studentId
    ? (db.db.prepare("select id, first_name as firstName, last_name as lastName, admission_no as admissionNo from students where id = ?").get(input.studentId) as
        | { id: string; firstName: string; lastName: string | null; admissionNo: string }
        | undefined)
    : undefined;
  const receiptOf = db.db.prepare("select r.id, p.method from payments p left join receipts r on r.payment_id = p.id where p.id = ?");

  return {
    currency: setup.currency,
    today,
    canCollect,
    accounts,
    classOptions,
    matches,
    student: row && book ? row : null,
    ledger: (book?.charges ?? []).map((c) => {
      const paid = c.paid + c.waiting;
      return {
        id: c.id,
        headName: c.head,
        periodLabel: c.period,
        dueDate: c.dueDate,
        grossAmount: c.net,
        concessionAmount: 0,
        netAmount: c.net,
        paidAmount: paid,
        outstandingAmount: c.outstanding,
        status: c.outstanding <= 0 ? "paid" : paid > 0 ? "partial" : "unpaid",
      };
    }),
    history: (book?.payments ?? []).map((p) => {
      const synced = p.key.startsWith("payment:") ? (receiptOf.get(p.key.slice(8)) as { id: string | null; method: string | null } | undefined) : undefined;
      return {
        id: p.key,
        paidOn: p.paidOn,
        receiptNo: p.receiptNo,
        amount: p.amount,
        method: synced?.method ?? null,
        reference: null,
        receivedByName: null,
        receiptCancelled: p.cancelled,
        reversalReason: null,
        // A receipt still on this PC opens by its change's id (the server knows it by that too, once sent).
        receiptId: synced ? (synced.id ?? null) : p.key.slice(3),
      };
    }),
  };
}

/** /fees/receipts/<id>: the server's receipt id, or the id of a payment recorded here. */
export function receiptKeyFor(db: LocalDb, id: string): string {
  const row = db.db.prepare("select payment_id as paymentId from receipts where id = ?").get(id) as { paymentId: string } | undefined;
  return row ? `payment:${row.paymentId}` : `op:${id}`;
}
