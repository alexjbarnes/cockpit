"use client";

import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { useShell } from "@/components/app-shell";
import { issuePath } from "@/lib/issue-keys";

/**
 * Opens an issue from whatever page the user is on: over it in the page modal,
 * or on the issue's own page where there is no modal. Either way, closing the
 * issue comes back to the page it was opened from. `anchor` is the id of the
 * part of the issue to open at.
 */
export function useOpenIssue(): (key: string, anchor?: string) => void {
  const { openPageModal } = useShell();
  const router = useRouter();
  return useCallback(
    (key, anchor) => {
      const { pathname, search } = window.location;
      const hash = anchor ? `#${anchor}` : "";
      if (pathname === issuePath(key)) {
        router.push(`${pathname}${search}${hash}`);
        return;
      }
      const path = `${issuePath(key)}?from=${encodeURIComponent(pathname + search)}${hash}`;
      if (!openPageModal(path)) router.push(path);
    },
    [openPageModal, router],
  );
}
