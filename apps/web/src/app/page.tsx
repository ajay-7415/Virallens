"use client";

import { useCallback, useEffect, useState } from "react";
import { AuthScreen } from "@/components/AuthScreen";
import { Spinner } from "@/components/ui";
import { Workspace } from "@/components/Workspace";
import { api } from "@/lib/api";
import type { User } from "@/lib/types";

export default function Home() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [error, setError] = useState(false);

  useEffect(() => {
    api
      .me()
      .then((r) => setUser(r.user))
      .catch(() => setError(true));
  }, []);

  const signedOut = useCallback(() => setUser(null), []);

  if (error)
    return (
      <main className="flex min-h-screen items-center justify-center p-6 text-center text-sm text-slate-600">
        Can&apos;t reach the DocLens API. Is it running? (`npm run dev` starts both.)
      </main>
    );
  if (user === undefined)
    return (
      <main className="flex min-h-screen items-center justify-center text-slate-400">
        <Spinner className="size-6" />
      </main>
    );
  return user ? <Workspace user={user} onSignedOut={signedOut} /> : <AuthScreen onAuthed={setUser} />;
}
