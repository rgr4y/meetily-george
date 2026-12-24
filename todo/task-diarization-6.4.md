# Task 6.4: speech-swift Sidecar Integration (Sortformer + VAD on Apple Silicon)

status: pending
epic: task-diarization-6.0.md
depends_on: task-diarization-6.2.md

## What

Replace the energy-based heuristic (6.1) on macOS with proper neural diarization via the **speech-swift CLI** (`audio diarize --engine sortformer`). Adds VAD pre-filtering and cross-session speaker identity via embeddings. On non-macOS or when the binary is absent, falls back cleanly to the 6.1 heuristic.

## Where

- `frontend/src-tauri/src/diarization/speech_swift_provider.rs` — new provider
- `frontend/src-tauri/src/diarization/mod.rs` — provider dispatch + availability check
- `frontend/src-tauri/src/diarization/speaker_profiles.rs` — cross-session identity
- `frontend/src-tauri/src/database/setup.rs` — create `speaker_profiles` table
- `frontend/src-tauri/migrations/` — new migration for `speaker_profiles`
- `frontend/src-tauri/src/audio/recording_commands.rs` — swap provider based on availability
- `frontend/src-tauri/src/state.rs` — add `speech_swift_available: bool` to `AppState`
- `frontend/src-tauri/src/lib.rs` — detect binary at startup

## George Reference

- `GeorgeApp/George/Services/DiarizationService.swift` — timer-based pipeline, sliding window, `sessionDisplayNames`, `sessionIsOwner`, cross-session persistence via cosine similarity.
- speech-swift is george's inference layer, open-sourced. Same Sortformer + WeSpeaker stack.
- `speaker_profiles` SQLite table: `label`, `display_name`, `embedding` (BLOB, 256-dim Float32 LE), `is_owner`, `created_at`.
- Cosine similarity threshold: 0.7 for speaker re-identification.

## speech-swift CLI interface

```bash
# Install (Apple Silicon only)
brew tap soniqo/speech && brew install speech
# Binary: /opt/homebrew/bin/audio

# Diarize a WAV file — Sortformer (CoreML, Neural Engine)
audio diarize meeting.wav --engine sortformer --json
# → [{"speakerId": "S1", "startTime": 0.0, "endTime": 3.2}, ...]

# VAD pre-filter
audio vad meeting.wav --json
# → [{"startTime": 0.1, "endTime": 2.8}, ...]

# Speaker embedding (WeSpeaker ResNet34, 256-dim)
audio embed-speaker segment.wav --json
# → {"embedding": [0.12, -0.34, ...]}
```

---

## Step-by-step implementation

### Step 1 — Detect speech-swift availability at startup

**1a.** In `frontend/src-tauri/src/state.rs`, add the availability flag:

```rust
pub struct AppState {
    pub db_manager: DatabaseManager,
    pub speech_swift_available: bool, // ← ADD
}
```

**1b.** In `frontend/src-tauri/src/lib.rs`, during app setup (before `manage()`), detect the binary:

```rust
#[cfg(target_os = "macos")]
let speech_swift_available = {
    // Check standard Homebrew path first, then PATH
    let homebrew_path = std::path::Path::new("/opt/homebrew/bin/audio");
    if homebrew_path.exists() {
        true
    } else {
        std::process::Command::new("which")
            .arg("audio")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
};

#[cfg(not(target_os = "macos"))]
let speech_swift_available = false;

log::info!("speech-swift available: {}", speech_swift_available);
```

**1c.** Pass `speech_swift_available` into `AppState` and `.manage()` it.

### Step 2 — Add `SpeechSwiftProvider` (macOS only)

Create `frontend/src-tauri/src/diarization/speech_swift_provider.rs`:

```rust
#![cfg(target_os = "macos")]

use super::{DiarizationProvider, SpeakerSegment};
use std::path::{Path, PathBuf};

/// JSON types matching speech-swift CLI output
#[derive(serde::Deserialize)]
struct SsDiarizeSegment {
    #[serde(rename = "speakerId")]
    speaker_id: String,
    #[serde(rename = "startTime")]
    start_time: f64,
    #[serde(rename = "endTime")]
    end_time: f64,
}

#[derive(serde::Deserialize)]
struct SsVadSegment {
    #[serde(rename = "startTime")]
    start_time: f64,
    #[serde(rename = "endTime")]
    end_time: f64,
}

#[derive(serde::Deserialize)]
struct SsEmbedding {
    embedding: Vec<f32>,
}

pub struct SpeechSwiftProvider {
    binary_path: PathBuf,
    profiles: super::speaker_profiles::SpeakerProfiles,
}

impl SpeechSwiftProvider {
    pub fn new(binary_path: PathBuf, profiles: super::speaker_profiles::SpeakerProfiles) -> Self {
        Self { binary_path, profiles }
    }

    /// Run VAD on a WAV file, return speech segments (start, end) in seconds.
    pub fn run_vad(&self, wav_path: &Path) -> Result<Vec<(f64, f64)>, String> {
        let output = std::process::Command::new(&self.binary_path)
            .args(["vad", wav_path.to_str().unwrap(), "--json"])
            .output()
            .map_err(|e| format!("Failed to run audio vad: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("audio vad failed: {}", stderr));
        }

        let segments: Vec<SsVadSegment> = serde_json::from_slice(&output.stdout)
            .map_err(|e| format!("Failed to parse vad output: {}", e))?;

        Ok(segments.into_iter().map(|s| (s.start_time, s.end_time)).collect())
    }

    /// Run Sortformer diarization on a WAV file.
    /// Returns (speaker_label, start_time, end_time) tuples.
    pub fn run_diarize(&self, wav_path: &Path) -> Result<Vec<(String, f64, f64)>, String> {
        let output = std::process::Command::new(&self.binary_path)
            .args(["diarize", wav_path.to_str().unwrap(), "--engine", "sortformer", "--json"])
            .output()
            .map_err(|e| format!("Failed to run audio diarize: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("audio diarize failed: {}", stderr));
        }

        let segments: Vec<SsDiarizeSegment> = serde_json::from_slice(&output.stdout)
            .map_err(|e| format!("Failed to parse diarize output: {}", e))?;

        Ok(segments.into_iter().map(|s| (s.speaker_id, s.start_time, s.end_time)).collect())
    }

    /// Extract a 256-dim speaker embedding from a WAV segment.
    pub fn embed_speaker(&self, wav_path: &Path) -> Result<Vec<f32>, String> {
        let output = std::process::Command::new(&self.binary_path)
            .args(["embed-speaker", wav_path.to_str().unwrap(), "--json"])
            .output()
            .map_err(|e| format!("Failed to run audio embed-speaker: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("audio embed-speaker failed: {}", stderr));
        }

        let result: SsEmbedding = serde_json::from_slice(&output.stdout)
            .map_err(|e| format!("Failed to parse embedding output: {}", e))?;

        Ok(result.embedding)
    }

    /// Diarize a WAV file with VAD pre-filtering.
    /// Returns speaker labels mapped to the input (start, end, source) tuples.
    pub fn diarize_with_vad(
        &mut self,
        wav_path: &Path,
        input_segments: &[(f64, f64, &str)],
        diarize_mic: bool,
    ) -> Vec<String> {
        // Run diarization on the full WAV
        let diarize_result = match self.run_diarize(wav_path) {
            Ok(r) => r,
            Err(e) => {
                log::warn!("Sortformer diarization failed, falling back to heuristic: {}", e);
                return self.fallback_labels(input_segments, diarize_mic);
            }
        };

        // Map each input segment to the diarization result by time overlap
        input_segments.iter().map(|(start, end, source)| {
            if *source == "mic" && !diarize_mic {
                return "Me".to_string();
            }

            // Find the diarization segment with the most overlap
            let best = diarize_result.iter().max_by_key(|(_, ds, de)| {
                let overlap_start = start.max(ds);
                let overlap_end = end.min(de);
                let overlap = (overlap_end - overlap_start).max(0.0);
                (overlap * 1000.0) as i64
            });

            match best {
                Some((speaker_id, _, _)) => {
                    // Map speech-swift's session-local S1/S2 to cross-session labels
                    // via embedding similarity (handled by SpeakerProfiles)
                    // For now, use the session label directly; cross-session mapping
                    // is done in the background timer task (step 6)
                    speaker_id.clone()
                }
                None => "S1".to_string(),
            }
        }).collect()
    }

    fn fallback_labels(&self, segments: &[(f64, f64, &str)], diarize_mic: bool) -> Vec<String> {
        // Delegate to energy heuristic
        let mut fallback = super::energy_detector::SpeakerChangeDetector::new();
        fallback.assign_speakers(segments, diarize_mic)
    }
}
```

### Step 3 — Create `speaker_profiles.rs` for cross-session identity

Create `frontend/src-tauri/src/diarization/speaker_profiles.rs`:

```rust
use sqlx::SqlitePool;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct SpeakerProfile {
    pub id: i64,
    pub label: String,        // "S1", "S2", ...
    pub display_name: String, // user-editable
    pub embedding: Vec<u8>,   // 256 × f32 as little-endian bytes
    pub is_owner: bool,
    pub created_at: String,
}

pub struct SpeakerProfiles {
    pool: SqlitePool,
}

impl SpeakerProfiles {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// Find the best matching profile for an embedding (cosine similarity ≥ 0.7).
    /// Returns the profile's label if found, or None if this is a new speaker.
    pub async fn find_match(&self, embedding: &[f32]) -> Option<String> {
        let profiles = sqlx::query_as::<_, SpeakerProfile>(
            "SELECT * FROM speaker_profiles"
        )
        .fetch_all(&self.pool)
        .await
        .ok()?;

        profiles.into_iter()
            .filter_map(|p| {
                let stored = bytes_to_f32(&p.embedding);
                let sim = cosine_similarity(embedding, &stored);
                if sim >= 0.7 { Some((p.label, sim)) } else { None }
            })
            .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
            .map(|(label, _)| label)
    }

    /// Insert a new speaker profile.
    pub async fn insert(&self, label: &str, display_name: &str, embedding: &[f32], is_owner: bool) {
        let bytes = f32_to_bytes(embedding);
        let now = chrono::Utc::now().to_rfc3339();
        let _ = sqlx::query(
            "INSERT INTO speaker_profiles (label, display_name, embedding, is_owner, created_at)
             VALUES (?, ?, ?, ?, ?)"
        )
        .bind(label)
        .bind(display_name)
        .bind(&bytes)
        .bind(is_owner as i64)
        .bind(&now)
        .execute(&self.pool)
        .await;
    }

    /// Count existing profiles to determine next label index.
    pub async fn next_label(&self) -> String {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM speaker_profiles")
            .fetch_one(&self.pool)
            .await
            .unwrap_or(0);
        format!("S{}", count + 1)
    }
}

fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() { return 0.0; }
    let dot: f32 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
    let norm_a: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let norm_b: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm_a == 0.0 || norm_b == 0.0 { return 0.0; }
    dot / (norm_a * norm_b)
}

fn f32_to_bytes(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|f| f.to_le_bytes()).collect()
}

fn bytes_to_f32(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}
```

### Step 4 — Add `speaker_profiles` migration

Create `frontend/src-tauri/migrations/20260102000000_add_speaker_profiles.sql`:

```sql
-- Speaker profiles for cross-session speaker identity persistence.
-- Matches George's speaker_profiles schema.
-- embedding: 256-dim Float32 stored as little-endian bytes (1024 bytes total).
CREATE TABLE IF NOT EXISTS speaker_profiles (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    label        TEXT    NOT NULL,           -- "S1", "S2", ...
    display_name TEXT    NOT NULL,           -- user-editable friendly name
    embedding    BLOB    NOT NULL,           -- 256 × f32 LE bytes
    is_owner     INTEGER NOT NULL DEFAULT 0, -- 1 if this is the local user
    created_at   TEXT    NOT NULL
);
```

### Step 5 — Update `diarization/mod.rs` for provider dispatch

Update `frontend/src-tauri/src/diarization/mod.rs`:

```rust
pub mod energy_detector;
pub mod speaker_profiles;

#[cfg(target_os = "macos")]
pub mod speech_swift_provider;

pub use energy_detector::SpeakerChangeDetector;
pub use speaker_profiles::SpeakerProfiles;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SpeakerSegment {
    pub speaker_label: String,
    pub start_time: f64,
    pub end_time: f64,
}

pub trait DiarizationProvider: Send + Sync {
    fn assign_speakers(
        &mut self,
        segments: &[(f64, f64, &str)],
        diarize_mic: bool,
    ) -> Vec<String>;
}

/// Select the best available provider at runtime.
/// On macOS with speech-swift installed → SpeechSwiftProvider.
/// Otherwise → SpeakerChangeDetector (energy heuristic).
pub fn make_provider(
    speech_swift_available: bool,
    #[cfg(target_os = "macos")] binary_path: std::path::PathBuf,
    #[cfg(target_os = "macos")] profiles: SpeakerProfiles,
) -> Box<dyn DiarizationProvider> {
    #[cfg(target_os = "macos")]
    if speech_swift_available {
        return Box::new(speech_swift_provider::SpeechSwiftProvider::new(binary_path, profiles));
    }
    let _ = speech_swift_available; // suppress unused warning on non-macOS
    Box::new(SpeakerChangeDetector::new())
}
```

### Step 6 — Background diarization at recording stop (simplified v1)

For v1, run diarization on the full recording WAV file at recording stop rather than a rolling window. This avoids the complexity of the timer task and is correct for typical meeting lengths.

The recording WAV is saved by `IncrementalAudioSaver` to the meeting folder. At recording stop, after the transcription task completes (step 7 in `recording_commands.rs` shutdown sequence), run diarization on the saved WAV and update the DB speaker fields.

Add a function in `frontend/src-tauri/src/diarization/speech_swift_provider.rs`:

```rust
/// Run diarization on a completed recording WAV and update transcript speaker fields in the DB.
/// Called once at recording stop. macOS only.
#[cfg(target_os = "macos")]
pub async fn diarize_recording(
    wav_path: &std::path::Path,
    meeting_id: &str,
    pool: &sqlx::SqlitePool,
    binary_path: &std::path::Path,
) -> Result<usize, String> {
    use crate::database::repositories::setting::SettingsRepository;

    let provider = SpeechSwiftProvider::new(
        binary_path.to_path_buf(),
        crate::diarization::speaker_profiles::SpeakerProfiles::new(pool.clone()),
    );

    // Run Sortformer diarization
    let diarize_result = provider.run_diarize(wav_path)?;

    if diarize_result.is_empty() {
        return Ok(0);
    }

    // Fetch all transcript segments for this meeting ordered by time
    let segments = sqlx::query_as::<_, crate::database::models::Transcript>(
        "SELECT * FROM transcripts WHERE meeting_id = ? ORDER BY audio_start_time ASC"
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut updated = 0usize;
    for segment in &segments {
        let start = segment.audio_start_time.unwrap_or(0.0);
        let end = segment.audio_end_time.unwrap_or(start + 1.0);

        // Find diarization result with most overlap
        let best_label = diarize_result.iter()
            .max_by_key(|(_, ds, de)| {
                let overlap = (end.min(*de) - start.max(*ds)).max(0.0);
                (overlap * 1000.0) as i64
            })
            .map(|(label, _, _)| label.clone())
            .unwrap_or_else(|| "S1".to_string());

        sqlx::query("UPDATE transcripts SET speaker = ? WHERE id = ?")
            .bind(&best_label)
            .bind(&segment.id)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
        updated += 1;
    }

    Ok(updated)
}
```

Wire this into `recording_commands.rs` stop sequence, after the transcription task completes and before the final save event is emitted:

```rust
// After transcription task completes, run diarization if speech-swift available
#[cfg(target_os = "macos")]
{
    let state: tauri::State<'_, crate::state::AppState> = app.state();
    if state.speech_swift_available {
        if let Some(ref manager) = manager_for_cleanup {
            if let Some(folder) = manager.get_meeting_folder() {
                let wav_path = folder.join("audio.wav"); // adjust filename to match actual output
                if wav_path.exists() {
                    let pool = state.db_manager.pool().clone();
                    let binary = std::path::PathBuf::from("/opt/homebrew/bin/audio");
                    // meeting_id is available from manager or recording state
                    if let Some(meeting_id) = manager.get_meeting_id() {
                        match crate::diarization::speech_swift_provider::diarize_recording(
                            &wav_path, &meeting_id, &pool, &binary
                        ).await {
                            Ok(n) => info!("Diarization updated {} segments", n),
                            Err(e) => warn!("Diarization failed, speaker labels will be from heuristic: {}", e),
                        }
                    }
                }
            }
        }
    }
}
```

The rolling-window timer task is deferred to a future task. The heuristic labels assigned during recording (step 4) serve as the initial labels; this post-processing step upgrades them with Sortformer results.

### Step 7 — Wire provider into `recording_commands.rs`

Update the speaker assignment in `recording_commands.rs` (from task 6.2, step 4) to use the provider from `AppState`:

```rust
// At recording start, create the provider based on availability
let provider: Box<dyn DiarizationProvider> = {
    #[cfg(target_os = "macos")]
    if state.speech_swift_available {
        let binary = std::path::PathBuf::from("/opt/homebrew/bin/audio");
        let profiles = SpeakerProfiles::new(pool.clone());
        Box::new(SpeechSwiftProvider::new(binary, profiles))
    } else {
        Box::new(SpeakerChangeDetector::new())
    }
    #[cfg(not(target_os = "macos"))]
    Box::new(SpeakerChangeDetector::new())
};
```

Store `provider` in `RecordingState` as `Box<dyn DiarizationProvider>`.

### Step 8 — Add `api_check_speech_swift` command

Expose availability to the frontend so it can show a status indicator:

```rust
#[tauri::command]
pub async fn api_check_speech_swift(
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    Ok(state.speech_swift_available)
}
```

Register in `lib.rs`.

### Step 9 — Verify with `cargo check` (both macOS and non-macOS)

```bash
# macOS
cd frontend/src-tauri
cargo check

# Simulate non-macOS (check cfg gates work)
cargo check --target x86_64-unknown-linux-gnu 2>/dev/null || true
```

All `SpeechSwiftProvider` code must be behind `#[cfg(target_os = "macos")]`. Non-macOS must compile identically to before this task.

---

## Done When

- `speech_swift_provider.rs` exists, gated behind `#[cfg(target_os = "macos")]`
- `speaker_profiles.rs` exists with cosine similarity matching
- `speaker_profiles` migration created
- `AppState.speech_swift_available` set at startup
- `make_provider()` dispatches to `SpeechSwiftProvider` on macOS when binary found, else `SpeakerChangeDetector`
- `api_check_speech_swift` command registered
- On non-macOS, energy heuristic from 6.1 is used unchanged
- `cargo check` passes on macOS
- `cargo check` passes on non-macOS (all new macOS code properly gated)
