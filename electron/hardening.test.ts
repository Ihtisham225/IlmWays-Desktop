import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalDb } from "./localdb";
import { makeBackup, restoreBackup } from "./backup";
import { createReports } from "./reports";
import { clockSkewMinutes } from "../shared/rules";

/** Phase 7: backups of the PC's own work, crash reports, the clock. */

function withWork() {
  const db = new LocalDb(":memory:");
  db.db.prepare("insert into outbox (op_id, action, payload, register_key, title, created_at) values (?, 'payment.record', '{}', null, 'Ali · 00051', ?)").run(randomUUID(), new Date().toISOString());
  db.db.prepare("insert into number_blocks (id, kind, prefix, first, last, next) values (?, 'receipt', '', 51, 100, 52)").run(randomUUID());
  return db;
}

describe("backup and restore", () => {
  const owner = { schoolId: "school-1", userId: "user-1" };

  it("keeps the waiting changes and reserved numbers, readable only with the passphrase", () => {
    const backup = makeBackup(withWork(), owner, "a long passphrase");
    expect(backup.ok).toBe(true);
    const file = (backup as { file: Buffer }).file;
    expect(file.toString("utf8")).not.toContain("payment.record");

    const fresh = new LocalDb(":memory:");
    expect(restoreBackup(fresh, owner, file, "wrong passphrase")).toEqual({ ok: false, error: "wrongPassphrase" });
    expect(restoreBackup(fresh, owner, file, "a long passphrase")).toEqual({ ok: true, restored: 1 });
    expect(fresh.outboxCount()).toBe(1);
    expect((fresh.db.prepare("select next from number_blocks").get() as { next: number }).next).toBe(52);

    // Restoring again adds nothing: each change has its own id.
    expect(restoreBackup(fresh, owner, file, "a long passphrase")).toEqual({ ok: true, restored: 0 });
  });

  it("refuses a short passphrase, another school's backup, and a file that isn't one", () => {
    expect(makeBackup(withWork(), owner, "short")).toEqual({ ok: false, error: "passphraseTooShort" });
    const file = (makeBackup(withWork(), owner, "a long passphrase") as { file: Buffer }).file;
    expect(restoreBackup(new LocalDb(":memory:"), { schoolId: "school-2" }, file, "a long passphrase")).toEqual({ ok: false, error: "otherSchool" });
    expect(restoreBackup(new LocalDb(":memory:"), owner, Buffer.from("hello"), "a long passphrase")).toEqual({ ok: false, error: "notABackup" });
  });
});

describe("crash reports", () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilmways-reports-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("notices a run that ended without a clean quit", () => {
    const reports = createReports(dir);
    reports.startRun("0.4.0");
    expect(reports.pending()).toHaveLength(0);
    // No endRun: the app died.
    const next = createReports(dir);
    next.startRun("0.4.0");
    expect(next.pending()).toEqual([expect.objectContaining({ kind: "crash", message: expect.stringMatching(/closed unexpectedly/) })]);
    next.endRun();
    createReports(dir).startRun("0.4.0");
    expect(createReports(dir).pending()).toHaveLength(1);
  });

  it("queues errors until sent, once each", () => {
    const reports = createReports(dir);
    reports.add("error", new Error("boom"));
    reports.add("error", new Error("boom"));
    reports.add("error", new Error("bang"));
    expect(reports.pending().map((r) => r.message)).toEqual(["boom", "bang"]);
    reports.sent(1);
    expect(reports.pending().map((r) => r.message)).toEqual(["bang"]);
  });
});

describe("clockSkewMinutes", () => {
  it("is how far the PC's clock is from the server's", () => {
    const server = "2026-12-01T10:00:00Z";
    expect(clockSkewMinutes(server, Date.parse("2026-12-01T10:02:00Z"))).toBe(2);
    expect(clockSkewMinutes(server, Date.parse("2026-12-01T07:00:00Z"))).toBe(-180);
    expect(clockSkewMinutes("garbage", Date.now())).toBe(0);
  });
});
