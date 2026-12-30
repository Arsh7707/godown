"use client";

import { logout } from "@/client/logout";

export function LogoutButton({ label }: { label: string }) {
  return (
    <button
      className="w-full py-3 text-ink-subtle underline-offset-4 hover:underline"
      onClick={logout}
    >
      {label}
    </button>
  );
}
