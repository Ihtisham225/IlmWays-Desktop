import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import type { LocalDb } from "./localdb";

/**
 * Backup and restore of this PC's own work (Phase 7). Everything the server
 * has comes down again by itself; what can't is what this PC holds and the
 * server doesn't yet: the changes waiting to be sent, and the numbers
 * reserved for it. That is what a backup keeps, so a PC that dies, or is
 * wiped, before the internet comes back loses nothing.
 *
 * The file is encrypted with a passphrase the person chooses (scrypt,
 * AES-256-GCM): it may sit on a USB stick, and it holds school records.
 * Restoring adds the waiting changes the PC doesn't have; sending a change
 * twice does nothing on the server (each has its own id), so restoring the
 * same backup again is harmless.
 */

const MAGIC = "ILMWAYS-BACKUP-1";
const MIN_PASSPHRASE = 8;

type BackupBody = {
  schoolId: string;
  userId: string;
  createdAt: string;
  outbox: { op_id: string; action: string; payload: string; register_key: string | null; title: string; created_at: string; status: string; message: string | null; local: string | null }[];
  number_blocks: { id: string; kind: string; prefix: string; first: number; last: number; next: number }[];
};

export type BackupError = "passphraseTooShort" | "wrongPassphrase" | "notABackup" | "otherSchool";

function keyFrom(passphrase: string, salt: Buffer) {
  return scryptSync(passphrase.normalize("NFKC"), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

/** The PC's own work as an encrypted file's contents. */
export function makeBackup(db: LocalDb, owner: { schoolId: string; userId: string }, passphrase: string): { ok: true; file: Buffer; changes: number } | { ok: false; error: BackupError } {
  if (passphrase.length < MIN_PASSPHRASE) return { ok: false, error: "passphraseTooShort" };
  const body: BackupBody = {
    ...owner,
    createdAt: new Date().toISOString(),
    outbox: db.db.prepare("select op_id, action, payload, register_key, title, created_at, status, message, local from outbox order by seq").all() as BackupBody["outbox"],
    number_blocks: db.db.prepare("select id, kind, prefix, first, last, next from number_blocks").all() as BackupBody["number_blocks"],
  };
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(passphrase, salt), iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
  const file = Buffer.concat([Buffer.from(MAGIC, "utf8"), salt, iv, cipher.getAuthTag(), sealed]);
  return { ok: true, file, changes: body.outbox.length };
}

/** Put a backup's waiting changes and numbers back into this PC's copy. */
export function restoreBackup(
  db: LocalDb,
  owner: { schoolId: string },
  file: Buffer,
  passphrase: string,
): { ok: true; restored: number } | { ok: false; error: BackupError } {
  const head = Buffer.from(MAGIC, "utf8").length;
  if (file.length < head + 44 || file.subarray(0, head).toString("utf8") !== MAGIC) return { ok: false, error: "notABackup" };
  const salt = file.subarray(head, head + 16);
  const iv = file.subarray(head + 16, head + 28);
  const tag = file.subarray(head + 28, head + 44);
  let body: BackupBody;
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFrom(passphrase, salt), iv);
    decipher.setAuthTag(tag);
    body = JSON.parse(Buffer.concat([decipher.update(file.subarray(head + 44)), decipher.final()]).toString("utf8")) as BackupBody;
  } catch {
    return { ok: false, error: "wrongPassphrase" };
  }
  if (body.schoolId !== owner.schoolId) return { ok: false, error: "otherSchool" };

  let restored = 0;
  db.db.transaction(() => {
    const has = db.db.prepare("select 1 from outbox where op_id = ?");
    const insert = db.db.prepare(
      "insert into outbox (op_id, action, payload, register_key, title, created_at, status, message, local) values (?, ?, ?, ?, ?, ?, 'waiting', null, ?)",
    );
    for (const op of body.outbox) {
      if (has.get(op.op_id)) continue;
      insert.run(op.op_id, op.action, op.payload, op.register_key, op.title, op.created_at, op.local);
      restored += 1;
    }
    const block = db.db.prepare("insert or ignore into number_blocks (id, kind, prefix, first, last, next) values (?, ?, ?, ?, ?, ?)");
    for (const b of body.number_blocks) block.run(b.id, b.kind, b.prefix, b.first, b.last, b.next);
  })();
  return { ok: true, restored };
}
