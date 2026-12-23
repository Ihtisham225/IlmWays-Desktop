import { contextBridge, ipcRenderer } from "electron";
import type { AppState, DesktopApi, NativeScreen, SyncStatus, UpdateState, WebNav } from "../shared/types";

function listen<T>(channel: string, listener: (value: T) => void) {
  const handler = (_event: unknown, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => void ipcRenderer.removeListener(channel, handler);
}

/**
 * The window's only way to the main process. The device token never comes
 * through here: the window asks the main process to sign in, sign out or
 * check the connection, and is told the resulting state.
 */
const api: DesktopApi = {
  getState: () => ipcRenderer.invoke("state:get"),
  onState: (listener) => {
    const handler = (_event: unknown, state: AppState) => listener(state);
    ipcRenderer.on("state", handler);
    return () => ipcRenderer.removeListener("state", handler);
  },
  login: (identifier, password) => ipcRenderer.invoke("auth:login", identifier, password),
  logout: () => ipcRenderer.invoke("auth:logout"),
  retryConnection: () => ipcRenderer.invoke("connection:retry"),
  getUpdateState: () => ipcRenderer.invoke("update:get"),
  onUpdateState: (listener) => {
    const handler = (_event: unknown, state: UpdateState) => listener(state);
    ipcRenderer.on("update-state", handler);
    return () => ipcRenderer.removeListener("update-state", handler);
  },
  installUpdate: () => ipcRenderer.send("update:install"),
  appVersion: () => ipcRenderer.invoke("app:version"),
  setScreen: (screen) => ipcRenderer.send("screen:set", screen),
  go: (screen) => ipcRenderer.send("screen:go", screen),
  getScreen: () => ipcRenderer.invoke("screen:get"),
  setBusy: (busy) => ipcRenderer.send("screen:busy", busy),
  onScreen: (listener) => listen<NativeScreen | null>("screen", listener),
  onWebNav: (listener) => listen<WebNav>("web-nav", listener),
  webBack: () => ipcRenderer.send("web:back"),
  webForward: () => ipcRenderer.send("web:forward"),
  webReload: () => ipcRenderer.send("web:reload"),
  openAccountMenu: (at, labels) => ipcRenderer.send("menu:account", at, labels),

  getSyncStatus: () => ipcRenderer.invoke("sync:status"),
  onSyncStatus: (listener) => listen<SyncStatus>("sync-status", listener),
  syncNow: () => ipcRenderer.invoke("sync:now"),
  retryIssue: (opId) => ipcRenderer.invoke("sync:retry", opId),
  retryAllIssues: () => ipcRenderer.invoke("sync:retryAll"),
  reportError: (message, stack) => ipcRenderer.send("report:error", { message, stack }),
  makeBackup: (passphrase) => ipcRenderer.invoke("backup:make", passphrase),
  restoreBackup: (passphrase) => ipcRenderer.invoke("backup:restore", passphrase),
  discardIssue: (opId) => ipcRenderer.invoke("sync:discard", opId),

  platform: process.platform,
  locale: navigator.language,
};

/*
 * One preload for two kinds of page, kept strictly apart:
 *
 * - the app's own window (no --ilmways-origin argument) gets `ilmways`, the
 *   window's API: signing in and out, screens, printing;
 * - the web view showing the IlmWays website (started with that argument)
 *   gets only `ilmwaysDesktop`, the narrow bridge to the offline copy
 *   (src/lib/desktop-bridge.ts in the ilmways repo), and only while the
 *   page is the website itself. It never gets the window's API.
 */
const webOrigin = process.argv.find((a) => a.startsWith("--ilmways-origin="))?.slice("--ilmways-origin=".length);

if (!webOrigin) {
  contextBridge.exposeInMainWorld("ilmways", api);
} else if (location.origin === webOrigin) {
  exposeWebBridge();
}

/**
 * The website's bridge. The main process checks the sender of every call
 * again; the device token never comes through here.
 */
function exposeWebBridge() {
  let connection: "online" | "offline" = ipcRenderer.sendSync("web:connection") === "offline" ? "offline" : "online";
  const listeners = new Set<(c: "online" | "offline") => void>();
  ipcRenderer.on("web:connection", (_event, next: "online" | "offline") => {
    connection = next === "offline" ? "offline" : "online";
    for (const listener of listeners) listener(connection);
  });

  contextBridge.exposeInMainWorld("ilmwaysDesktop", {
    version: String(ipcRenderer.sendSync("web:version") ?? ""),
    connection: () => connection,
    onConnection: (listener: (c: "online" | "offline") => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    offlinePaths: () => ipcRenderer.invoke("web:offlinePaths"),
    students: {
      list: () => ipcRenderer.invoke("web:students:list"),
      admitSetup: () => ipcRenderer.invoke("web:students:admitSetup"),
      admit: (fields: unknown) => ipcRenderer.invoke("web:students:admit", fields),
    },
    attendance: {
      setup: () => ipcRenderer.invoke("web:attendance:setup"),
      register: (sectionId: string, date: string) => ipcRenderer.invoke("web:attendance:register", sectionId, date),
      save: (input: unknown) => ipcRenderer.invoke("web:attendance:save", input),
    },
    scanning: {
      setup: () => ipcRenderer.invoke("web:scanning:setup"),
      scan: (code: string) => ipcRenderer.invoke("web:scanning:scan", code),
    },
    machine: {
      status: () => ipcRenderer.invoke("web:machine:status"),
      save: (input: unknown) => ipcRenderer.invoke("web:machine:save", input),
      remove: () => ipcRenderer.invoke("web:machine:remove"),
      read: () => ipcRenderer.invoke("web:machine:read"),
    },
    marks: {
      setup: () => ipcRenderer.invoke("web:marks:setup"),
      grid: (examId: string, sectionId: string) => ipcRenderer.invoke("web:marks:grid", examId, sectionId),
      save: (examId: string, sectionId: string, cells: unknown) => ipcRenderer.invoke("web:marks:save", examId, sectionId, cells),
    },
    fees: {
      page: (input: unknown) => ipcRenderer.invoke("web:fees:page", input),
      collect: (input: unknown) => ipcRenderer.invoke("web:fees:collect", input),
      receipt: (id: string) => ipcRenderer.invoke("web:fees:receipt", id),
    },
  });
}
