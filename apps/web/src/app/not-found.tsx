import Link from "next/link";
import { ErrorScreen } from "@/components/StatusScreens";

export default function NotFound() {
  return (
    <ErrorScreen
      icon="info"
      title="Page not found"
      message="There's nothing at this address. Your documents and chats are on the home page."
      actions={
        <Link
          href="/"
          className="inline-flex items-center rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500"
        >
          Go to DocLens
        </Link>
      }
    />
  );
}
