/**
 * The desktop's rules, kept free of Electron so they can be tested plainly.
 * See docs/DESKTOP-PLAN.md in the ilmways repo for the decisions behind them.
 */

/** D4: a PC that hasn't reached the server for this long must sign in again. */
export const OFFLINE_LIMIT_DAYS = 30;

/** Has this PC been out of touch too long to stay signed in? */
export function contactExpired(lastContact: string, now = Date.now()): boolean {
  const at = Date.parse(lastContact);
  if (Number.isNaN(at)) return true;
  return now - at > OFFLINE_LIMIT_DAYS * 86_400_000;
}

/**
 * Where a link in the web view goes. The school's own pages stay in the
 * window; anything else (WhatsApp, a payment page, a school's public
 * website) opens in the user's browser, where it belongs.
 */
export function linkTarget(url: string, server: string): "window" | "browser" | "ignore" {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return "ignore";
  }
  if (target.protocol !== "http:" && target.protocol !== "https:" && target.protocol !== "mailto:" && target.protocol !== "tel:") {
    return "ignore";
  }
  if (target.protocol === "mailto:" || target.protocol === "tel:") return "browser";
  return target.origin === new URL(server).origin ? "window" : "browser";
}

/**
 * The web view reached the sign-in page. Either a claim code failed (the
 * URL says so, and the app should get a fresh one); or the web session
 * lapsed while the PC's own sign-in is fine (the web sends a visitor
 * without a session cookie there with `?next=`), and the app signs the view
 * in again; or the person signed out inside the web app (plain /login),
 * which signs this PC out: the desktop is the identity.
 */
export function signInPageMeaning(url: string, server: string): "not-sign-in" | "claim-failed" | "lapsed" | "signed-out" {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return "not-sign-in";
  }
  if (target.origin !== new URL(server).origin || target.pathname !== "/login") return "not-sign-in";
  if (target.searchParams.get("desktop") === "expired") return "claim-failed";
  return target.searchParams.has("next") ? "lapsed" : "signed-out";
}

/** The server the app talks to: production, unless a developer points it elsewhere. */
export function serverUrl(env: Record<string, string | undefined>): string {
  const raw = env.ILMWAYS_SERVER_URL?.trim();
  if (!raw) return "https://www.ilmways.com";
  const url = new URL(raw);
  return url.origin;
}

/**
 * How far this PC's clock is from the server's, in whole minutes (positive:
 * the PC is ahead). The PC's own date decides the day a register is marked
 * on and a receipt is dated, so a clock far out is worth saying (Phase 7).
 */
export function clockSkewMinutes(serverTime: string, now = Date.now()): number {
  const at = Date.parse(serverTime);
  return Number.isNaN(at) ? 0 : Math.round((now - at) / 60_000);
}

/** Beyond this, the PC says its clock is wrong. */
export const CLOCK_SKEW_WARN_MINUTES = 10;
