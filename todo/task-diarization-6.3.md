# Task 6.3: Frontend Speaker Display in Transcript

status: pending
epic: task-diarization-6.0.md
depends_on: task-diarization-6.2.md

## What

Show speaker labels in the transcript UI. Group consecutive segments by the same speaker. Visual distinction between speakers using colored left-border indicators. Old transcripts without speaker data render exactly as before.

## Where

- `frontend/src/types/index.ts` — add `speaker` to `Transcript`
- `frontend/src/components/TranscriptView.tsx` — live recording view
- `frontend/src/components/VirtualizedTranscriptView.tsx` — meeting detail view (paginated)
- `frontend/src/components/MeetingDetails/` — check if transcript rendering lives here too
- `frontend/src/components/PreferenceSettings.tsx` — add "Diarize microphone" toggle

---

## Step-by-step implementation

### Step 1 — Add `speaker` to the `Transcript` type

In `frontend/src/types/index.ts`:

```typescript
export interface Transcript {
  id: string;
  text: string;
  timestamp: string;
  sequence_id?: number;
  chunk_start_time?: number;
  is_partial?: boolean;
  confidence?: number;
  audio_start_time?: number;
  audio_end_time?: number;
  duration?: number;
  is_refinement?: boolean;
  speaker?: string; // ← ADD: "Me", "S1", "S2", "P1", "P2", or undefined for old segments
}
```

Also add to `TranscriptUpdate`:

```typescript
export interface TranscriptUpdate {
  // ... existing fields ...
  speaker?: string;
}
```

### Step 2 — Create a `SpeakerBadge` helper component

Create `frontend/src/components/shared/SpeakerBadge.tsx`:

```tsx
'use client';

interface SpeakerBadgeProps {
  speaker: string;
  colorIndex: number; // 0-based index for color assignment
}

// 5 distinct colors — enough for typical meetings
const SPEAKER_BORDER_COLORS = [
  'border-blue-400',
  'border-green-400',
  'border-purple-400',
  'border-orange-400',
  'border-pink-400',
];

const SPEAKER_TEXT_COLORS = [
  'text-blue-600',
  'text-green-600',
  'text-purple-600',
  'text-orange-600',
  'text-pink-600',
];

export function getSpeakerColorIndex(
  speaker: string,
  speakerMap: Map<string, number>
): number {
  if (!speakerMap.has(speaker)) {
    speakerMap.set(speaker, speakerMap.size);
  }
  return speakerMap.get(speaker)! % SPEAKER_BORDER_COLORS.length;
}

export function SpeakerBadge({ speaker, colorIndex }: SpeakerBadgeProps) {
  const textColor = SPEAKER_TEXT_COLORS[colorIndex % SPEAKER_TEXT_COLORS.length];
  return (
    <span className={`text-xs font-semibold ${textColor} mb-1 block`}>
      {speaker === 'Me' ? 'You' : speaker}
    </span>
  );
}

export { SPEAKER_BORDER_COLORS };
```

### Step 3 — Create a `groupBySpeaker` utility

Create `frontend/src/lib/speakerUtils.ts`:

```typescript
import { Transcript } from '@/types';

export interface SpeakerGroup {
  speaker: string | undefined;
  segments: Transcript[];
  startTime: number | undefined;
  endTime: number | undefined;
}

/**
 * Group consecutive transcript segments by speaker.
 * Segments without a speaker field are each their own group (backward compat).
 */
export function groupBySpeaker(transcripts: Transcript[]): SpeakerGroup[] {
  if (transcripts.length === 0) return [];

  const groups: SpeakerGroup[] = [];
  let currentGroup: SpeakerGroup | null = null;

  for (const segment of transcripts) {
    const speaker = segment.speaker;

    // If no speaker data, or speaker changed, start a new group
    if (!currentGroup || currentGroup.speaker !== speaker) {
      if (currentGroup) groups.push(currentGroup);
      currentGroup = {
        speaker,
        segments: [segment],
        startTime: segment.audio_start_time,
        endTime: segment.audio_end_time,
      };
    } else {
      currentGroup.segments.push(segment);
      if (segment.audio_end_time !== undefined) {
        currentGroup.endTime = segment.audio_end_time;
      }
    }
  }

  if (currentGroup) groups.push(currentGroup);
  return groups;
}
```

### Step 4 — Update `TranscriptView.tsx` (live recording view)

The live view shows transcripts as they arrive. Speaker grouping here is lightweight — just show the speaker label above each segment when it changes.

**4a.** Import the utilities:

```tsx
import { getSpeakerColorIndex, SpeakerBadge, SPEAKER_BORDER_COLORS } from './shared/SpeakerBadge';
```

**4b.** Add a `speakerMap` ref (stable across renders, reset when recording starts):

```tsx
const speakerMapRef = useRef<Map<string, number>>(new Map());

// Reset speaker map when recording starts
useEffect(() => {
  if (isRecording) {
    speakerMapRef.current = new Map();
  }
}, [isRecording]);
```

**4c.** In the render loop, detect speaker changes and show the badge:

```tsx
{transcripts?.map((transcript, index) => {
  const prevSpeaker = index > 0 ? transcripts[index - 1].speaker : undefined;
  const currentSpeaker = transcript.speaker;
  const speakerChanged = currentSpeaker && currentSpeaker !== prevSpeaker;
  const colorIndex = currentSpeaker
    ? getSpeakerColorIndex(currentSpeaker, speakerMapRef.current)
    : 0;
  const borderColor = currentSpeaker
    ? SPEAKER_BORDER_COLORS[colorIndex % SPEAKER_BORDER_COLORS.length]
    : '';

  // ... existing text/streaming logic ...

  return (
    <motion.div key={...} ...>
      {/* Speaker label — only shown when speaker changes */}
      {speakerChanged && (
        <div className="mt-3 mb-1">
          <SpeakerBadge speaker={currentSpeaker!} colorIndex={colorIndex} />
        </div>
      )}
      <div className={`flex items-start gap-2 ${currentSpeaker ? `pl-3 border-l-2 ${borderColor}` : ''}`}>
        {/* ... existing timestamp + text rendering ... */}
      </div>
    </motion.div>
  );
})}
```

**4d.** Fallback: if `transcript.speaker` is `undefined`, render exactly as before (no border, no badge). The `currentSpeaker ? ... : ''` guards handle this.

### Step 5 — Update `VirtualizedTranscriptView.tsx` (meeting detail view)

This component renders saved transcripts with virtualization. It needs the same speaker grouping treatment.

**5a.** Import utilities:

```tsx
import { groupBySpeaker, SpeakerGroup } from '@/lib/speakerUtils';
import { getSpeakerColorIndex, SpeakerBadge, SPEAKER_BORDER_COLORS } from './shared/SpeakerBadge';
```

**5b.** Compute groups from the transcript list (memoized):

```tsx
const speakerGroups = useMemo(() => groupBySpeaker(transcripts), [transcripts]);
const speakerMap = useMemo(() => {
  const map = new Map<string, number>();
  speakerGroups.forEach(g => {
    if (g.speaker) getSpeakerColorIndex(g.speaker, map);
  });
  return map;
}, [speakerGroups]);
```

**5c.** Render groups instead of flat segments:

```tsx
{speakerGroups.map((group, groupIndex) => {
  const colorIndex = group.speaker
    ? getSpeakerColorIndex(group.speaker, speakerMap)
    : 0;
  const borderColor = group.speaker
    ? SPEAKER_BORDER_COLORS[colorIndex % SPEAKER_BORDER_COLORS.length]
    : '';

  return (
    <div key={`group-${groupIndex}`} className="mb-4">
      {/* Speaker header — only when speaker data exists */}
      {group.speaker && (
        <SpeakerBadge speaker={group.speaker} colorIndex={colorIndex} />
      )}
      <div className={group.speaker ? `pl-3 border-l-2 ${borderColor}` : ''}>
        {group.segments.map((segment, segIndex) => (
          <div key={segment.id || segIndex} className="mb-2">
            {/* ... existing segment rendering (timestamp + text) ... */}
          </div>
        ))}
      </div>
    </div>
  );
})}
```

**5d.** Fallback: groups with `speaker === undefined` render without border/badge, identical to current behavior.

### Step 6 — Check `MeetingDetails` components

Look inside `frontend/src/components/MeetingDetails/` for any additional transcript rendering. If found, apply the same grouping pattern from step 5. If it delegates to `VirtualizedTranscriptView`, no change needed.

### Step 7 — Add "Diarize microphone" toggle to settings

In `frontend/src/components/PreferenceSettings.tsx` (or wherever recording preferences are shown):

**7a.** Add state:

```tsx
const [diarizeMic, setDiarizeMic] = useState(false);

useEffect(() => {
  invoke<boolean>('api_get_diarize_microphone').then(setDiarizeMic).catch(console.error);
}, []);

const handleDiarizeMicChange = async (enabled: boolean) => {
  setDiarizeMic(enabled);
  await invoke('api_set_diarize_microphone', { enabled });
};
```

**7b.** Add the toggle UI (use the existing Switch/Toggle component pattern in the codebase):

```tsx
<div className="flex items-center justify-between py-3">
  <div>
    <p className="text-sm font-medium">Diarize microphone</p>
    <p className="text-xs text-gray-500 mt-0.5">
      Enable if multiple people share the same microphone (e.g. conference room).
      Disabled by default for solo usage.
    </p>
  </div>
  <Switch
    checked={diarizeMic}
    onCheckedChange={handleDiarizeMicChange}
  />
</div>
```

Place it in the "Recording" or "Transcription" section of settings, near other audio-related toggles.

### Step 8 — Verify rendering with and without speaker data

Manual test checklist:
- Old meeting (no speaker data): renders identically to before — no borders, no badges
- New meeting with `"Me"` / `"S1"` labels: shows "You" / "S1" badges with colored left borders
- Speaker changes mid-meeting: new badge appears at each speaker transition
- Single speaker throughout: one badge at the top, continuous border
- `diarize_microphone` toggle: persists across app restarts

---

## Done When

- `Transcript` type has `speaker?: string`
- `SpeakerBadge` component and `getSpeakerColorIndex` utility exist
- `groupBySpeaker` utility exists in `src/lib/speakerUtils.ts`
- `TranscriptView` shows speaker badges and colored borders for live transcription
- `VirtualizedTranscriptView` groups saved segments by speaker
- Old transcripts without speaker data render unchanged
- "Diarize microphone" toggle in settings persists via `api_set_diarize_microphone`
- No TypeScript errors (`tsc --noEmit` passes)
