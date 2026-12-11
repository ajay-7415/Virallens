"use client";

import { useCallback, useEffect, useState } from "react";
import { AuthScreen } from "@/components/AuthScreen";
import { ErrorScreen, LoadingScreen } from "@/components/StatusScreens";
import { Button } from "@/components/ui";
import { Workspace } from "@/components/Workspace";
import { ApiError, api, setUnauthorizedHandler } from "@/lib/api";
import { setUrlChat } from "@/lib/chat-url";
import type { User } from "@/lib/types";

type Failure = "unreachable" | "server";

export default function Home() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    api
      .me()
      .then((r) => live && setUser(r.user))
      // status 0 = the request never got an answer; anything else = the API answered with an error.
      .catch((e) => live && setFailure(e instanceof ApiError && e.status !== 0 ? "server" : "unreachable"));
    return () => {
      live = false;
    };
  }, [attempt]);

  const [notice, setNotice] = useState<string | null>(null);

  const retry = useCallback(() => {
    setFailure(null);
    setUser(undefined);
    setAttempt((n) => n + 1);
  }, []);
  const signedOut = useCallback(() => {
    // The next person to sign in here shouldn't land on this user's chat id.
    setUrlChat(undefined, "replace");
    setUser(null);
  }, []);

  // Any request that finds the session gone signs the user out, with a reason.
  useEffect(
    () =>
      // Only non-auth endpoints trigger this, and those are only called once signed in.
      setUnauthorizedHandler(() => {
        setNotice("Your session has ended. Sign in again to continue.");
        signedOut();
      }),
    [signedOut],
  );
  const authed = useCallback((u: User) => {
    setNotice(null);
    setUser(u);
  }, []);

  if (failure)
    return (
      <ErrorScreen
        title={failure === "unreachable" ? "Can't reach DocLens" : "DocLens is having trouble"}
        message={
          failure === "unreachable"
            ? "The DocLens server isn't responding. If you're running it locally, `npm run dev` starts both the API and the web app."
            : "The server answered with an error while checking your session. Try again in a moment."
        }
        actions={<Button onClick={retry}>Try again</Button>}
      />
    );
  if (user === undefined) return <LoadingScreen label="Checking your session…" />;
  return user ? <Workspace user={user} onSignedOut={signedOut} /> : <AuthScreen onAuthed={authed} notice={notice} />;
}
