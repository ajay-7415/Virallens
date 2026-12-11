"use client"; // Error boundaries must be Client Components

import "./globals.css";

/**
 * Last-resort boundary for errors in the root layout itself. It replaces the
 * layout, so it renders its own <html> and <body>, and stays dependency-light
 * (no shared components) in case those are what failed.
 */
export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body className="min-h-full bg-white font-sans text-slate-900 antialiased">
        <title>DocLens: something went wrong</title>
        <main className="flex min-h-screen items-center justify-center p-6">
          <div role="alert" className="max-w-md text-center">
            <h1 className="text-xl font-semibold">DocLens couldn&apos;t load</h1>
            <p className="mt-2 text-sm text-slate-600">
              Something unexpected went wrong. Your documents and chats are safe. Try again, or reload the page.
            </p>
            <div className="mt-6 flex justify-center gap-2">
              <button
                type="button"
                onClick={() => retry()}
                className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500"
              >
                Try again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50"
              >
                Reload page
              </button>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
