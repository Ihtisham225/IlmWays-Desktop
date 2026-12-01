import { useEffect, useState } from "react";
import type { MarksCell, MarksGrid, MarksSetup, SyncStatus } from "../../shared/types";
import { isKey, type Locale, type T } from "../i18n";
import { ChevronLeft } from "../icons";
import { SyncLine } from "./SyncLine";

/**
 * Marks entry on the PC: the web's marks grid (src/app/(app)/exams/[examId]/marks
 * in ilmways) from the offline copy. Pick the exam and the section; a
 * column per paper, written and viva where the paper is split, and "absent".
 */
const LAST = "marks.last";

export function Marks({ sync, offline, locale, t }: { sync: SyncStatus; offline: boolean; locale: Locale; t: T }) {
  const [setup, setSetup] = useState<MarksSetup | null>(null);
  const [choice, setChoice] = useState<{ examId: string | null; sectionId: string | null }>(() => {
    try {
      return JSON.parse(localStorage.getItem(LAST) ?? "") as { examId: string | null; sectionId: string | null };
    } catch {
      return { examId: null, sectionId: null };
    }
  });
  const [grid, setGrid] = useState<MarksGrid | null>(null);
  const [cells, setCells] = useState<Record<string, MarksCell>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string; cell?: string } | null>(null);
  const syncMark = `${sync.lastSynced}:${sync.waiting}:${sync.issues.length}:${sync.running}`;

  useEffect(() => {
    void window.ilmways.marksSetup().then((next) => {
      setSetup(next);
      if (next) {
        setChoice((c) => ({
          examId: c.examId && next.exams.some((e) => e.id === c.examId) ? c.examId : (next.exams[0]?.id ?? null),
          sectionId: c.sectionId && next.sections.some((s) => s.id === c.sectionId) ? c.sectionId : null,
        }));
      }
    });
  }, [syncMark]);

  useEffect(() => {
    try {
      localStorage.setItem(LAST, JSON.stringify(choice));
    } catch {
      /* remembering the choice is only a convenience */
    }
    if (!choice.examId || !choice.sectionId) return setGrid(null);
    // Never under someone's hands: unsaved marks stay until saved or the grid changes.
    if (dirty && grid?.examId === choice.examId && grid.sectionId === choice.sectionId) return;
    void window.ilmways.marksGrid(choice.examId, choice.sectionId).then((next) => {
      setGrid(next);
      setCells(next?.cells ?? {});
      setDirty(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice, syncMark]);

  if (!setup) return null;
  const readOnly = !setup.canEnter ? t("marksViewOnly") : grid?.locked ? t("examLocked") : null;
  const blank: MarksCell = { mark: "", viva: "", absent: false, legacy: false };
  const edit = (key: string, change: Partial<MarksCell>) => {
    setCells((c) => ({ ...c, [key]: { ...(c[key] ?? blank), ...change } }));
    setDirty(true);
    setMessage(null);
  };
  const pick = (next: Partial<typeof choice>) => {
    setDirty(false);
    setMessage(null);
    setChoice((c) => ({ ...c, ...next }));
  };

  async function save() {
    if (!grid || saving) return;
    setSaving(true);
    const result = await window.ilmways.saveMarks(grid.examId, grid.sectionId, cells);
    setSaving(false);
    if (!result.ok) {
      const [word, cell] = result.message.split(":");
      return setMessage({ ok: false, text: word === "badMark" ? t("badMark") : isKey(word) ? t(word) : result.message, cell });
    }
    setDirty(false);
    setMessage({ ok: true, text: offline ? t("savedOffline") : t("savedSending") });
    const next = await window.ilmways.marksGrid(grid.examId, grid.sectionId);
    setGrid(next);
    setCells(next?.cells ?? {});
  }

  const input = "w-14 rounded border border-line bg-raised px-1.5 py-1 text-center text-sm tabular-nums disabled:opacity-60";

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 px-6 py-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <button type="button" onClick={() => window.ilmways.setScreen("home")} className="-ms-1 flex items-center gap-1 text-sm text-muted hover:text-ink">
            <ChevronLeft className="size-4 rtl:rotate-180" />
            {t("offlineWork")}
          </button>
          <h1 className="text-xl font-semibold">{t("marksTitle")}</h1>
        </div>
        <SyncLine sync={sync} offline={offline} locale={locale} t={t} />
      </div>

      {setup.exams.length === 0 ? (
        <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">{t("noExams")}</p>
      ) : (
        <section className="space-y-3 rounded-xl border border-line bg-raised p-4">
          <h2 className="text-sm font-medium">{t("exam")}</h2>
          <Chips items={setup.exams.map((e) => ({ id: e.id, label: e.locked ? `${e.name} 🔒` : e.name }))} chosen={choice.examId} onPick={(examId) => pick({ examId })} />
          <h2 className="pt-1 text-sm font-medium">{t("section")}</h2>
          <Chips items={setup.sections} chosen={choice.sectionId} onPick={(sectionId) => pick({ sectionId })} />
        </section>
      )}

      {grid ? (
        grid.papers.length === 0 ? (
          <p className="text-sm text-muted">{t("noPapers")}</p>
        ) : (
          <section className="space-y-3">
            {grid.issue && !dirty ? (
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
                {grid.issue}
              </p>
            ) : null}
            <div className="overflow-x-auto rounded-xl border border-line bg-raised">
              <table className="w-full min-w-max border-collapse text-sm">
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th className="px-3 py-2 text-start font-medium">{t("roll")}</th>
                    <th className="px-3 py-2 text-start font-medium">{t("student")}</th>
                    {grid.papers.map((p) => (
                      <th key={p.id} className="px-3 py-2 text-center font-medium">
                        <div>{p.subject}</div>
                        <div className="text-xs font-normal">
                          {p.split ? `${t("written")} ${p.split.written} + ${t("viva")} ${p.split.viva}` : `/ ${p.maxMarks}`}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {grid.students.map((s) => (
                    <tr key={s.enrollmentId} className="border-b border-line/60 last:border-0">
                      <td className="px-3 py-2 tabular-nums text-muted">{s.rollNo ?? "—"}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <span className="font-medium">{s.name}</span>
                        <span className="ms-2 font-mono text-xs text-muted">{s.admissionNo}</span>
                      </td>
                      {grid.papers.map((p) => {
                        const key = `${s.enrollmentId}__${p.id}`;
                        const cell = cells[key] ?? blank;
                        const split = p.split && !cell.legacy ? p.split : null;
                        const wrong = message?.cell === key;
                        return (
                          <td key={p.id} className={`px-3 py-1.5 text-center ${wrong ? "bg-red-50 dark:bg-red-500/10" : ""}`}>
                            <div className="flex items-center justify-center gap-1.5">
                              <input
                                aria-label={`${s.name} — ${p.subject}${split ? ` (${t("written")})` : ""}`}
                                value={cell.absent ? "" : cell.mark}
                                disabled={Boolean(readOnly) || cell.absent}
                                inputMode="decimal"
                                onChange={(e) => edit(key, { mark: e.target.value })}
                                className={input}
                              />
                              {split ? (
                                <input
                                  aria-label={`${s.name} — ${p.subject} (${t("viva")})`}
                                  value={cell.absent ? "" : cell.viva}
                                  disabled={Boolean(readOnly) || cell.absent}
                                  inputMode="decimal"
                                  onChange={(e) => edit(key, { viva: e.target.value })}
                                  className={input}
                                />
                              ) : null}
                              <label title={t("absentTitle")} className="flex cursor-pointer items-center gap-1 text-xs text-muted">
                                <input type="checkbox" checked={cell.absent} disabled={Boolean(readOnly)} onChange={(e) => edit(key, { absent: e.target.checked })} />
                                {t("absentShort")}
                              </label>
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {readOnly ? (
              <p className="text-sm text-amber-800 dark:text-amber-300">{readOnly}</p>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" onClick={() => void save()} disabled={saving || !dirty} className="rounded-md bg-brand px-3.5 py-2 text-sm font-medium text-white hover:brightness-110 disabled:opacity-50">
                  {saving ? t("saving") : t("saveMarksButton")}
                </button>
                {grid.waiting && !dirty ? (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900 dark:bg-amber-500/15 dark:text-amber-300">{t("notSentYet")}</span>
                ) : null}
                {message ? <p role={message.ok ? "status" : "alert"} className={`text-sm ${message.ok ? "text-brand" : "text-red-700 dark:text-red-400"}`}>{message.text}</p> : null}
              </div>
            )}
          </section>
        )
      ) : setup.exams.length > 0 ? (
        <p className="text-sm text-muted">{t("chooseExamSection")}</p>
      ) : null}
    </div>
  );
}

function Chips({ items, chosen, onPick }: { items: { id: string; label: string }[]; chosen: string | null; onPick: (id: string) => void }) {
  return (
    <ul className="flex flex-wrap gap-2">
      {items.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            onClick={() => onPick(item.id)}
            className={`rounded-md border px-2.5 py-1.5 text-sm transition ${item.id === chosen ? "border-brand bg-brand-soft font-medium text-brand" : "border-line hover:bg-brand-soft/60"}`}
          >
            {item.label}
          </button>
        </li>
      ))}
    </ul>
  );
}
