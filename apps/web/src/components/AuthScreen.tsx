"use client";

import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { User } from "@/lib/types";
import { Button, Icon, Spinner } from "./ui";

export function AuthScreen({ onAuthed, notice }: { onAuthed: (u: User) => void; notice?: string | null }) {
  // Someone whose session just ended already has an account.
  const [mode, setMode] = useState<"login" | "signup">(notice ? "login" : "signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { user } = mode === "signup" ? await api.signup(email, password) : await api.login(email, password);
      onAuthed(user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
      if (err instanceof ApiError && err.code === "email_taken") setMode("login");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen lg:grid-cols-2">
      <section className="hidden flex-col justify-between bg-slate-900 p-12 text-slate-100 lg:flex">
        <div className="flex items-center gap-2 text-lg font-semibold">
          <Icon name="layers" className="size-6 text-indigo-400" /> DocLens
        </div>
        <div className="max-w-md space-y-6">
          <h1 className="text-3xl font-semibold leading-tight">Ask your documents. Get answers you can check.</h1>
          <ul className="space-y-4 text-slate-300">
            {[
              ["Every answer is cited", "Each claim links to the exact passage, and we verify the quote is really there."],
              ["Says when it doesn't know", "If your documents don't answer it, you're told so: no guessing, no outside knowledge."],
              ["Always the latest version", "Upload a new version and the old one stops being used immediately."],
              ["Private, and deletable", "Only you can see your documents. Delete one and it's gone, including answers drawn from it."],
            ].map(([t, d]) => (
              <li key={t} className="flex gap-3">
                <Icon name="check" className="mt-1 text-indigo-400" />
                <div>
                  <div className="font-medium text-white">{t}</div>
                  <div className="text-sm">{d}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-xs text-slate-500">PDF · Word · Markdown · Text · CSV</p>
      </section>

      <section className="flex items-center justify-center p-6">
        <form onSubmit={submit} className="w-full max-w-sm space-y-5">
          <div>
            <div className="mb-6 flex items-center gap-2 text-lg font-semibold lg:hidden">
              <Icon name="layers" className="size-6 text-indigo-600" /> DocLens
            </div>
            <h2 className="text-2xl font-semibold text-slate-900">{mode === "signup" ? "Create your account" : "Welcome back"}</h2>
            <p className="mt-1 text-sm text-slate-500">
              {mode === "signup" ? "Upload documents and start asking in under a minute." : "Sign in to your documents."}
            </p>
          </div>
          {notice && (
            <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {notice}
            </p>
          )}
          <label className="block">
            <span className="text-sm font-medium text-slate-700">Email</span>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium text-slate-700">Password</span>
            <input
              type="password"
              required
              minLength={mode === "signup" ? 8 : undefined}
              autoComplete={mode === "signup" ? "new-password" : "current-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
            />
            {mode === "signup" && <span className="mt-1 block text-xs text-slate-500">At least 8 characters.</span>}
          </label>
          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}
          <Button type="submit" disabled={busy} className="w-full py-2.5">
            {busy && <Spinner />} {mode === "signup" ? "Create account" : "Sign in"}
          </Button>
          <p className="text-center text-sm text-slate-600">
            {mode === "signup" ? "Already have an account?" : "New here?"}{" "}
            <button
              type="button"
              className="font-medium text-indigo-600 hover:underline"
              onClick={() => {
                setMode(mode === "signup" ? "login" : "signup");
                setError(null);
              }}
            >
              {mode === "signup" ? "Sign in" : "Create an account"}
            </button>
          </p>
        </form>
      </section>
    </main>
  );
}
