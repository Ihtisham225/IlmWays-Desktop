import type { T } from "../i18n";
import { CloudOff } from "../icons";

/** A page that needs the internet, opened without it. It opens by itself when the internet is back. */
export function Unavailable({ t }: { t: T }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <CloudOff className="size-8 text-muted" />
      <h1 className="text-lg font-semibold">{t("needsInternetTitle")}</h1>
      <p className="max-w-md text-sm text-muted">{t("needsInternetBody")}</p>
    </div>
  );
}
