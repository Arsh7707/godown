"use client";

import { useRouter } from "next/navigation";
import { logout } from "@/client/logout";

export function LogoutButton({ label }: { label: string }) {
  const router = useRouter();
  return (
    <button
      className="w-full py-3 text-ink-subtle underline-offset-4 hover:underline"
      onClick={async () => {
        await logout();
        router.replace("/login");
        router.refresh();
      }}
    >
      {label}
    </button>
  );
}
