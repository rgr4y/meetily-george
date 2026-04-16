"use client";

import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { LoaderIcon, RefreshCw, Calendar } from "lucide-react";
import { StructuredSummaryView } from "@/components/AISummary/StructuredSummaryView";
import { cn } from "@/lib/utils";
import { format } from "date-fns";

export interface DailyRollup {
  id: string;
  date: string;
  summary: string;
  key_themes: string | null;
  action_items: string | null;
  decisions: string | null;
  meeting_count: number;
  total_duration_seconds: number;
  created_at: string;
  updated_at: string;
}

export interface DailyDigestViewProps {
  date?: string; // YYYY-MM-DD, defaults to today
  className?: string;
}

export function DailyDigestView({ date: initialDate, className }: DailyDigestViewProps) {
  const [date, setDate] = useState<string>(initialDate || getTodayString());
  const [rollup, setRollup] = useState<DailyRollup | null>(null);
  const [loading, setLoading] = useState(false);
  const [generatingNew, setGeneratingNew] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadRollup(date);
  }, [date]);

  function getTodayString(): string {
    const today = new Date();
    return today.toISOString().split("T")[0];
  }

  async function loadRollup(dateStr: string) {
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<DailyRollup | null>("api_get_daily_rollup", {
        date: dateStr,
      });
      setRollup(result);
    } catch (err) {
      console.error("Failed to load daily rollup:", err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function generateRollup() {
    setGeneratingNew(true);
    setError(null);
    try {
      const result = await invoke<DailyRollup>("api_generate_daily_rollup", {
        date,
      });
      setRollup(result);
    } catch (err) {
      console.error("Failed to generate daily rollup:", err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingNew(false);
    }
  }

  // Parse JSON arrays from strings
  const keyThemes = rollup?.key_themes ? tryParseJSON<string[]>(rollup.key_themes, []) : [];
  const actionItems = rollup?.action_items ? tryParseJSON<string[]>(rollup.action_items, []) : [];
  const decisions = rollup?.decisions ? tryParseJSON<string[]>(rollup.decisions, []) : [];

  const displayDate = formatDateDisplay(date);
  const formattedDuration = formatDuration(rollup?.total_duration_seconds ?? 0);

  return (
    <div className={cn("w-full space-y-6", className)}>
      {/* Header */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="space-y-1">
            <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
              <Calendar className="h-6 w-6 text-primary" />
              Daily Digest
            </h1>
            <p className="text-sm text-muted-foreground">{displayDate}</p>
          </div>
          <div className="flex gap-2">
            {rollup && (
              <Button
                variant="outline"
                size="sm"
                onClick={generateRollup}
                disabled={generatingNew}
              >
                {generatingNew && <LoaderIcon className="h-4 w-4 animate-spin mr-2" />}
                {generatingNew ? "Regenerating..." : "Regenerate"}
              </Button>
            )}
            {!rollup && (
              <Button
                size="sm"
                onClick={generateRollup}
                disabled={generatingNew}
              >
                {generatingNew && <LoaderIcon className="h-4 w-4 animate-spin mr-2" />}
                {generatingNew ? "Generating..." : "Generate Digest"}
              </Button>
            )}
          </div>
        </div>

        {/* Stats */}
        {rollup && (
          <div className="flex gap-6 text-sm">
            <div className="flex gap-2">
              <span className="font-semibold text-foreground">{rollup.meeting_count}</span>
              <span className="text-muted-foreground">
                {rollup.meeting_count === 1 ? "meeting" : "meetings"}
              </span>
            </div>
            <div className="flex gap-2">
              <span className="font-semibold text-foreground">{formattedDuration}</span>
              <span className="text-muted-foreground">total time</span>
            </div>
          </div>
        )}
      </div>

      {/* Error State */}
      {error && (
        <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4">
          <p className="text-sm font-medium text-destructive">{error}</p>
        </div>
      )}

      {/* Loading State */}
      {loading && (
        <div className="flex items-center justify-center gap-2 py-8">
          <LoaderIcon className="h-5 w-5 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">Loading daily digest...</p>
        </div>
      )}

      {/* Empty State */}
      {!loading && !rollup && !error && (
        <div className="rounded-lg border border-dashed border-border p-8 text-center">
          <p className="text-sm font-medium text-muted-foreground mb-4">
            No digest generated for this day yet
          </p>
          <p className="text-xs text-muted-foreground mb-6">
            Generate a daily digest to synthesize all meetings from {displayDate} into a single cohesive summary
          </p>
        </div>
      )}

      {/* Content */}
      {!loading && rollup && (
        <StructuredSummaryView
          summary={rollup.summary}
          keyPoints={keyThemes}
          actionItems={actionItems}
          decisions={decisions}
          className="w-full"
        />
      )}
    </div>
  );
}

function tryParseJSON<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function formatDateDisplay(dateStr: string): string {
  try {
    const date = new Date(`${dateStr}T00:00:00`);
    return format(date, "EEEE, MMMM d, yyyy");
  } catch {
    return dateStr;
  }
}

function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}
