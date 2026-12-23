import { useState } from "react";
import { CLOCK_SKEW_WARN_MINUTES } from "../../shared/rules";
import type { SyncStatus } from "../../shared/types";
import { isKey, type Locale, type T } from "../i18n";
import { Alert, Spinner } from "../icons";
import { SyncLine } from "./SyncLine";

/**
 * Where this PC's copy stands, opened from the bar's status: when it last
 * synced, what is waiting, anything the server refused, the clock, and
 * backups of this PC's own work. Not a page anyone is sent to: the work
 * itself happens on its own pages, online or not.
 */
const ISSUE_LABEL: Record<string, "feeIssue" | "attendanceIssue" | "studentIssue" | "studentEditIssue" | "marksIssue"> = {
  "marks.save": "marksIssue",
  "payment.record": "feeIssue",
  "attendance.mark": "attendanceIssue",
  "attendance.scan": "attendanceIssue",
  "attendance.machine": "attendanceIssue",
  "student.admit": "studentIssue",
  "student.update": "studentEditIssue",
};

export function SyncPage({ offline, sync, clockSkew, locale, t }: { offline: boolean; sync: SyncStatus; clockSkew: number; locale: Locale; t: T }) {
  const [retrying, setRetrying] = useState(false);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-6 py-6">
      <h1 className="text-xl font-semibold">{t("syncTitle")}</h1>
      {Math.abs(clockSkew) >= CLOCK_SKEW_WARN_MINUTES ? (
        <p role="alert" className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          <Alert className="mt-0.5 size-4 shrink-0" />
          {t(clockSkew > 0 ? "clockAhead" : "clockBehind", { minutes: Math.abs(clockSkew) })}
        </p>
      ) : null}

      <section className="space-y-3 rounded-xl border border-line bg-raised p-4">
        <SyncLine sync={sync} offline={offline} locale={locale} t={t} />
        {!sync.firstSyncDone && !sync.running ? <p className="text-sm text-muted">{t("firstSyncNeeded")}</p> : null}
        {sync.waiting > 0 ? <p className="text-sm">{t("waitingCount", { count: sync.waiting })}</p> : null}
        {sync.error ? <p className="text-sm text-red-700 dark:text-red-400">{t("syncError", { message: sync.error })}</p> : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={sync.running || retrying}
            onClick={async () => {
              setRetrying(true);
              if (offline) await window.ilmways.retryConnection();
              await window.ilmways.syncNow();
              setRetrying(false);
            }}
            className="inline-flex items-center gap-2 rounded-md border border-line px-3 py-1.5 text-sm hover:bg-brand-soft disabled:opacity-60"
          >
            {sync.running || retrying ? <Spinner className="size-3.5" /> : null}
            {offline ? t("tryAgain") : t("syncNow")}
          </button>
        </div>
      </section>

      {sync.issues.length > 0 ? (
        <section className="space-y-3 rounded-xl border border-red-200 bg-red-50/60 p-4 dark:border-red-500/30 dark:bg-red-500/10">
          <h2 className="flex items-center gap-2 font-medium text-red-800 dark:text-red-300">
            <Alert className="size-4" />
            {t("issuesTitle")}
          </h2>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted">{t("issuesBody")}</p>
            {sync.issues.length > 1 && !offline ? (
              <button type="button" onClick={() => void window.ilmways.retryAllIssues()} className="rounded-md border border-line bg-raised px-2.5 py-1 text-sm hover:bg-brand-soft">
                {t("retryAll")}
              </button>
            ) : null}
          </div>
          <ul className="divide-y divide-line">
            {sync.issues.map((issue) => (
              <li key={issue.opId} className="flex flex-wrap items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">
                    {t(ISSUE_LABEL[issue.action] ?? "attendanceIssue")} — {issue.title}
                  </p>
                  <p className="text-sm text-red-700 dark:text-red-400">{issue.message}</p>
                </div>
                <button
                  type="button"
                  disabled={offline}
                  onClick={() => void window.ilmways.retryIssue(issue.opId)}
                  className="rounded-md border border-line bg-raised px-2.5 py-1 text-sm hover:bg-brand-soft disabled:opacity-60"
                >
                  {t("retry")}
                </button>
                <button type="button" onClick={() => void window.ilmways.discardIssue(issue.opId)} className="rounded-md px-2.5 py-1 text-sm text-red-700 hover:underline dark:text-red-400">
                  {t("discard")}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Backup waiting={sync.waiting} t={t} />

    </div>
  );
}


/**
 * Backup and restore of this PC's own work (Phase 7): the changes waiting to
 * be sent and the numbers reserved for it, the one thing that can't be
 * downloaded again. Encrypted with a passphrase, since the file may travel
 * on a USB stick.
 */
function Backup({ waiting, t }: { waiting: number; t: T }) {
  const [mode, setMode] = useState<"make" | "restore" | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  async function go(event: React.FormEvent) {
    event.preventDefault();
    if (!mode || busy) return;
    setBusy(true);
    const reply = mode === "make" ? await window.ilmways.makeBackup(passphrase) : await window.ilmways.restoreBackup(passphrase);
    setBusy(false);
    if (!reply.ok) {
      if (reply.message !== "cancelled") setResult({ ok: false, text: isKey(reply.message) ? t(reply.message) : reply.message });
      return;
    }
    setResult({ ok: true, text: t(mode === "make" ? "backupSaved" : "backupRestored", { count: reply.count }) });
    setMode(null);
    setPassphrase("");
  }

  return (
    <section className="space-y-3 rounded-xl border border-line bg-raised p-4">
      <h2 className="font-medium">{t("backupTitle")}</h2>
      <p className="text-sm text-muted">{t("backupBody", { count: waiting })}</p>
      {mode ? (
        <form onSubmit={go} className="flex flex-wrap items-end gap-2">
          <label className="block space-y-1 text-sm">
            <span className="text-muted">{t(mode === "make" ? "backupChoosePassphrase" : "backupEnterPassphrase")}</span>
            <input type="password" autoFocus value={passphrase} onChange={(e) => setPassphrase(e.target.value)} minLength={8} required className="w-64 rounded-md border border-line bg-raised px-2.5 py-1.5 text-sm" />
          </label>
          <button type="submit" disabled={busy || passphrase.length < 8} className="rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:opacity-50">
            {t(mode === "make" ? "backupSave" : "backupRestore")}
          </button>
          <button type="button" onClick={() => setMode(null)} className="rounded-md px-3 py-1.5 text-sm text-muted hover:text-ink">
            {t("cancel")}
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => { setMode("make"); setResult(null); }} className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-brand-soft">
            {t("backupMake")}
          </button>
          <button type="button" onClick={() => { setMode("restore"); setResult(null); }} className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-brand-soft">
            {t("backupRestoreButton")}
          </button>
        </div>
      )}
      {result ? <p role={result.ok ? "status" : "alert"} className={`text-sm ${result.ok ? "text-brand" : "text-red-700 dark:text-red-400"}`}>{result.text}</p> : null}
    </section>
  );
}
