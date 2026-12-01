import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { directionOf, pickLocale } from "./i18n";
import "./index.css";

// The window's own errors go into the PC's crash reports (Phase 7). Here, in
// the page's own world: the preload's isolated world never sees them.
window.addEventListener("error", (event) => window.ilmways.reportError(String(event.message), event.error?.stack));
window.addEventListener("unhandledrejection", (event) => window.ilmways.reportError(String(event.reason?.message ?? event.reason), event.reason?.stack));

const locale = pickLocale(window.ilmways.locale);
document.documentElement.lang = locale;
document.documentElement.dir = directionOf(locale);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App locale={locale} />
  </StrictMode>,
);
