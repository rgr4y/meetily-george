//! Shared real-time audio level state.
//!
//! The audio pipeline writes per-chunk RMS/peak values here (lock-free).
//! `simple_level_monitor` reads them on its ~30 Hz polling loop and emits
//! the `audio-levels` Tauri event consumed by the frontend waveform bars.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

// ---- microphone levels -------------------------------------------------------
static MIC_RMS: AtomicU32 = AtomicU32::new(0);
static MIC_PEAK: AtomicU32 = AtomicU32::new(0);

// ---- system-audio levels -----------------------------------------------------
static SYS_RMS: AtomicU32 = AtomicU32::new(0);
static SYS_PEAK: AtomicU32 = AtomicU32::new(0);

/// True once the pipeline has stored at least one real measurement.
static HAS_DATA: AtomicBool = AtomicBool::new(false);

// ---- writers (called from AudioPipeline::run) ---------------------------------

pub fn update_mic_level(rms: f32, peak: f32) {
    MIC_RMS.store(rms.to_bits(), Ordering::Relaxed);
    MIC_PEAK.store(peak.to_bits(), Ordering::Relaxed);
    HAS_DATA.store(true, Ordering::Relaxed);
}

pub fn update_sys_level(rms: f32, peak: f32) {
    SYS_RMS.store(rms.to_bits(), Ordering::Relaxed);
    SYS_PEAK.store(peak.to_bits(), Ordering::Relaxed);
    HAS_DATA.store(true, Ordering::Relaxed);
}

// ---- reader (called from simple_level_monitor) --------------------------------

/// Returns `(mic_rms, sys_rms, mic_peak, sys_peak)`, or `None` before the
/// pipeline has produced any data.
pub fn load_levels() -> Option<(f32, f32, f32, f32)> {
    if !HAS_DATA.load(Ordering::Relaxed) {
        return None;
    }
    Some((
        f32::from_bits(MIC_RMS.load(Ordering::Relaxed)),
        f32::from_bits(SYS_RMS.load(Ordering::Relaxed)),
        f32::from_bits(MIC_PEAK.load(Ordering::Relaxed)),
        f32::from_bits(SYS_PEAK.load(Ordering::Relaxed)),
    ))
}

/// Reset state when recording stops so stale values don't bleed into the next session.
pub fn clear_levels() {
    HAS_DATA.store(false, Ordering::Relaxed);
    MIC_RMS.store(0, Ordering::Relaxed);
    SYS_RMS.store(0, Ordering::Relaxed);
    MIC_PEAK.store(0, Ordering::Relaxed);
    SYS_PEAK.store(0, Ordering::Relaxed);
}
