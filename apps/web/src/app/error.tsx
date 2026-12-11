"use client"; // Error boundaries must be Client Components

import { useEffect } from "react";
import { ErrorScreen } from "@/components/StatusScreens";
import { Button } from "@/components/ui";

/**
 * Catches errors thrown while rendering the app (not errors in event handlers
 * or fetches, which the components show inline). Next 16 passes `retry`,
 * which re-renders the segment.
 *
 * The thrown value is never shown: it can contain document text or internals.
 */
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") console.error(error);
    else {
      // Name and digest only: enough to match server logs, no content.
      const name = error instanceof Error ? error.name : typeof error;
      const digest = error instanceof Error && "digest" in error ? String(error.digest) : undefined;
      console.error("DocLens render error", { name, digest });
    }
  }, [error]);

  return (
    <ErrorScreen
      title="Something went wrong"
      message="This page hit an unexpected problem. Your documents and chats are safe. Try again, or reload the page."
      actions={
        <>
          <Button onClick={() => retry()}>Try again</Button>
          <Button variant="secondary" onClick={() => window.location.reload()}>
            Reload page
          </Button>
        </>
      }
    />
  );
}
