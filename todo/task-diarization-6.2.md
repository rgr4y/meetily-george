# Task 6.2: Store Speaker Labels + Update Transcript Pipeline

status: pending
epic: task-diarization-6.0.md
depends_on: task-diarization-6.1.md

## What

Wire the `SpeakerChangeDetector` from 6.1 into the live transcription pipeline and into the retranscription/import paths. Every new transcript segment gets a speaker label before it's saved to the DB. Add a Tauri command to retroactively re-run diarization on an existing meeting.

## Where

- `frontend/src-tauri/src/audio/transcription/worker.rs` — `TranscriptUpdate` struct + emission
- `frontend/src-tauri/src/audio/recording_commands.rs` — where `transcript-update` events are received and saved to DB
- `frontend/src-tauri/src/audio/retranscription.rs` — retranscription path
- `frontend/src-tauri/src/audio/import.rs` — import path
- `frontend/src-tauri/src/api/api.rs` — new `api_run_diarization` command
- `frontend/src-tauri/src/lib.rs` — register command + module-level `SpeakerChangeDetector` instance

## Key architecture note

The transcription worker (`worker.rs`) emits `transcript-update` events. `recording_commands.rs` listens to those events and saves segments into `RecordingSaver::transcript_segments` (in memory). The final DB write happens at recording stop via `api_save_transcript`. The speaker label must be assigned in the `transcript-update` listener in `recording_commands.rs`, before the segment is pushed into `transcript_segments`.

**Important finding about `source`:** `AudioChunk` (defined in `frontend/src-tauri/src/audio/recording_state.rs`) already has `device_type: DeviceType` (enum `Microphone` / `System`). However, the `AudioPipeline` in `pipeline.rs` **mixes mic + system audio before transcription** and always tags transcription chunks as `DeviceType::Microphone`. There is no per-stream transcription path. This means all transcribed audio is effectively "mixed" — we cannot distinguish mic vs system at the transcription level from `device_type` alone.

**Practical consequence for v1:** Since all transcription chunks come from mixed audio, treat all segments as `"system"` for diarization purposes (the heuristic will assign `S1`, `S2`, etc.). The `"Me"` label for mic-only segments is a future enhancement when per-stream transcription is added. Update `TranscriptUpdate.source` to `"mixed"` to be accurate, and in the detector treat `"mixed"` the same as `"system"`.

---

## Step-by-step implementation

### Step 1 — Update `source` field in `TranscriptUpdate` to be accurate

In `frontend/src-tauri/src/audio/transcription/worker.rs`, the `TranscriptUpdate` struct has `source: String` hardcoded to `"Audio"`. Change it to `"mixed"` to accurately reflect that the pipeline sends mixed audio:

```rust
let update = TranscriptUpdate {
    // ... existing fields ...
    source: "mixed".to_string(), // was "Audio" — pipeline mixes mic+system before transcription
    // ...
};
```

No changes to `AudioChunk` are needed. `AudioChunk` is defined in `frontend/src-tauri/src/audio/recording_state.rs` and already has `device_type: DeviceType`, but all transcription chunks are tagged `DeviceType::Microphone` by the pipeline regardless of source.

### Step 2 — Add `speaker` field to `TranscriptUpdate`

In `worker.rs`, add `speaker` to the struct (leave it `None` — filled in by `recording_commands.rs`):

```rust
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TranscriptUpdate {
    pub text: String,
    pub timestamp: String,
    pub source: String,       // "mixed" (pipeline mixes mic+system before transcription)
    pub sequence_id: u64,
    pub chunk_start_time: f64,
    pub is_partial: bool,
    pub confidence: f32,
    pub audio_start_time: f64,
    pub audio_end_time: f64,
    pub duration: f64,
    pub is_refinement: bool,
    pub speaker: Option<String>, // ← ADD: filled in by recording_commands.rs listener
}
```

Also update the `TranscriptUpdate` type in `frontend/src/types/index.ts`:

```typescript
export interface TranscriptUpdate {
  // ... existing fields ...
  speaker?: string; // "Me", "S1", "S2", etc.
}
```

### Step 3 — Add `SpeakerChangeDetector` to the global recording state

`RecordingState` (in `recording_state.rs`) uses `Arc<Self>` with interior mutability via `Mutex` fields — it cannot hold a `SpeakerChangeDetector` directly without adding a new `Mutex` field. The simplest approach is a module-level static in `recording_commands.rs`, matching the pattern already used for `RECORDING_MANAGER` and `TRANSCRIPTION_TASK`.

In `frontend/src-tauri/src/audio/recording_commands.rs`, add alongside the other statics:

```rust
use crate::diarization::energy_detector::SpeakerChangeDetector;

// Per-session speaker detector — reset at recording start, used in transcript-update listener
static SPEAKER_DETECTOR: Mutex<Option<SpeakerChangeDetector>> = Mutex::new(None);
// Cache diarize_mic setting for the session (read once at start, avoid per-segment DB queries)
static SESSION_DIARIZE_MIC: AtomicBool = AtomicBool::new(false);
```

Add `use std::sync::atomic::AtomicBool;` if not already imported (it's already used for `IS_RECORDING`).

**3b.** At recording start (in `start_recording_with_meeting_name`, just before `IS_RECORDING.store(true, ...)`), initialize the detector and read the setting:

```rust
// Initialize speaker detector for this session
{
    let mut detector = SPEAKER_DETECTOR.lock().unwrap();
    *detector = Some(SpeakerChangeDetector::new());
}

// Read diarize_microphone setting once for the session
// Use app state to get the pool — same pattern as other DB reads in this file
let diarize_mic = {
    use crate::database::repositories::setting::SettingsRepository;
    let state: tauri::State<'_, crate::state::AppState> = app.state();
    SettingsRepository::get_diarize_microphone(state.db_manager.pool())
        .await
        .unwrap_or(false)
};
SESSION_DIARIZE_MIC.store(diarize_mic, Ordering::SeqCst);
```

Do the same in `start_recording_with_devices_and_meeting` (the other recording entry point).

### Step 4 — Assign speaker labels in the `transcript-update` listener in `recording_commands.rs`

The `transcript-update` listener is registered in both `start_recording_with_meeting_name` and `start_recording_with_devices_and_meeting`. It currently creates a `recording_saver::TranscriptSegment` and calls `manager.add_transcript_segment(segment)`.

**4a.** First, add `speaker` to `recording_saver::TranscriptSegment` in `frontend/src-tauri/src/audio/recording_saver.rs`:

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptSegment {
    pub id: String,
    pub text: String,
    pub audio_start_time: f64,
    pub audio_end_time: f64,
    pub duration: f64,
    pub display_time: String,
    pub confidence: f32,
    pub sequence_id: u64,
    pub speaker: Option<String>,  // ← ADD
}
```

**4b.** Update the listener body in **both** `start_recording_with_meeting_name` and `start_recording_with_devices_and_meeting` (they have identical listener code — update both):

```rust
let listener_id = app.listen("transcript-update", move |event: tauri::Event| {
    if let Ok(update) = serde_json::from_str::<TranscriptUpdate>(event.payload()) {
        // Assign speaker label using the session detector
        let speaker_label = {
            let mut detector_guard = SPEAKER_DETECTOR.lock().unwrap();
            if let Some(ref mut detector) = *detector_guard {
                let diarize_mic = SESSION_DIARIZE_MIC.load(Ordering::SeqCst);
                // All transcription chunks are mixed audio — treat as "mixed" (→ S1/S2/...)
                let labels = detector.assign_speakers(
                    &[(update.audio_start_time, update.audio_end_time, "mixed")],
                    diarize_mic,
                );
                labels.into_iter().next()
            } else {
                None
            }
        };

        let segment = crate::audio::recording_saver::TranscriptSegment {
            id: format!("seg_{}", update.sequence_id),
            text: update.text.clone(),
            audio_start_time: update.audio_start_time,
            audio_end_time: update.audio_end_time,
            duration: update.duration,
            display_time: update.timestamp.clone(),
            confidence: update.confidence,
            sequence_id: update.sequence_id,
            speaker: speaker_label,  // ← ADD
        };

        if let Ok(manager_guard) = RECORDING_MANAGER.lock() {
            if let Some(manager) = manager_guard.as_ref() {
                manager.add_transcript_segment(segment);
            }
        }
    }
});
```

**4c.** Update `SpeakerChangeDetector::assign_speakers` in `energy_detector.rs` to handle `"mixed"` source — treat it the same as `"system"` (assigns `S1`, `S2`, ...):

```rust
_ => {
    // "system", "mixed", or anything else → S1, S2, ...
    // ...existing system logic...
}
```

The `_` wildcard already covers this — no change needed if the match arm already uses `_`.

### Step 5 — Propagate `speaker` from `recording_saver::TranscriptSegment` to the DB

The final DB write happens at recording stop. Find where `manager.get_transcript_segments()` is called and `api_save_transcript` is invoked. The segments need to be converted to `api::TranscriptSegment` (which already has `speaker: Option<String>` from task 6.1).

Search for `get_transcript_segments` in `recording_commands.rs` or `recording_saver.rs` — this is where the in-memory segments are serialized for the DB save. Ensure the `speaker` field is passed through in that conversion.

If the conversion goes through `serde_json::to_value` / `serde_json::from_value`, it will flow automatically once both structs have the `speaker` field. Verify this works by checking the JSON round-trip.

### Step 6 — Update retranscription path

In `frontend/src-tauri/src/audio/retranscription.rs`, after transcription produces segments, run them through a fresh `SpeakerChangeDetector`:

```rust
use crate::diarization::energy_detector::SpeakerChangeDetector;
use crate::database::repositories::setting::SettingsRepository;

// After transcription produces segments:
let diarize_mic = SettingsRepository::get_diarize_microphone(pool).await.unwrap_or(false);
let mut detector = SpeakerChangeDetector::new();

let segment_tuples: Vec<(f64, f64, &str)> = segments
    .iter()
    .map(|s| (
        s.audio_start_time.unwrap_or(0.0),
        s.audio_end_time.unwrap_or(0.0),
        "system", // retranscription is always system audio
    ))
    .collect();

let labels = detector.assign_speakers(&segment_tuples, diarize_mic);

for (segment, label) in segments.iter_mut().zip(labels.iter()) {
    segment.speaker = Some(label.clone());
}
```

### Step 7 — Update import path

Same pattern as step 6, applied in `frontend/src-tauri/src/audio/import.rs`. Imported audio is treated as system audio (`source = "system"`).

### Step 8 — Add `api_run_diarization` command (retroactive re-labeling)

In `frontend/src-tauri/src/api/api.rs`, add:

```rust
/// Re-run speaker diarization on all transcript segments for an existing meeting.
/// Uses the energy-based heuristic (task 6.1). On macOS with speech-swift installed,
/// task 6.4 will upgrade this to use Sortformer.
#[tauri::command]
pub async fn api_run_diarization(
    state: tauri::State<'_, AppState>,
    meeting_id: String,
) -> Result<serde_json::Value, String> {
    use crate::diarization::energy_detector::SpeakerChangeDetector;
    use crate::database::repositories::setting::SettingsRepository;

    let pool = state.db_manager.pool();

    // Fetch all segments for this meeting, ordered by audio_start_time
    let segments = sqlx::query_as::<_, crate::database::models::Transcript>(
        "SELECT * FROM transcripts WHERE meeting_id = ? ORDER BY audio_start_time ASC, timestamp ASC"
    )
    .bind(&meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    if segments.is_empty() {
        return Ok(serde_json::json!({ "updated": 0 }));
    }

    let diarize_mic = SettingsRepository::get_diarize_microphone(pool)
        .await
        .unwrap_or(false);

    let mut detector = SpeakerChangeDetector::new();

    // Build input tuples — existing segments have no source field in DB,
    // so treat all as "system" (conservative default)
    let tuples: Vec<(f64, f64, &str)> = segments
        .iter()
        .map(|s| (
            s.audio_start_time.unwrap_or(0.0),
            s.audio_end_time.unwrap_or(0.0),
            "system",
        ))
        .collect();

    let labels = detector.assign_speakers(&tuples, diarize_mic);

    // Update each segment's speaker field
    let mut updated = 0usize;
    for (segment, label) in segments.iter().zip(labels.iter()) {
        sqlx::query("UPDATE transcripts SET speaker = ? WHERE id = ?")
            .bind(label)
            .bind(&segment.id)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
        updated += 1;
    }

    Ok(serde_json::json!({ "updated": updated }))
}
```

Register in `lib.rs` `invoke_handler`.

### Step 9 — Verify with `cargo check`

```bash
cd frontend/src-tauri
cargo check
```

Common issues to watch for:
- `SpeakerChangeDetector` needs to be `Send + Sync` if held in `Arc<Mutex<...>>` — it is, since it's pure data.
- `AudioChunk.source` may not exist yet — add it and update all construction sites.
- The `diarize_mic` cache in `RecordingState` needs to be populated at recording start.

---

## Done When

- `TranscriptUpdate` has `source: String` set to `"mic"` or `"system"` (not `"Audio"`)
- `TranscriptUpdate` has `speaker: Option<String>` field
- `RecordingState` holds a `SpeakerChangeDetector` that resets per session
- Speaker labels are assigned and persisted for every new transcript segment
- Retranscription and import paths also assign speaker labels
- `api_run_diarization` command works and updates existing meeting segments
- `cargo check` passes
