# Task: macOS `apfel` Title Generation for Built-in AI

status: pending
epic: none
depends_on: none

## What

Implement the macOS-only `apfel` title-generation path for `builtin-ai`, with safe fallback to the existing local summary-sidecar path when the host, OS version, or framework checks do not pass.

## Why

- `apfel` is a better fit for short, low-context title-generation tasks than the full built-in summary pipeline
- Apple-native capabilities should be used when the runtime supports them
- The existing summary-body generation path must remain unchanged

## Source of Truth

- `.omx/plans/builtin-ai-apfel-title-generation-spec.md`

## Where

- `frontend/src-tauri/src/summary/title_generation/` — new submodule
- `frontend/src-tauri/src/summary/service.rs` — call title generation after summary body
- `frontend/src-tauri/src/summary/mod.rs` — register submodule
- `frontend/src-tauri/src/state.rs` — add `apfel_available: bool` alongside `speech_swift_available`
- `frontend/src-tauri/src/lib.rs` — detect `apfel` binary at startup
- `frontend/src/components/MeetingDetails/` — optional install-guidance UI

## Relationship to 6.4

Both `apfel` and `speech-swift` are macOS CLI tools detected at startup and called via `std::process::Command`. The detection pattern is identical — check `/opt/homebrew/bin/<binary>` then fall back to `which`. Both are stored as `bool` flags in `AppState`. Implement them together in `lib.rs` startup detection.

---

## Step-by-step implementation

### Step 1 — Detect `apfel` at startup (alongside speech-swift)

In `frontend/src-tauri/src/lib.rs`, in the same block where `speech_swift_available` is detected (task 6.4, step 1), add `apfel` detection:

```rust
#[cfg(target_os = "macos")]
let apfel_available = {
    let homebrew_path = std::path::Path::new("/opt/homebrew/bin/apfel");
    if homebrew_path.exists() {
        // Verify it's actually executable by checking the version
        std::process::Command::new(homebrew_path)
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    } else {
        std::process::Command::new("which")
            .arg("apfel")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
};

#[cfg(not(target_os = "macos"))]
let apfel_available = false;

log::info!("apfel available: {}", apfel_available);
```

**1b.** Add `apfel_available: bool` to `AppState` in `state.rs`:

```rust
pub struct AppState {
    pub db_manager: DatabaseManager,
    pub speech_swift_available: bool,
    pub apfel_available: bool,  // ← ADD
}
```

Pass it in when constructing `AppState`.

### Step 2 — Create the `title_generation` submodule

Create the following files:

```
frontend/src-tauri/src/summary/title_generation/
├── mod.rs
├── platform.rs   — capability gates
├── provider.rs   — provider selection + dispatch
└── apfel.rs      — apfel CLI execution (macOS only)
```

### Step 3 — Implement `platform.rs` (capability gates)

```rust
// summary/title_generation/platform.rs

/// All gates that must pass for apfel to be used.
#[derive(Debug)]
pub struct ApfelCapability {
    pub macos_version_ok: bool,   // macOS 15.0+ (Apple Intelligence requirement)
    pub apfel_installed: bool,    // binary found and executable
}

impl ApfelCapability {
    /// Check all gates. `apfel_installed` comes from AppState (checked at startup).
    pub fn check(apfel_installed: bool) -> Self {
        Self {
            macos_version_ok: Self::check_macos_version(),
            apfel_installed,
        }
    }

    /// Returns true only when ALL gates pass.
    pub fn is_available(&self) -> bool {
        self.macos_version_ok && self.apfel_installed
    }

    /// macOS 15.0+ required for Apple Intelligence / Foundation Models framework.
    fn check_macos_version() -> bool {
        #[cfg(target_os = "macos")]
        {
            // Use sysctl to get kern.osproductversion
            let output = std::process::Command::new("sw_vers")
                .arg("-productVersion")
                .output();

            match output {
                Ok(o) if o.status.success() => {
                    let version_str = String::from_utf8_lossy(&o.stdout);
                    let version_str = version_str.trim();
                    // Parse "15.x.y" → major version
                    let major: u32 = version_str
                        .split('.')
                        .next()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0);
                    major >= 15
                }
                _ => false,
            }
        }
        #[cfg(not(target_os = "macos"))]
        false
    }
}
```

### Step 4 — Implement `apfel.rs` (CLI execution, macOS only)

```rust
// summary/title_generation/apfel.rs
#![cfg(target_os = "macos")]

use std::time::Duration;

/// Token budget for title generation prompts.
/// apfel has a 4096-token context; reserve headroom for the prompt wrapper.
const MAX_PROMPT_TOKENS: usize = 3800;

/// Rough token estimate (same formula as processor.rs: chars × 0.35).
fn rough_tokens(s: &str) -> usize {
    (s.chars().count() as f64 * 0.35).ceil() as usize
}

/// Generate a meeting title using `apfel`.
///
/// # Arguments
/// * `transcript_excerpt` — first ~500 words of the transcript (caller truncates)
/// * `binary_path` — path to the `apfel` binary
///
/// # Returns
/// A short title string (≤ 80 chars), or an error.
pub fn generate_title_with_apfel(
    transcript_excerpt: &str,
    binary_path: &std::path::Path,
) -> Result<String, String> {
    // Guard: reject if prompt would exceed token budget
    let prompt = build_title_prompt(transcript_excerpt);
    if rough_tokens(&prompt) > MAX_PROMPT_TOKENS {
        return Err(format!(
            "Prompt exceeds apfel token budget ({} tokens > {})",
            rough_tokens(&prompt),
            MAX_PROMPT_TOKENS
        ));
    }

    // Spawn apfel — no shell interpolation, args passed as array
    let output = std::process::Command::new(binary_path)
        .args(["generate", "--prompt", &prompt, "--max-tokens", "40"])
        .output()
        .map_err(|e| format!("Failed to spawn apfel: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("apfel exited with error: {}", stderr.trim()));
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    let title = raw.trim().to_string();

    if title.is_empty() {
        return Err("apfel returned empty output".to_string());
    }

    // Truncate to 80 chars at a word boundary
    Ok(truncate_title(&title, 80))
}

fn build_title_prompt(excerpt: &str) -> String {
    format!(
        "Generate a concise meeting title (5-10 words) for the following transcript excerpt. \
         Output only the title, no punctuation, no quotes.\n\nTranscript:\n{}",
        excerpt
    )
}

fn truncate_title(title: &str, max_chars: usize) -> String {
    if title.chars().count() <= max_chars {
        return title.to_string();
    }
    // Truncate at last word boundary before max_chars
    let truncated: String = title.chars().take(max_chars).collect();
    match truncated.rfind(' ') {
        Some(pos) => truncated[..pos].to_string(),
        None => truncated,
    }
}
```

### Step 5 — Implement `provider.rs` (selection + dispatch)

```rust
// summary/title_generation/provider.rs

use super::platform::ApfelCapability;

/// Which backend generated the title (for logging/analytics).
#[derive(Debug, Clone, PartialEq)]
pub enum TitleSource {
    Apfel,
    ExtractedFromSummary, // existing path: extract_meeting_name_from_markdown
    Fallback,             // generic "Meeting <date>" fallback
}

pub struct TitleGenerationResult {
    pub title: String,
    pub source: TitleSource,
}

/// Generate a meeting title using the best available method.
///
/// Priority:
/// 1. `apfel` (macOS 15+, binary installed, provider == builtin-ai)
/// 2. Extract from summary markdown (existing behavior)
/// 3. Fallback: "Meeting <date>"
///
/// # Arguments
/// * `provider` — LLM provider string (e.g., "builtin-ai")
/// * `apfel_installed` — from AppState
/// * `transcript_text` — full transcript (will be excerpted internally)
/// * `summary_markdown` — already-generated summary (for extraction fallback)
pub fn generate_title(
    provider: &str,
    apfel_installed: bool,
    transcript_text: &str,
    summary_markdown: &str,
) -> TitleGenerationResult {
    // Gate 1: apfel path — only for builtin-ai on supported macOS
    if provider == "builtin-ai" {
        let capability = ApfelCapability::check(apfel_installed);

        if capability.is_available() {
            #[cfg(target_os = "macos")]
            {
                let binary = std::path::Path::new("/opt/homebrew/bin/apfel");
                let binary = if binary.exists() {
                    binary.to_path_buf()
                } else {
                    // Try PATH
                    std::path::PathBuf::from("apfel")
                };

                // Excerpt: first 500 words of transcript
                let excerpt = first_n_words(transcript_text, 500);

                match super::apfel::generate_title_with_apfel(&excerpt, &binary) {
                    Ok(title) => {
                        log::info!("apfel title generation succeeded: '{}'", title);
                        return TitleGenerationResult {
                            title,
                            source: TitleSource::Apfel,
                        };
                    }
                    Err(e) => {
                        log::warn!("apfel title generation failed, falling back: {}", e);
                    }
                }
            }
        } else {
            log::info!(
                "apfel not available (macos_ok={}, installed={}), using fallback",
                capability.macos_version_ok,
                capability.apfel_installed
            );
        }
    }

    // Gate 2: extract from summary markdown (existing behavior)
    if let Some(name) = crate::summary::processor::extract_meeting_name_from_markdown(summary_markdown) {
        if !name.is_empty() {
            return TitleGenerationResult {
                title: name,
                source: TitleSource::ExtractedFromSummary,
            };
        }
    }

    // Gate 3: generic fallback
    let fallback = format!(
        "Meeting {}",
        chrono::Utc::now().format("%Y-%m-%d %H:%M")
    );
    TitleGenerationResult {
        title: fallback,
        source: TitleSource::Fallback,
    }
}

fn first_n_words(text: &str, n: usize) -> String {
    text.split_whitespace()
        .take(n)
        .collect::<Vec<_>>()
        .join(" ")
}
```

### Step 6 — Implement `mod.rs`

```rust
// summary/title_generation/mod.rs

pub mod platform;
pub mod provider;

#[cfg(target_os = "macos")]
pub mod apfel;

pub use provider::{generate_title, TitleGenerationResult, TitleSource};
```

### Step 7 — Register the submodule in `summary/mod.rs`

In `frontend/src-tauri/src/summary/mod.rs`, add:

```rust
pub mod title_generation;
```

Place it alongside the other `pub mod` declarations.

### Step 8 — Wire into `service.rs` (replace existing title extraction)

In `SummaryService::process_transcript_background`, the current title extraction block is around line 170 in `service.rs`:

```rust
// CURRENT CODE — find and replace this entire block:
if let Some(name) = extract_meeting_name_from_markdown(&final_markdown) {
    if !name.is_empty() {
        if let Err(e) =
            MeetingsRepository::update_meeting_title(&pool, &meeting_id, &name).await
        {
            error!("Failed to update meeting name for {}: {}", meeting_id, e);
        }
        // Strip the title line from markdown
        if let Some(hash_pos) = final_markdown.find('#') {
            let body_start =
                if let Some(line_end) = final_markdown[hash_pos..].find('\n') {
                    hash_pos + line_end
                } else {
                    final_markdown.len()
                };
            final_markdown = final_markdown[body_start..].trim_start().to_string();
        } else {
            final_markdown.clear();
        }
    }
}
```

**Replace** with:

```rust
// NEW CODE:
use crate::summary::title_generation::{generate_title, TitleSource};

let title_result = generate_title(
    &model_provider,
    apfel_available,
    &text,
    &final_markdown,
);

log::info!(
    "Title generated via {:?}: '{}'",
    title_result.source,
    title_result.title
);

if let Err(e) = MeetingsRepository::update_meeting_title(
    &pool,
    &meeting_id,
    &title_result.title,
).await {
    error!("Failed to update meeting title for {}: {}", meeting_id, e);
}

// Strip the title line from markdown only when it was embedded in the summary body
if title_result.source == TitleSource::ExtractedFromSummary {
    if let Some(hash_pos) = final_markdown.find('#') {
        let body_start = if let Some(line_end) = final_markdown[hash_pos..].find('\n') {
            hash_pos + line_end
        } else {
            final_markdown.len()
        };
        final_markdown = final_markdown[body_start..].trim_start().to_string();
    } else {
        final_markdown.clear();
    }
}
```

**8b.** Add `apfel_available: bool` as the last parameter to `process_transcript_background`:

```rust
pub async fn process_transcript_background<R: tauri::Runtime>(
    _app: AppHandle<R>,
    pool: SqlitePool,
    meeting_id: String,
    text: String,
    model_provider: String,
    model_name: String,
    custom_prompt: String,
    template_id: String,
    apfel_available: bool,  // ← ADD as last param
) {
```

**8c.** In `commands.rs`, `api_process_transcript` spawns the background task via `tauri::async_runtime::spawn(async move { ... })`. The `state` is consumed by the move closure, so read `apfel_available` from it **before** the spawn:

```rust
// In api_process_transcript, before the spawn:
let apfel_available = state.apfel_available;  // read before move closure

tauri::async_runtime::spawn(async move {
    SummaryService::process_transcript_background(
        app,
        pool,
        meeting_id_clone,
        text,
        model,
        model_name,
        final_prompt,
        final_template_id,
        apfel_available,  // ← pass in
    )
    .await;
});
```

### Step 9 — Add `api_check_apfel` command

Expose availability to the frontend for install-guidance UI:

```rust
// In summary/commands.rs or api/api.rs:
#[tauri::command]
pub async fn api_check_apfel(
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    Ok(state.apfel_available)
}
```

Register in `lib.rs` `invoke_handler`.

### Step 10 — Optional: install-guidance UI

In `frontend/src/components/MeetingDetails/` (or `BetaSettings.tsx`), add a small notice when `builtin-ai` is selected but `apfel` is not installed:

```tsx
const [apfelAvailable, setApfelAvailable] = useState<boolean | null>(null);

useEffect(() => {
  if (provider === 'builtin-ai') {
    invoke<boolean>('api_check_apfel').then(setApfelAvailable).catch(() => setApfelAvailable(false));
  }
}, [provider]);

{provider === 'builtin-ai' && apfelAvailable === false && (
  <p className="text-xs text-amber-600 mt-1">
    Install <code>apfel</code> for faster title generation on macOS 15+:{' '}
    <code>brew install apfel</code>
  </p>
)}
```

### Step 11 — Verify with `cargo check`

```bash
cd frontend/src-tauri
cargo check
```

Key things to verify:
- `apfel.rs` is only compiled on macOS (`#![cfg(target_os = "macos")]`)
- `platform.rs` compiles on all platforms (the `check_macos_version` body is cfg-gated)
- `provider.rs` compiles on all platforms (the `apfel::generate_title_with_apfel` call is inside `#[cfg(target_os = "macos")]`)
- `process_transcript_background` signature change propagates to all call sites

---

## Done When

- `summary/title_generation/` module exists with `mod.rs`, `platform.rs`, `provider.rs`, `apfel.rs`
- `apfel_available` detected at startup and stored in `AppState`
- `builtin-ai` on macOS 15+ with `apfel` installed uses `apfel generate` for title
- Fallback to `extract_meeting_name_from_markdown` when apfel unavailable/fails
- Fallback to `"Meeting <date>"` when no title in summary markdown
- `api_check_apfel` command registered
- All `apfel` code gated behind `#[cfg(target_os = "macos")]`
- `cargo check` passes on macOS and non-macOS
- Existing `llama-helper` summary-body path unchanged
