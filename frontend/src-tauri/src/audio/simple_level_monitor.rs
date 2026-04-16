use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Runtime};
use anyhow::Result;
use log::{error, info};
use serde::Serialize;

#[derive(Debug, Serialize, Clone)]
pub struct AudioLevelData {
    pub device_name: String,
    pub device_type: String, // "input" or "output"
    pub rms_level: f32,     // RMS level (0.0 to 1.0)
    pub peak_level: f32,    // Peak level (0.0 to 1.0)
    pub is_active: bool,    // Whether audio is being detected
}

#[derive(Debug, Serialize, Clone)]
pub struct AudioLevelUpdate {
    pub timestamp: u64,
    pub levels: Vec<AudioLevelData>,
}

// Simple global monitoring state
static IS_MONITORING: AtomicBool = AtomicBool::new(false);

/// Start audio level monitoring for specified devices
pub async fn start_monitoring<R: Runtime>(
    app_handle: AppHandle<R>,
    device_names: Vec<String>,
) -> Result<()> {
    info!("Starting audio level monitoring for devices: {:?}", device_names);

    // Stop any existing monitoring
    IS_MONITORING.store(false, Ordering::SeqCst);

    // Wait a bit for any existing tasks to stop
    tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;

    // Start new monitoring
    IS_MONITORING.store(true, Ordering::SeqCst);

    let app_handle_clone = app_handle.clone();
    // Keep a copy of device_names for labelling the emitted levels. If no
    // device names were provided we still emit so the frontend sees events.
    let mic_name = device_names.first().cloned().unwrap_or_else(|| "microphone".to_string());

    tokio::spawn(async move {
        while IS_MONITORING.load(Ordering::SeqCst) {
            tokio::time::sleep(tokio::time::Duration::from_millis(33)).await; // ~30 Hz

            // Read real levels produced by the audio pipeline (lock-free).
            // Falls back to silence when the pipeline hasn't produced data yet.
            let (mic_rms, sys_rms, mic_peak, sys_peak) =
                crate::audio::pipeline_level::load_levels().unwrap_or((0.0, 0.0, 0.0, 0.0));

            let mut levels = vec![AudioLevelData {
                device_name: mic_name.clone(),
                device_type: "input".to_string(),
                rms_level: mic_rms,
                peak_level: mic_peak,
                is_active: mic_rms > 0.001,
            }];

            // Include system audio level when it's non-zero
            if sys_rms > 0.0 || sys_peak > 0.0 {
                levels.push(AudioLevelData {
                    device_name: "system".to_string(),
                    device_type: "output".to_string(),
                    rms_level: sys_rms,
                    peak_level: sys_peak,
                    is_active: sys_rms > 0.001,
                });
            }

            let update = AudioLevelUpdate {
                timestamp: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64,
                levels,
            };

            if let Err(e) = app_handle_clone.emit("audio-levels", &update) {
                error!("Failed to emit audio levels: {}", e);
                break;
            }
        }

        info!("Audio level monitoring task ended");
    });

    Ok(())
}

/// Stop audio level monitoring
pub async fn stop_monitoring() -> Result<()> {
    info!("Stopping audio level monitoring");
    IS_MONITORING.store(false, Ordering::SeqCst);
    // Clear stale pipeline levels so the next session starts clean
    crate::audio::pipeline_level::clear_levels();
    Ok(())
}

/// Check if currently monitoring
pub fn is_monitoring() -> bool {
    IS_MONITORING.load(Ordering::SeqCst)
}