# Task 6.1: Speaker Change Detection (Energy-Based Heuristic)

status: pending
epic: task-diarization-6.0.md
depends_on: none

## What

Implement a basic speaker change detector that identifies when a different person starts talking, using audio energy patterns and silence gaps. This is the cross-platform fallback — used on non-macOS and on macOS when speech-swift is not installed.

## Where

- `frontend/src-tauri/src/diarization/mod.rs` — module root + provider trait
- `frontend/src-tauri/src/diarization/energy_detector.rs` — heuristic implementation
- `frontend/src-tauri/src/database/models.rs` — add `speaker` field to `Transcript`
- `frontend/src-tauri/src/database/repositories/transcript.rs` — update INSERT to include `speaker`
- `frontend/src-tauri/src/api/api.rs` — add `speaker` to `TranscriptSegment` and `MeetingTranscript`
- `frontend/src-tauri/migrations/` — new migration for `diarize_microphone` setting
- `frontend/src-tauri/src/lib.rs` — register module

## George Reference

- `GeorgeApp/George/Services/DiarizationService.swift` — mic audio is labeled "Me" directly; only system audio is diarized. This is the key architecture choice: don't burn compute diarizing the mic stream.
- Speaker labels: `S1`, `S2`, ... (not "Speaker 1"). `nextDisplayIndex: Int = 1` increments per new speaker.
- `sessionDisplayNames: [String]` — per-session list starting with `["S1"]`.

## Key insight for Meetily's v1

Default: mic = `"Me"`, system audio diarized → `S1`, `S2`, ...

When **"Diarize microphone"** setting is enabled (off by default): both streams are diarized independently. Mic → `P1`, `P2`, ... (in-room), system → `S1`, `S2`, ... (remote). Streams diarized independently then merged by timestamp.

---

## Step-by-step implementation

### Step 1 — Create the `diarization` module skeleton

Create two files:

**`frontend/src-tauri/src/diarization/mod.rs`**

```rust
pub mod energy_detector;

pub use energy_detector::SpeakerChangeDetector;

/// A single speaker-attributed time range.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SpeakerSegment {
    pub speaker_label: String, // "Me", "S1", "S2", "P1", "P2", ...
    pub start_time: f64,       // seconds from recording start
    pub end_time: f64,
}

/// Trait implemented by all diarization backends.
/// Called after transcription produces segments; returns speaker labels.
pub trait DiarizationProvider: Send + Sync {
    /// Given a list of (start_time, end_time, source) tuples from the transcription
    /// pipeline, return a speaker label for each one.
    /// `source` is "mic" or "system".
    fn assign_speakers(
        &mut self,
        segments: &[(f64, f64, &str)], // (start, end, source)
        diarize_mic: bool,
    ) -> Vec<String>; // one label per input segment, same order
}
```

**`frontend/src-tauri/src/diarization/energy_detector.rs`**

```rust
use super::DiarizationProvider;

/// Energy/silence-gap heuristic speaker change detector.
/// Used on all platforms as the baseline; replaced by SpeechSwiftProvider on macOS (task 6.4).
pub struct SpeakerChangeDetector {
    /// Minimum silence gap (seconds) between segments to consider a speaker change.
    silence_gap_threshold: f64,
    /// Per-stream speaker counters (reset per recording session).
    system_speaker_index: u32, // 1 → "S1", 2 → "S2", ...
    mic_speaker_index: u32,    // 1 → "P1", 2 → "P2", ...
    /// Last seen end time per stream, to detect gaps.
    last_system_end: Option<f64>,
    last_mic_end: Option<f64>,
    /// Current speaker index per stream.
    current_system_speaker: u32,
    current_mic_speaker: u32,
}

impl SpeakerChangeDetector {
    pub fn new() -> Self {
        Self {
            silence_gap_threshold: 0.5, // 500ms gap → possible speaker change
            system_speaker_index: 1,
            mic_speaker_index: 1,
            last_system_end: None,
            last_mic_end: None,
            current_system_speaker: 1,
            current_mic_speaker: 1,
        }
    }

    /// Reset all state for a new recording session.
    pub fn reset(&mut self) {
        *self = Self::new();
    }
}

impl DiarizationProvider for SpeakerChangeDetector {
    fn assign_speakers(
        &mut self,
        segments: &[(f64, f64, &str)],
        diarize_mic: bool,
    ) -> Vec<String> {
        segments
            .iter()
            .map(|(start, end, source)| {
                match *source {
                    "mic" => {
                        if !diarize_mic {
                            "Me".to_string()
                        } else {
                            // Check for gap → new speaker
                            if let Some(last_end) = self.last_mic_end {
                                if start - last_end > self.silence_gap_threshold {
                                    self.mic_speaker_index += 1;
                                    self.current_mic_speaker = self.mic_speaker_index;
                                }
                            }
                            self.last_mic_end = Some(*end);
                            format!("P{}", self.current_mic_speaker)
                        }
                    }
                    _ => {
                        // "system" or anything else → S1, S2, ...
                        if let Some(last_end) = self.last_system_end {
                            if start - last_end > self.silence_gap_threshold {
                                self.system_speaker_index += 1;
                                self.current_system_speaker = self.system_speaker_index;
                            }
                        }
                        self.last_system_end = Some(*end);
                        format!("S{}", self.current_system_speaker)
                    }
                }
            })
            .collect()
    }
}
```

### Step 2 — Register the module in `lib.rs`

In `frontend/src-tauri/src/lib.rs`, add:

```rust
pub mod diarization;
```

Place it alongside the other `pub mod` declarations (e.g., near `pub mod audio`).

### Step 3 — Add `speaker` field to `Transcript` model

In `frontend/src-tauri/src/database/models.rs`, update the `Transcript` struct:

```rust
#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct Transcript {
    pub id: String,
    pub meeting_id: String,
    pub transcript: String,
    pub timestamp: String,
    pub summary: Option<String>,
    pub action_items: Option<String>,
    pub key_points: Option<String>,
    pub audio_start_time: Option<f64>,
    pub audio_end_time: Option<f64>,
    pub duration: Option<f64>,
    pub speaker: Option<String>,  // ← ADD THIS: "Me", "S1", "S2", etc.
}
```

The column already exists in the DB (migration `20251110000001_add_speaker_field.sql`). This just adds the Rust field to match.

### Step 4 — Add `speaker` to `TranscriptSegment` and `MeetingTranscript` in `api.rs`

In `frontend/src-tauri/src/api/api.rs`:

```rust
#[derive(Debug, Serialize, Deserialize)]
pub struct TranscriptSegment {
    pub id: String,
    pub text: String,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_start_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_end_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,  // ← ADD THIS
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MeetingTranscript {
    pub id: String,
    pub text: String,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_start_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_end_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,  // ← ADD THIS
}
```

### Step 5 — Update `TranscriptsRepository::save_transcript` to persist `speaker`

In `frontend/src-tauri/src/database/repositories/transcript.rs`, update the INSERT query:

```rust
let result = sqlx::query(
    "INSERT INTO transcripts (id, meeting_id, transcript, timestamp, audio_start_time, audio_end_time, duration, speaker)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
)
.bind(&transcript_id)
.bind(&meeting_id)
.bind(&segment.text)
.bind(&segment.timestamp)
.bind(segment.audio_start_time)
.bind(segment.audio_end_time)
.bind(segment.duration)
.bind(&segment.speaker)   // ← ADD THIS
.execute(&mut *transaction)
.await;
```

Also update the `api_get_meeting_transcripts` mapping in `api.rs` to pass through the `speaker` field:

```rust
let meeting_transcripts = transcripts
    .into_iter()
    .map(|t| MeetingTranscript {
        id: t.id,
        text: t.transcript,
        timestamp: t.timestamp,
        audio_start_time: t.audio_start_time,
        audio_end_time: t.audio_end_time,
        duration: t.duration,
        speaker: t.speaker,  // ← ADD THIS
    })
    .collect::<Vec<_>>();
```

### Step 6 — Add `diarize_microphone` setting migration

Create `frontend/src-tauri/migrations/20260101000000_add_diarize_microphone.sql`:

```sql
-- Add diarize_microphone setting for multi-speaker room mode
-- Default 0 (off): mic segments labeled "Me", system audio diarized to S1/S2/...
-- When 1 (on): mic segments diarized to P1/P2/... (in-room), system to S1/S2/... (remote)
ALTER TABLE settings ADD COLUMN diarize_microphone INTEGER NOT NULL DEFAULT 0;
```

### Step 7 — Add `diarize_microphone` to the `Setting` model

In `frontend/src-tauri/src/database/models.rs`, add to `Setting`. Match the naming convention of the other fields (camelCase rename attributes):

```rust
#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct Setting {
    // ... existing fields ...
    #[sqlx(rename = "diarize_microphone")]
    #[serde(rename = "diarizeMicrophone")]
    pub diarize_microphone: bool,
}
```

Wait — looking at the existing fields, they use camelCase for the serde rename but snake_case for the sqlx rename. The column is `diarize_microphone` (snake_case). Use:

```rust
    #[sqlx(rename = "diarize_microphone")]
    #[serde(rename = "diarizeMicrophone")]
    pub diarize_microphone: bool,
```

SQLite `ALTER TABLE ADD COLUMN ... DEFAULT 0` handles existing rows at the DB level. The `bool` type maps to SQLite `INTEGER` via sqlx automatically.

### Step 8 — Add `get_diarize_microphone` / `set_diarize_microphone` to `SettingsRepository`

In `frontend/src-tauri/src/database/repositories/setting.rs`, add:

```rust
pub async fn get_diarize_microphone(pool: &SqlitePool) -> Result<bool, SqlxError> {
    let row: Option<(i64,)> = sqlx::query_as(
        "SELECT diarize_microphone FROM settings LIMIT 1"
    )
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(v,)| v != 0).unwrap_or(false))
}

pub async fn set_diarize_microphone(pool: &SqlitePool, enabled: bool) -> Result<(), SqlxError> {
    sqlx::query("UPDATE settings SET diarize_microphone = ?")
        .bind(enabled as i64)
        .execute(pool)
        .await?;
    Ok(())
}
```

### Step 9 — Expose Tauri commands for the setting

In `frontend/src-tauri/src/api/api.rs` (or `commands.rs`), add:

```rust
#[tauri::command]
pub async fn api_get_diarize_microphone(
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    SettingsRepository::get_diarize_microphone(state.db_manager.pool())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn api_set_diarize_microphone(
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    SettingsRepository::set_diarize_microphone(state.db_manager.pool(), enabled)
        .await
        .map_err(|e| e.to_string())
}
```

Register both in `lib.rs` `invoke_handler`.

### Step 10 — Verify with `cargo check`

```bash
cd frontend/src-tauri
cargo check
```

Fix any type mismatches. The `diarization` module itself has no external dependencies — pure Rust.

---

## Done When

- `frontend/src-tauri/src/diarization/` exists with `mod.rs` and `energy_detector.rs`
- `DiarizationProvider` trait and `SpeakerChangeDetector` struct compile
- `Transcript` model has `speaker: Option<String>`
- `TranscriptSegment` and `MeetingTranscript` in `api.rs` have `speaker: Option<String>`
- `TranscriptsRepository::save_transcript` persists the `speaker` field
- `diarize_microphone` migration created and `Setting` model updated
- `api_get_diarize_microphone` / `api_set_diarize_microphone` commands registered
- `cargo check` passes
