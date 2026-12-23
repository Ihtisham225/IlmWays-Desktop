import { app, BrowserWindow, crashReporter, dialog, ipcMain, Menu, nativeTheme, powerMonitor, session as electronSession, shell, systemPreferences, WebContentsView } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electronUpdater from "electron-updater";
import {
  BAR_HEIGHT,
  type AppState,
  type Connection,
  type LoginResult,
  type NativeScreen,
  type SaveResult,
  type SessionInfo,
  type MarksCell,
  type SignedOutNotice,
  type UpdateState,
  type WebNav,
  type AdmitResult,
} from "../shared/types";
import { clockSkewMinutes, contactExpired, linkTarget, serverUrl, signInPageMeaning } from "../shared/rules";
import { createReports } from "./reports";
import { makeBackup, restoreBackup } from "./backup";
import { isDay, localDay, registerBlock } from "../shared/register";
import { clearSession, loadSession, saveSession } from "./store";
import { createServer } from "./server";
import { closeOffline, currentOffline, offlineFor } from "./offline";
import { createSync } from "./sync";
import { addReceiptBlock, collect, receipt, receiptsLeft, saveSchool } from "./fees";
import { RECEIPT_TOP_UP } from "../shared/fees";
import { marksGrid, marksSetup, saveMarks } from "./marks";
import { feesPage, receiptKeyFor, studentRows } from "./website";
import { isLocalAddress, MACHINE_CLOCK_MAX, machineClockOff, machineConfig, machineWaiting, saveMachineConfig, saveScanning, scanCard, scanning, scanSetup, takeReading } from "./scans";
import { MachineError, readMachine, type MachineErrorCode } from "./zk";
import { addAdmissionBlock, admissionNosLeft, admit, admitSetup, saveAdmissionForm } from "./students";

const { autoUpdater } = electronUpdater;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, "../dist");
const PUBLIC = app.isPackaged ? DIST : path.join(__dirname, "../public");
const DEV_URL = process.env.VITE_DEV_SERVER_URL;

// A development copy keeps its own folder, apart from the installed app's:
// they share the app's name, and a developer signing in against a local
// server must never replace the sign-in of the IlmWays installed on the same
// Mac (it did once, and the installed app then signed itself out).
// Before anything reads userData, the single-instance lock included.
if (!app.isPackaged) {
  app.setPath("userData", path.join(app.getPath("appData"), `${app.getName()}-dev`));
}

// Development only: lets tooling inspect the windows. Never in an installed build.
if (!app.isPackaged && process.env.ILMWAYS_DEBUG_PORT) {
  app.commandLine.appendSwitch("remote-debugging-port", process.env.ILMWAYS_DEBUG_PORT);
}

/* ------------------------------------------------------------------ */
/* Crash and error reports (Phase 7)                                   */
/* ------------------------------------------------------------------ */

const reports = createReports(app.getPath("userData"));
// Native crash dumps stay on the PC (no upload); the next launch reports that the run ended.
crashReporter.start({ uploadToServer: false });
process.on("uncaughtException", (error) => {
  console.error("[main]", error);
  reports.add("error", error);
});
process.on("unhandledRejection", (reason) => {
  console.error("[main] unhandled rejection", reason);
  reports.add("error", reason instanceof Error ? reason : new Error(String(reason)));
});
app.on("render-process-gone", (_event, _contents, details) => reports.add("crash", new Error(`A window stopped: ${details.reason} (exit ${details.exitCode})`)));
app.on("child-process-gone", (_event, details) => {
  if (details.reason !== "clean-exit") reports.add("crash", new Error(`The ${details.type} process stopped: ${details.reason}`));
});

const SERVER = serverUrl(process.env);
const server = createServer(SERVER);
/** The web app's own cookie jar, kept apart from the window's. */
const WEB_PARTITION = "persist:ilmways-web";
const CHECK_EVERY_MS = 30_000;

let win: BrowserWindow | null = null;
let web: WebContentsView | null = null;
let state: AppState = { phase: "starting" };
/** One of the window's own screens drawn over the web app, or null for the web app. */
let screen: NativeScreen | null = null;

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

function setState(next: AppState) {
  const wasOffline = state.phase === "signed-in" && state.connection === "offline";
  state = next;
  // The offline copy belongs to the signed-in school and user; none for the platform admin.
  if (state.phase === "signed-in") offlineFor(state.session);
  sendSyncStatus();
  win?.webContents.send("state", state);
  layoutWeb();
  if (state.phase !== "signed-in") return;
  const nowOffline = state.connection === "offline";
  // The website's own pages carry on through a drop: they are told, and draw
  // themselves from this PC's copy (src/lib/desktop-bridge.ts in ilmways).
  if (nowOffline !== wasOffline) web?.webContents.send("web:connection", nowOffline ? "offline" : "online");
  // Started without the internet: the website opens from the copy its service worker keeps.
  if (nowOffline && !state.webShown) void openWebOffline();
}

/** The website without the internet: its last page, from the copy kept on this PC. */
async function openWebOffline() {
  if (state.phase !== "signed-in" || state.webShown || openingOffline) return;
  openingOffline = true;
  try {
    const last = currentOffline()?.getMeta("lastWebUrl");
    const url = last && new URL(last).origin === new URL(SERVER).origin ? last : `${SERVER}/dashboard`;
    await ensureWeb().webContents.loadURL(url);
    if (state.phase === "signed-in") setState({ ...state, webShown: true });
  } catch {
    // Nothing kept yet (the app was never online on this PC since this version): the window says so.
  } finally {
    openingOffline = false;
  }
}
let openingOffline = false;

/* ------------------------------------------------------------------ */
/* The website's pages that work offline                               */
/* ------------------------------------------------------------------ */

/**
 * The IlmWays website's own pages that keep working without the internet,
 * inside this app (docs/DESKTOP-PLAN.md): its service worker keeps them on
 * the PC, and they draw themselves from this PC's copy of the school
 * through the bridge. Nothing here switches pages: the connection only
 * changes the bar's status, and what each page shows.
 */
const OFFLINE_PAGES: { route: string; needs: string[] }[] = [
  { route: "/students", needs: ["student.view"] },
  { route: "/attendance", needs: ["attendance.mark", "attendance.view"] },
  { route: "/attendance/scan", needs: ["attendance.mark", "staff_attendance.mark"] },
  { route: "/fees/collect", needs: ["fee.collect", "fee.view"] },
  // Any id keeps the receipt page: the service worker keeps one copy for all ids.
  { route: "/fees/receipts/00000000-0000-0000-0000-000000000000", needs: ["fee.collect", "fee.view"] },
  { route: "/students/new", needs: ["student.create"] },
  { route: "/exams", needs: ["marks.enter", "marks.view"] },
  { route: "/exams/00000000-0000-0000-0000-000000000000/marks", needs: ["marks.enter", "marks.view"] },
];

function setConnection(connection: Connection) {
  if (state.phase === "signed-in" || state.phase === "signed-out") {
    if (state.connection !== connection) setState({ ...state, connection });
  }
}

/* ------------------------------------------------------------------ */
/* The web app, under the bar                                          */
/* ------------------------------------------------------------------ */

function layoutWeb() {
  if (!win || !web) return;
  // The connection doesn't decide what shows (as in UC Ultra): losing it changes only the bar's status.
  const show = state.phase === "signed-in" && state.webShown && screen === null;
  web.setVisible(show);
  const [width, height] = win.getContentSize();
  web.setBounds({ x: 0, y: BAR_HEIGHT, width, height: Math.max(0, height - BAR_HEIGHT) });
}

function ensureWeb(): WebContentsView {
  if (web) return web;
  web = new WebContentsView({
    webPreferences: {
      partition: WEB_PARTITION,
      // The website gets no Node and no window API, sandboxed. Its only way
      // out is the narrow offline bridge (preload.ts, exposeWebBridge), on
      // the website's own origin, every call checked again here.
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: [`--ilmways-origin=${new URL(SERVER).origin}`],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win!.contentView.addChildView(web);
  const contents = web.webContents;

  // The camera, to scan ID cards: only for the website itself. Everything else stays as Electron has it.
  contents.session.setPermissionRequestHandler((_contents, permission, decide, details) => {
    if (permission !== "media") return decide(true);
    const kinds = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
    if (linkTarget(details.requestingUrl, SERVER) !== "window" || kinds.includes("audio")) return decide(false);
    if (process.platform !== "darwin") return decide(true);
    // macOS asks the person once, for the app.
    systemPreferences.askForMediaAccess("camera").then(decide, () => decide(false));
  });

  contents.setWindowOpenHandler(({ url }) => {
    const where = linkTarget(url, SERVER);
    if (where === "browser") void shell.openExternal(url);
    if (where === "window") void contents.loadURL(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    const where = linkTarget(url, SERVER);
    if (where === "window") return;
    event.preventDefault();
    if (where === "browser") void shell.openExternal(url);
  });
  contents.on("did-navigate", (_event, url) => {
    sendWebNav();
    rememberPage(url);
    void onWebNavigated(url);
  });
  contents.on("page-title-updated", sendWebNav);
  // The web app moves between pages without reloading (Next.js), and its
  // sign-out ends with one of those moves, so in-page navigations count too.
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    sendWebNav();
    rememberPage(url);
    void onWebNavigated(url);
  });
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    // -3 is an aborted load (a redirect, a new navigation): not a network problem.
    if (isMainFrame && code !== -3) void check();
  });
  layoutWeb();
  return web;
}

let claimRetried = false;

/** The website's page last shown, to open at when the app starts without the internet. */
function rememberPage(url: string) {
  try {
    const target = new URL(url);
    if (target.origin !== new URL(SERVER).origin || target.pathname === "/login" || target.pathname.startsWith("/web-session")) return;
    currentOffline()?.setMeta("lastWebUrl", target.href);
  } catch {
    /* not a page */
  }
}

async function onWebNavigated(url: string) {
  const meaning = signInPageMeaning(url, SERVER);
  if (meaning === "not-sign-in") {
    claimRetried = false;
    return;
  }
  if (meaning === "claim-failed" || meaning === "lapsed") {
    if (!claimRetried) {
      claimRetried = true;
      await claimWeb();
      return;
    }
    // Twice in a row: the server is having trouble (a deploy, say). That is
    // no reason to sign the PC out. The next check (within 30 s) tries again,
    // and signs out only if the server refuses the PC's own token.
    if (state.phase === "signed-in") setState({ ...state, webShown: false });
    return;
  }
  // Signing out inside the web app signs this PC out: the desktop is the identity.
  await signOut(meaning === "signed-out" ? "signed-out-on-web" : "expired");
}

/** Sign the web view in with a fresh one-minute code and show it. */
let claiming: Promise<void> | null = null;
/** The page to open the web app at, once signed in (where this PC's version of it was). */
let claimTo: string | undefined;

/** One sign-in of the web view at a time; a page asked for meanwhile is where it opens. */
function claimWeb(to?: string): Promise<void> {
  if (to) claimTo = to;
  claiming ??= doClaimWeb().finally(() => (claiming = null));
  return claiming;
}

async function doClaimWeb() {
  const stored = loadSession(SERVER);
  if (!stored || state.phase !== "signed-in") return;
  const reply = await server.webSession(stored.token);
  if (reply.kind === "offline") return setConnection("offline");
  if (reply.kind === "refused") {
    if (reply.status === 401) await signOut("revoked");
    return;
  }
  const to = claimTo;
  claimTo = undefined;
  await ensureWeb().webContents.loadURL(`${SERVER}${reply.data.url}${to ? `&to=${encodeURIComponent(to)}` : ""}`);
  if (state.phase === "signed-in") setState({ ...state, webShown: true });
}

/* ------------------------------------------------------------------ */
/* Signing in and out                                                  */
/* ------------------------------------------------------------------ */

async function login(identifier: string, password: string): Promise<LoginResult> {
  const reply = await server.login(identifier, password);
  if (reply.kind === "offline") return { ok: false, message: "Can't reach IlmWays. Check the internet connection and try again." };
  if (reply.kind === "refused") return { ok: false, message: reply.message };

  const token = reply.data.token;
  const described = await server.session(token);
  if (described.kind !== "ok") return { ok: false, message: "Signed in, but the school's details didn't load. Please try again." };
  described.data.clockSkewMinutes = described.data.serverTime ? clockSkewMinutes(described.data.serverTime) : 0;

  const lastContact = new Date().toISOString();
  saveSession({ server: SERVER, token, session: described.data, lastContact });
  setState({ phase: "signed-in", connection: "online", session: described.data, lastContact, webShown: false });
  void sync.run();
  await claimWeb();
  return { ok: true };
}

async function signOut(notice?: SignedOutNotice) {
  const stored = loadSession(SERVER);
  clearSession();
  // Deleted with its key, unless changes made here haven't reached the server yet (D4).
  await sync.idle();
  closeOffline({ forget: true });
  resetMachine();
  setScreen(null);
  // Best effort: an offline PC still signs itself out; the token then lapses on its own.
  if (stored) void server.logout(stored.token);
  await electronSession.fromPartition(WEB_PARTITION).clearStorageData();
  if (web) {
    win?.contentView.removeChildView(web);
    web.webContents.close();
    web = null;
  }
  setState({ phase: "signed-out", connection: state.phase === "starting" ? "checking" : connectionOf(state), notice });
}

const connectionOf = (s: AppState): Connection => (s.phase === "starting" ? "checking" : s.connection);

/* ------------------------------------------------------------------ */
/* Staying in touch                                                    */
/* ------------------------------------------------------------------ */

let checking: Promise<void> | null = null;

/**
 * One call answers both "is the server reachable" and "is this PC still
 * signed in". Runs every 30 s, when the window is focused and after sleep.
 */
function check(): Promise<void> {
  checking ??= doCheck().finally(() => (checking = null));
  return checking;
}

async function doCheck() {
  const stored = loadSession(SERVER);
  if (!stored) {
    // Signed out: only reachability matters (for the sign-in screen's message).
    const probe = await server.session("");
    if (state.phase === "starting") setState({ phase: "signed-out", connection: probe.kind === "offline" ? "offline" : "online" });
    else setConnection(probe.kind === "offline" ? "offline" : "online");
    return;
  }

  const reply = await server.session(stored.token);
  if (reply.kind === "ok") {
    const lastContact = new Date().toISOString();
    reply.data.clockSkewMinutes = reply.data.serverTime ? clockSkewMinutes(reply.data.serverTime) : 0;
    saveSession({ ...stored, session: reply.data, lastContact });
    const webShown = state.phase === "signed-in" ? state.webShown : false;
    setState({ phase: "signed-in", connection: "online", session: reply.data, lastContact, webShown });
    if (!webShown) await claimWeb();
    void sync.run();
    return;
  }
  if (reply.kind === "refused" && reply.status === 401) {
    await signOut("revoked");
    return;
  }
  // Offline (or the server erring): keep working from what the PC already knows.
  if (contactExpired(stored.lastContact)) {
    await signOut("expired");
    return;
  }
  setState({
    phase: "signed-in",
    connection: reply.kind === "offline" ? "offline" : "online",
    session: stored.session,
    lastContact: stored.lastContact,
    webShown: state.phase === "signed-in" ? state.webShown : false,
  });
}

/* ------------------------------------------------------------------ */
/* Offline work: the copy on this PC and keeping it in sync            */
/* ------------------------------------------------------------------ */

const signedInSession = (): SessionInfo | null => (state.phase === "signed-in" ? state.session : null);

const sync = createSync({
  db: () => {
    const session = signedInSession();
    return session && !session.onlineOnly ? currentOffline() : null;
  },
  server,
  token: () => loadSession(SERVER)?.token ?? null,
  tables: () => signedInSession()?.syncTables ?? [],
  changed: () => sendSyncStatus(),
  unauthorized: () => void signOut("revoked"),
  offline: () => setConnection("offline"),
  online: () => {
    // The sync reached the server; the regular check claims the web view if it isn't yet.
    if (state.phase === "signed-in" && state.connection === "offline") void check();
  },
  between: async (db, token) => {
    const session = signedInSession();
    if (!session) return;
    const fees = feePermissionsOf(session);
    // What went wrong here since last time, and this PC's own account of its work (Phase 7).
    for (const report of reports.pending().slice(0, 10)) {
      const reply = await server.report(token, report);
      if (reply.kind !== "ok") break;
      reports.sent(1);
    }
    void server.status(token, { pendingChanges: db.outboxCount(), lastSyncedAt: db.getMeta("lastSynced"), appVersion: app.getVersion() });

    // The school's clock, late times and staff, for scanning without the internet.
    const scans = scanPermissionsOf(session);
    if ((scans.student || scans.staff) && Date.now() - Number(db.getMeta("scanningFetched") ?? 0) > 5 * 60_000) {
      const reply = await server.scanning(token);
      if (reply.kind === "ok") {
        saveScanning(db, reply.data);
        db.setMeta("scanningFetched", String(Date.now()));
      }
    }
    const people = studentPermissionsOf(session);
    if ((fees.canView || people.canView) && Date.now() - Number(db.getMeta("schoolFetched") ?? 0) > 60 * 60_000) {
      const reply = await server.school(token);
      if (reply.kind === "ok" && reply.data.school) {
        saveSchool(db, reply.data.school);
        saveAdmissionForm(db, reply.data.admissionForm ?? null);
        db.setMeta("schoolFetched", String(Date.now()));
      }
    }
    // Receipt numbers to hand out offline (D2): ask for more before they run out.
    if (fees.canCollect && receiptsLeft(db) < RECEIPT_TOP_UP) {
      const reply = await server.reserveNumbers(token, "receipt");
      if (reply.kind === "ok" && reply.data.block) addReceiptBlock(db, reply.data.block);
    }
    // Admission numbers in the school's format (D9). None to count from yet: the number is typed, as on the web.
    if (people.canAdmit && admissionNosLeft(db) < 3 && Date.now() - Number(db.getMeta("admissionAsked") ?? 0) > 10 * 60_000) {
      const reply = await server.reserveNumbers(token, "admission");
      if (reply.kind === "ok" && reply.data.block) addAdmissionBlock(db, reply.data.block);
      else if (reply.kind === "ok") db.setMeta("admissionAsked", String(Date.now()));
    }
  },
});

function sendSyncStatus() {
  win?.webContents.send("sync-status", sync.status());
}

function setScreen(next: NativeScreen | null) {
  screen = next;
  win?.webContents.send("screen", screen);
  layoutWeb();
}

function sendWebNav() {
  const contents = web?.webContents;
  if (!contents || !win) return;
  const nav: WebNav = {
    canGoBack: contents.navigationHistory.canGoBack(),
    canGoForward: contents.navigationHistory.canGoForward(),
    title: contents.getTitle(),
  };
  win.webContents.send("web-nav", nav);
}

const studentPermissionsOf = (session: SessionInfo) => ({
  canView: session.permissions.includes("student.view"),
  canAdmit: session.permissions.includes("student.create"),
  canEdit: session.permissions.includes("student.edit"),
});

/** A change saved here: tell the window, and send it at once when online (D8). */
function saved<T extends { ok: boolean }>(result: T): T {
  if (result.ok) {
    sendSyncStatus();
    void sync.run();
  }
  return result;
}

const feePermissionsOf = (session: SessionInfo) => ({
  canView: session.permissions.includes("fee.view") || session.permissions.includes("fee.collect"),
  canCollect: session.permissions.includes("fee.collect"),
});

const scanPermissionsOf = (session: SessionInfo) => ({
  student: session.permissions.includes("attendance.mark"),
  staff: session.permissions.includes("staff_attendance.mark"),
});

/* ------------------------------------------------------------------ */
/* The fingerprint machine                                             */
/* ------------------------------------------------------------------ */

const MACHINE_EVERY_MS = 60_000;
/** A machine whose log is full may drop an old record for each new one: the count alone is not trusted for longer. */
const MACHINE_FULL_READ_MS = 10 * 60_000;
type MachineState = { lastRead: string | null; error: MachineErrorCode | "clock" | null; clockOff: number };
const machineIdle = (): MachineState => ({ lastRead: null, error: null, clockOff: 0 });
let machine = machineIdle();
/** The log's size when it was last read whole, and when that was. */
let machineSeen: { count: number; at: number } | null = null;
let machineReading: Promise<void> | null = null;

/** The machine's records name both students and staff, so whoever sends them must be able to mark both. */
function machineDb() {
  const session = signedInSession();
  const can = session ? scanPermissionsOf(session) : null;
  return can?.student && can.staff ? offlineDb() : null;
}

function resetMachine() {
  machine = machineIdle();
  machineSeen = null;
}

/** Reads the machine and keeps what is new; with or without the internet. One reading at a time. */
function readMachineNow(): Promise<void> {
  machineReading ??= doReadMachine()
    .catch((error) => console.error("[machine]", error))
    .finally(() => (machineReading = null));
  return machineReading;
}

async function doReadMachine() {
  const db = machineDb();
  const config = db ? machineConfig(db) : null;
  if (!db || !config) return;
  const known = machineSeen && Date.now() - machineSeen.at < MACHINE_FULL_READ_MS ? machineSeen.count : null;
  try {
    const reading = await readMachine(config, known);
    // Signed out, or set up afresh, while the machine was answering.
    if (machineDb() !== db || JSON.stringify(machineConfig(db)) !== JSON.stringify(config)) return;
    const { taken, ahead, clockWrong } = takeReading(db, reading);
    // Records a little ahead of time are left on the machine, so the next reading must look again.
    if (reading.count !== known) machineSeen = ahead > 0 ? null : { count: reading.count, at: Date.now() };
    machine = { lastRead: new Date().toISOString(), error: clockWrong ? "clock" : null, clockOff: machineClockOff(db, reading.clock) };
    if (taken > 0) saved({ ok: true });
  } catch (error) {
    if (!(error instanceof MachineError)) throw error;
    machine = { ...machine, error: error.code };
  }
}

function machineStatus() {
  if (!signedInSession()) return null;
  const db = machineDb();
  const config = db ? machineConfig(db) : null;
  return {
    config: config ? { host: config.host, port: config.port, hasKey: config.key > 0 } : null,
    allowed: db !== null,
    lastRead: machine.lastRead,
    error: machine.error,
    clockOff: machine.clockOff,
    waiting: db ? machineWaiting(db) : 0,
  };
}

async function saveMachine(input: unknown): Promise<{ ok: true } | { ok: false; message: string }> {
  const db = machineDb();
  if (!db || !scanning(db)) return { ok: false, message: "unavailable" };
  const raw = (input ?? {}) as { host?: unknown; port?: unknown; key?: unknown };
  const host = typeof raw.host === "string" ? raw.host.trim() : "";
  const port = typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : 0;
  if (!isLocalAddress(host) || !port) return { ok: false, message: "address" };
  const before = machineConfig(db);
  const typed = typeof raw.key === "string" && /^\d{1,9}$/.test(raw.key) ? Number(raw.key) : null;
  // A saved key goes only to the machine it was given for.
  const key = typed ?? (before?.host === host ? before.key : 0);
  try {
    const reading = await readMachine({ host, port, key });
    if (Math.abs(machineClockOff(db, reading.clock)) > MACHINE_CLOCK_MAX) return { ok: false, message: "clock" };
  } catch (error) {
    if (error instanceof MachineError) return { ok: false, message: error.code };
    throw error;
  }
  if (machineDb() !== db || !saveMachineConfig(db, { host, port, key })) return { ok: false, message: "unavailable" };
  resetMachine();
  // A reading of the old setup may still be running; the new one follows it.
  await machineReading;
  await readMachineNow();
  return { ok: true };
}

/** The offline copy, when the signed-in account keeps one. */
const offlineDb = () => (sync.status().available ? currentOffline() : null);

function collectFee(input: unknown) {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !feePermissionsOf(session).canCollect) return { ok: false as const, message: "unavailable" };
  const raw = (input ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const result = collect(
    db,
    {
      studentId: str(raw.studentId) ?? "",
      amount: typeof raw.amount === "number" ? raw.amount : NaN,
      accountId: str(raw.accountId),
      reference: str(raw.reference),
      paidOn: str(raw.paidOn) ?? "",
    },
    localDay(),
  );
  if (!result.ok) return result;
  sendSyncStatus();
  // One write path (D8): saved here first, sent at once when online.
  void sync.run();
  return { ok: true as const, receiptKey: result.receiptKey };
}

const permissionsOf = (session: SessionInfo) => ({
  canView: session.permissions.includes("attendance.view") || session.permissions.includes("attendance.mark"),
  canMark: session.permissions.includes("attendance.mark"),
  canEdit: session.permissions.includes("attendance.edit"),
});

function attendanceSetup() {
  const session = signedInSession();
  const db = sync.status().available ? currentOffline() : null;
  const today = localDay();
  if (!session || !db) return { session: null, sections: [], statuses: [], today, canView: false, canMark: false, canEdit: false };
  return db.attendanceSetup(permissionsOf(session), today);
}

function attendanceRegister(sectionId: unknown, date: unknown) {
  const db = sync.status().available ? currentOffline() : null;
  if (!db || typeof sectionId !== "string" || !isDay(date)) return { sectionId: String(sectionId), date: String(date), entries: [], waiting: false, issue: null };
  return db.register(sectionId, date);
}

function saveRegister(input: unknown): SaveResult {
  const session = signedInSession();
  const db = sync.status().available ? currentOffline() : null;
  if (!session || !db) return { ok: false, message: "unavailable" };
  const { sectionId, date, entries } = (input ?? {}) as { sectionId?: unknown; date?: unknown; entries?: unknown };
  if (typeof sectionId !== "string" || !isDay(date) || !Array.isArray(entries)) return { ok: false, message: "stale" };

  const today = localDay();
  const blocked = registerBlock(date, today, permissionsOf(session));
  if (blocked) return { ok: false, message: blocked };

  const marks = entries
    .filter((e): e is { enrollmentId: string; statusId: string } => typeof e?.enrollmentId === "string" && typeof e?.statusId === "string")
    .map((e) => ({ enrollmentId: e.enrollmentId, statusId: e.statusId }));
  const saved = db.saveRegister({ sectionId, date, savedOn: today, entries: marks });
  if (!saved.ok) return saved;
  sendSyncStatus();
  // One write path (D8): saved here first, sent at once when online.
  void sync.run();
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Updates (as UC-Ultra-Desktop: the state is kept so a late window sees it) */
/* ------------------------------------------------------------------ */

let updateState: UpdateState = { status: "idle" };
function setUpdateState(next: UpdateState) {
  updateState = next;
  win?.webContents.send("update-state", next);
}
autoUpdater.on("checking-for-update", () => setUpdateState({ status: "checking" }));
autoUpdater.on("update-available", (info) => setUpdateState({ status: "available", version: info.version, percent: 0 }));
autoUpdater.on("download-progress", (p) => setUpdateState({ status: "available", version: updateState.version, percent: Math.round(p.percent) }));
autoUpdater.on("update-not-available", () => setUpdateState({ status: "none" }));
autoUpdater.on("update-downloaded", (info) => setUpdateState({ status: "downloaded", version: info.version }));
// Without this the updater fails silently and looks exactly like "no update".
autoUpdater.on("error", (error) => {
  console.error("[updater]", error);
  setUpdateState({ status: "error", message: error?.message ?? String(error) });
});

/* ------------------------------------------------------------------ */
/* Window and IPC                                                      */
/* ------------------------------------------------------------------ */

/** The bar's colours, in step with src/index.css, so Windows' drawn buttons match it. */
function barColors() {
  return nativeTheme.shouldUseDarkColors
    ? { background: "#1f1f1e", symbols: "#d4d4d2" }
    : { background: "#f4f4f2", symbols: "#3a3a38" };
}

function titleBarOverlay() {
  const colors = barColors();
  return { color: colors.background, symbolColor: colors.symbols, height: BAR_HEIGHT };
}

nativeTheme.on("updated", () => {
  if (win && process.platform !== "darwin") win.setTitleBarOverlay(titleBarOverlay());
});

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 640,
    icon: path.join(PUBLIC, "icon.png"),
    title: "IlmWays",
    show: false,
    // The app's own bar is the title bar, as in Claude and UC Ultra: the
    // window buttons sit in it (macOS on the left; Windows' drawn over its right end).
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 14, y: Math.round((BAR_HEIGHT - 16) / 2) },
    ...(process.platform === "darwin" ? {} : { titleBarOverlay: titleBarOverlay() }),
    backgroundColor: barColors().background,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once("ready-to-show", () => win?.show());
  win.on("resize", layoutWeb);
  win.on("focus", () => void check());
  win.on("closed", () => {
    win = null;
    web = null;
  });
  // The window's own page never navigates away or opens windows.
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  if (DEV_URL) void win.loadURL(DEV_URL);
  else void win.loadFile(path.join(DIST, "index.html"));
}

ipcMain.handle("state:get", () => state);
ipcMain.handle("auth:login", (_event, identifier: unknown, password: unknown) =>
  typeof identifier === "string" && typeof password === "string" ? login(identifier.slice(0, 200), password.slice(0, 200)) : { ok: false, message: "Enter your login ID and password." },
);
ipcMain.handle("auth:logout", () => signOut());
ipcMain.handle("connection:retry", () => check());
ipcMain.handle("update:get", () => updateState);
ipcMain.on("update:install", () => autoUpdater.quitAndInstall());
ipcMain.handle("app:version", () => app.getVersion());

const SCREENS = new Set<NativeScreen>(["sync"]);
ipcMain.on("screen:set", (_event, next: unknown) => setScreen(SCREENS.has(next as NativeScreen) ? (next as NativeScreen) : null));
ipcMain.on("web:back", () => web?.webContents.navigationHistory.goBack());
// This PC's sidebar: online, a page opens on the web app; offline (or the
// sync page), it opens here.
/* ------------------------------------------------------------------ */
/* The website's bridge to the offline copy                            */
/* ------------------------------------------------------------------ */

/** A call from the IlmWays website in the web view, and nothing else. */
function fromWebsite(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  if (!web || event.sender !== web.webContents) return false;
  try {
    return new URL(event.senderFrame?.url ?? "").origin === new URL(SERVER).origin;
  } catch {
    return false;
  }
}

ipcMain.on("web:connection", (event) => {
  event.returnValue = fromWebsite(event) && state.phase === "signed-in" && state.connection === "offline" ? "offline" : "online";
});
ipcMain.on("web:version", (event) => {
  event.returnValue = fromWebsite(event) ? app.getVersion() : "";
});
ipcMain.handle("web:offlinePaths", (event) => {
  const session = signedInSession();
  if (!fromWebsite(event) || !session || !sync.status().firstSyncDone) return [];
  return OFFLINE_PAGES.filter((p) => p.needs.some((n) => session.permissions.includes(n))).map((p) => p.route);
});
ipcMain.handle("web:students:list", (event) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!fromWebsite(event) || !session || !db || !session.permissions.includes("student.view")) return [];
  return studentRows(db);
});

/** A bridge call only the website may make; anyone else gets `refused`. */
function webHandle<T>(channel: string, refused: T, handler: (...args: unknown[]) => T | Promise<T>) {
  ipcMain.handle(channel, (event, ...args: unknown[]) => (fromWebsite(event) ? handler(...args) : refused));
}

webHandle("web:attendance:setup", null, () => attendanceSetup());
webHandle("web:attendance:register", null, (sectionId, date) => attendanceRegister(sectionId, date));
// saveRegister checks the person's permissions and the day itself.
webHandle("web:attendance:save", { ok: false, message: "unavailable" } as SaveResult, (input) => saveRegister(input));

const cardCode = (code: unknown) => (typeof code === "string" && /^[a-z0-9]{8,40}$/.test(code) ? code : null);
webHandle("web:scanning:setup", null, () => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !db.firstSyncDone(["card_codes"])) return null;
  const can = scanPermissionsOf(session);
  return can.student || can.staff ? scanSetup(db, can) : null;
});
webHandle("web:scanning:scan", null, (code) => {
  const session = signedInSession();
  const db = offlineDb();
  const text = cardCode(code);
  if (!session || !db || !text) return null;
  const can = scanPermissionsOf(session);
  if (!can.student && !can.staff) return null;
  const result = scanCard(db, text, can);
  if (result && "arrivedAt" in result) saved({ ok: true });
  return result;
});

webHandle("web:machine:status", null, () => machineStatus());
webHandle("web:machine:save", { ok: false, message: "unavailable" } as { ok: true } | { ok: false; message: string }, (input) => saveMachine(input));
webHandle("web:machine:remove", undefined, () => {
  machineDb()?.setMeta("machine", null);
  resetMachine();
});
webHandle("web:machine:read", null, async () => {
  await readMachineNow();
  return machineStatus();
});

webHandle("web:fees:page", null, (input) => {
  const session = signedInSession();
  const db = offlineDb();
  const raw = (input ?? {}) as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
  if (!session || !db || !feePermissionsOf(session).canCollect) return null;
  return feesPage(
    db,
    { q: typeof raw.q === "string" ? raw.q.slice(0, 80) : "", classId: id(raw.classId), sectionId: id(raw.sectionId), studentId: id(raw.studentId) },
    localDay(),
    true,
  );
});
webHandle("web:fees:collect", { ok: false, message: "unavailable" } as { ok: false; message: string } | { ok: true; receiptId: string }, (input) => {
  const result = collectFee(input);
  return result.ok ? { ok: true as const, receiptId: result.receiptKey.replace(/^op:/, "") } : result;
});
webHandle("web:fees:receipt", null, (id) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !feePermissionsOf(session).canView || typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return receipt(db, receiptKeyFor(db, id));
});

webHandle("web:students:admitSetup", null, () => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !studentPermissionsOf(session).canAdmit) return null;
  const setup = admitSetup(db, localDay());
  const counts = new Map(
    (db.db.prepare("select class_id as classId, count(*) as n from enrollments where status = 'active' group by class_id").all() as { classId: string; n: number }[]).map(
      (r) => [r.classId, r.n],
    ),
  );
  return { ...setup, classes: setup.classes.map((k) => ({ ...k, students: counts.get(k.id) ?? 0 })) };
});
webHandle("web:students:admit", { ok: false, message: "unavailable" } as AdmitResult, (fields) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !studentPermissionsOf(session).canAdmit) return { ok: false, message: "unavailable" };
  if (!fields || typeof fields !== "object") return { ok: false, message: "stale" };
  const { opId: _op, ...result } = admit(db, { fields: fields as Record<string, string> }, localDay());
  void _op;
  return saved(result);
});

const canMarks = (session: SessionInfo) => session.permissions.some((p) => p === "marks.view" || p === "marks.enter");
webHandle("web:marks:setup", null, () => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !canMarks(session)) return null;
  const current = db.db.prepare("select name from academic_sessions where is_current = 1 and archived_at is null limit 1").get() as { name: string } | undefined;
  return { ...marksSetup(db, session.permissions.includes("marks.enter")), sessionName: current?.name ?? null };
});
webHandle("web:marks:grid", null, (examId, sectionId) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !canMarks(session) || typeof examId !== "string" || typeof sectionId !== "string") return null;
  return marksGrid(db, examId, sectionId);
});
webHandle("web:marks:save", { ok: false, message: "unavailable" } as SaveResult, (examId, sectionId, cells) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session || !db || !session.permissions.includes("marks.enter") || typeof examId !== "string" || typeof sectionId !== "string" || !cells || typeof cells !== "object") {
    return { ok: false, message: "unavailable" };
  }
  return saved(saveMarks(db, examId, sectionId, cells as Record<string, MarksCell>));
});

// The page may be chosen before the window has loaded (a start without the internet): it asks on load.
ipcMain.handle("screen:get", () => screen);
// Only the Sync page is the window's own now; every other page is the website's.
ipcMain.on("screen:go", (_event, next: unknown) => setScreen(next === "sync" ? "sync" : null));
ipcMain.on("screen:busy", () => {});
ipcMain.on("web:forward", () => web?.webContents.navigationHistory.goForward());
ipcMain.on("web:reload", () => web?.webContents.reload());
ipcMain.on("menu:account", (_event, at: unknown, labels: unknown) => {
  const session = signedInSession();
  if (!win || !session) return;
  const point = (at ?? {}) as { x?: unknown; y?: unknown };
  const words = (labels ?? {}) as { signOut?: unknown; waiting?: unknown; version?: unknown };
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : "");
  Menu.buildFromTemplate([
    { label: session.user.name, enabled: false },
    { label: session.user.loginId, enabled: false },
    { type: "separator" },
    ...(text(words.waiting) ? [{ label: text(words.waiting), enabled: false }, { type: "separator" as const }] : []),
    { label: text(words.version) || `IlmWays ${app.getVersion()}`, enabled: false },
    { label: text(words.signOut) || "Sign out", click: () => void signOut() },
  ]).popup({ window: win, x: Math.round(Number(point.x) || 0), y: Math.round(Number(point.y) || 0) });
});

ipcMain.handle("sync:status", () => sync.status());
ipcMain.handle("sync:now", () => sync.run());
ipcMain.handle("sync:retry", (_event, opId: unknown) => {
  if (typeof opId === "string") currentOffline()?.retryOp(opId);
  sendSyncStatus();
  return sync.run();
});
ipcMain.handle("sync:discard", (_event, opId: unknown) => {
  if (typeof opId === "string") currentOffline()?.discardOp(opId);
  sendSyncStatus();
});
ipcMain.on("report:error", (_event, report: unknown) => {
  const r = (report ?? {}) as { message?: unknown; stack?: unknown };
  if (typeof r.message !== "string") return;
  const error = new Error(r.message.slice(0, 2000));
  error.stack = typeof r.stack === "string" ? r.stack.slice(0, 20_000) : error.stack;
  reports.add("error", error);
});
ipcMain.handle("sync:retryAll", () => {
  const db = offlineDb();
  if (db) for (const issue of db.issues()) db.retryOp(issue.opId);
  sendSyncStatus();
  return sync.run();
});
ipcMain.handle("backup:make", async (_event, passphrase: unknown) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session?.school || !db || !win || typeof passphrase !== "string") return { ok: false, message: "unavailable" };
  const backup = makeBackup(db, { schoolId: session.school.id, userId: session.user.id }, passphrase);
  if (!backup.ok) return { ok: false, message: backup.error };
  const day = new Date().toISOString().slice(0, 10);
  const choice = await dialog.showSaveDialog(win, { defaultPath: `IlmWays backup ${day}.ilmways-backup`, filters: [{ name: "IlmWays backup", extensions: ["ilmways-backup"] }] });
  if (choice.canceled || !choice.filePath) return { ok: false, message: "cancelled" };
  fs.writeFileSync(choice.filePath, backup.file, { mode: 0o600 });
  return { ok: true, count: backup.changes };
});
ipcMain.handle("backup:restore", async (_event, passphrase: unknown) => {
  const session = signedInSession();
  const db = offlineDb();
  if (!session?.school || !db || !win || typeof passphrase !== "string") return { ok: false, message: "unavailable" };
  const choice = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "IlmWays backup", extensions: ["ilmways-backup"] }] });
  if (choice.canceled || !choice.filePaths[0]) return { ok: false, message: "cancelled" };
  const file = fs.readFileSync(choice.filePaths[0]);
  const restored = restoreBackup(db, { schoolId: session.school.id }, file, passphrase);
  if (!restored.ok) return { ok: false, message: restored.error };
  // Send the restored changes at once, if online.
  saved({ ok: true });
  return { ok: true, count: restored.restored };
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });

  app.on("window-all-closed", () => app.quit());
  // A clean quit: the next launch won't take this run for a crash.
  app.on("will-quit", () => reports.endRun());

  void app.whenReady().then(async () => {
    reports.startRun(app.getVersion());
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : [{ label: "File", submenu: [{ role: "quit" as const }] }]),
        { role: "editMenu" },
        { role: "viewMenu" },
        { role: "windowMenu" },
      ]),
    );
    createWindow();

    // Signed in before? Show it at once from what the PC remembers, then check.
    const stored = loadSession(SERVER);
    if (stored && !contactExpired(stored.lastContact)) {
      setState({ phase: "signed-in", connection: "checking", session: stored.session, lastContact: stored.lastContact, webShown: false });
    }
    await check();
    setInterval(() => void check(), CHECK_EVERY_MS);
    void readMachineNow();
    setInterval(() => void readMachineNow(), MACHINE_EVERY_MS);
    powerMonitor.on("resume", () => void check());

    if (app.isPackaged) {
      void autoUpdater.checkForUpdatesAndNotify();
      setInterval(() => void autoUpdater.checkForUpdatesAndNotify().catch(() => {}), 60 * 60_000);
    }
  });
}
