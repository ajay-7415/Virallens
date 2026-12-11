import type { ReactNode } from "react";
import { Icon, Spinner } from "./ui";

/** Full-screen loading state: shared by app/loading.tsx and the session check in app/page.tsx. */
export function LoadingScreen({ label = "Loading DocLens…" }: { label?: string }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 text-slate-400" aria-busy="true">
      <Spinner className="size-6" />
      <p className="text-sm" role="status">
        {label}
      </p>
    </main>
  );
}

/**
 * Full-screen error state. Messages are written for users; never pass raw
 * error text here (it can carry document content or internals).
 */
export function ErrorScreen({
  title,
  message,
  actions,
  icon = "warn",
}: {
  title: string;
  message: string;
  actions?: ReactNode;
  icon?: "warn" | "info";
}) {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div role="alert" className="flex max-w-md flex-col items-center text-center">
        <div className={icon === "warn" ? "mb-4 rounded-2xl bg-red-50 p-4 text-red-600" : "mb-4 rounded-2xl bg-slate-100 p-4 text-slate-500"}>
          <Icon name={icon} className="size-8" />
        </div>
        <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
        <p className="mt-2 text-sm text-slate-600">{message}</p>
        {actions && <div className="mt-6 flex flex-wrap justify-center gap-2">{actions}</div>}
      </div>
    </main>
  );
}
