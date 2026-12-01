import fs from "node:fs";
import path from "node:path";

/**
 * Crashes and errors on this PC (Phase 7), kept in a small file of their
 * own (not the offline copy, which may be what failed) and sent to
 * /api/desktop/v1/reports when the server answers. A message and a stack
 * only: never school data.
 *
 * A crash that kills the app can't report itself, so the app marks itself
 * running on launch and clears the mark on a clean quit; a mark still there
 * on the next launch means the last run ended unexpectedly.
 */

export type Report = { kind: "crash" | "error"; message: string; detail: string | null; at: string };

const MAX_QUEUED = 50;

export function createReports(dir: string) {
  const queueFile = path.join(dir, "reports.json");
  const runningFile = path.join(dir, "running");

  function read(): Report[] {
    try {
      const raw = JSON.parse(fs.readFileSync(queueFile, "utf8"));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }
  function write(reports: Report[]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(queueFile, JSON.stringify(reports.slice(-MAX_QUEUED)));
    } catch {
      /* reporting must never break the app */
    }
  }

  return {
    /** Queue one; the same message twice in a row is kept once. */
    add(kind: Report["kind"], error: unknown) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000) || "Unknown error";
      const detail = error instanceof Error && error.stack ? error.stack.slice(0, 20_000) : null;
      const queued = read();
      const last = queued[queued.length - 1];
      if (last && last.message === message && last.kind === kind) return;
      write([...queued, { kind, message, detail, at: new Date().toISOString() }]);
    },
    pending: read,
    /** Drop the first `count`, once the server has them. */
    sent(count: number) {
      write(read().slice(count));
    },
    /** On launch: was the last run cut short? Then mark this one running. */
    startRun(appVersion: string) {
      let crashed: string | null = null;
      try {
        crashed = fs.readFileSync(runningFile, "utf8");
      } catch {
        crashed = null;
      }
      if (crashed !== null) this.add("crash", new Error(`The app closed unexpectedly (version ${crashed || "unknown"}).`));
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(runningFile, appVersion);
      } catch {
        /* ignore */
      }
    },
    /** A clean quit. */
    endRun() {
      fs.rmSync(runningFile, { force: true });
    },
  };
}

export type Reports = ReturnType<typeof createReports>;
