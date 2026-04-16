"use client";

import { Suspense } from "react";
import PageContent from "./page-content";
import { LoaderIcon } from "lucide-react";

export default function DailyDigestPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-screen items-center justify-center">
          <LoaderIcon className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      }
    >
      <PageContent />
    </Suspense>
  );
}
