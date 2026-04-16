"use client";

import { DailyDigestView } from "@/components/DailyDigest";
import { useSidebar } from "@/components/Sidebar/SidebarProvider";
import Analytics from "@/lib/analytics";
import { useEffect } from "react";

export default function DailyDigestPageContent() {
  const { toggleCollapse } = useSidebar();

  useEffect(() => {
    // Track page view for analytics
    Analytics.track("daily_digest_viewed");
  }, []);

  return (
    <div className="w-full">
      <div className="mx-auto max-w-5xl p-6">
        <DailyDigestView />
      </div>
    </div>
  );
}
