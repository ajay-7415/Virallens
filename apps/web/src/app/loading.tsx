import { LoadingScreen } from "@/components/StatusScreens";

/** Suspense fallback for the root segment while it loads. */
export default function Loading() {
  return <LoadingScreen />;
}
