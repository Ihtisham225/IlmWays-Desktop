import { useEffect } from "react";
import type { NativeScreen, SyncStatus } from "../shared/types";
import { formatTime, type Locale, type T } from "./i18n";
import { ClipboardCheck, CloudCheck, CloudOff, Pencil, Receipt, Reload, Spinner, UserPlus, Users } from "./icons";

/**
 * The frame this PC's pages sit in, as UC Ultra's: a sidebar of the pages
 * that work here, the page, and one small line saying where things stand.
 * Offline it reads "Offline — showing the copy on this computer"; online,
 * when it last synced. The page itself never changes with the connection.
 *
 * The sidebar's pages open on IlmWays online when the internet is there,
 * and here when it isn't.
 */
type Item = { screen: NativeScreen; label: string; icon: React.ReactNode };

export function Shell({
  screen,
  offline,
  sync,
  permissions,
  locale,
  t,
  children,
}: {
  screen: NativeScreen;
  offline: boolean;
  sync: SyncStatus;
  permissions: string[];
  locale: Locale;
  t: T;
  children: React.ReactNode;
}) {
  const has = (...p: string[]) => p.some((x) => permissions.includes(x));
  const items: Item[] = [
    ...(has("attendance.mark", "attendance.view") ? [{ screen: "attendance" as const, label: t("attendanceCard"), icon: <ClipboardCheck className="size-4" /> }] : []),
    ...(has("fee.collect", "fee.view") ? [{ screen: "fees" as const, label: t("feesCard"), icon: <Receipt className="size-4" /> }] : []),
    ...(has("student.view") ? [{ screen: "students" as const, label: t("studentsCard"), icon: <Users className="size-4" /> }] : []),
    ...(has("student.create") ? [{ screen: "admit" as const, label: t("admitCard"), icon: <UserPlus className="size-4" /> }] : []),
    ...(has("marks.enter", "marks.view") ? [{ screen: "marks" as const, label: t("marksCard"), icon: <Pencil className="size-4" /> }] : []),
  ];
  const routed = screen !== "sync" && screen !== "unavailable";

  return (
    <div className="flex h-full min-h-0">
      <nav className="flex w-56 shrink-0 flex-col gap-1 border-e border-line bg-raised/60 p-3">
        {items.map((item) => (
          <NavItem key={item.screen} active={screen === item.screen} onClick={() => window.ilmways.go(item.screen)} icon={item.icon} label={item.label} disabled={!sync.firstSyncDone} />
        ))}
        <div className="mt-auto space-y-1 pt-3">
          <NavItem
            active={screen === "sync"}
            onClick={() => window.ilmways.go("sync")}
            icon={sync.running ? <Spinner className="size-4" /> : <Reload className="size-4" />}
            label={t("syncTitle")}
            badge={sync.waiting || sync.issues.length || null}
          />
          {offline ? <p className="px-2.5 pt-1 text-xs text-muted">{t("otherPagesOnline")}</p> : null}
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <StatusLine offline={offline} sync={sync} showOnline={!offline && routed} screen={screen} locale={locale} t={t} />
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </div>
    </div>
  );
}

function NavItem({ active, onClick, icon, label, badge, disabled }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; badge?: number | null; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-sm transition disabled:opacity-50 ${
        active ? "bg-brand text-white" : "text-ink hover:bg-brand-soft"
      }`}
    >
      {icon}
      <span className="flex-1 truncate">{label}</span>
      {badge ? <span className={`rounded-full px-1.5 text-xs ${active ? "bg-white/25" : "bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200"}`}>{badge}</span> : null}
    </button>
  );
}

/** The one line that changes with the connection, as UC Ultra's. */
function StatusLine({ offline, sync, showOnline, screen, locale, t }: { offline: boolean; sync: SyncStatus; showOnline: boolean; screen: NativeScreen; locale: Locale; t: T }) {
  if (offline) {
    return (
      <div className="px-6 pt-4">
        <p role="status" className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
          <CloudOff className="size-4 shrink-0" />
          {t("offlineLine")}
          {sync.waiting > 0 ? <span className="ms-auto text-xs">{t("syncWaiting", { count: sync.waiting })}</span> : null}
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3 px-6 pt-3 text-xs text-muted" role="status">
      <span className="flex items-center gap-1.5">
        {sync.running ? <Spinner className="size-3.5" /> : <CloudCheck className="size-3.5" />}
        {sync.running ? t("syncing") : sync.lastSynced ? t("lastSyncedAt", { time: formatTime(sync.lastSynced, locale) }) : t("neverSynced")}
      </span>
      {/* Back online on this PC's version of a page: the online page, whenever wanted. */}
      {showOnline ? (
        <button type="button" onClick={() => window.ilmways.go(screen)} className="text-brand hover:underline">
          {t("openOnlinePage")}
        </button>
      ) : null}
    </div>
  );
}

/** Report unsaved changes, so coming back online waits for them. */
export function useBusy(busy: boolean) {
  useEffect(() => {
    window.ilmways.setBusy(busy);
    return () => window.ilmways.setBusy(false);
  }, [busy]);
}
