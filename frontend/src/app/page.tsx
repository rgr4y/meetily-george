'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { motion } from 'framer-motion';
import { RecordingControls } from '@/components/RecordingControls';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { usePermissionCheck } from '@/hooks/usePermissionCheck';
import { useRecordingState, RecordingStatus } from '@/contexts/RecordingStateContext';
import { useTranscripts } from '@/contexts/TranscriptContext';
import { useConfig } from '@/contexts/ConfigContext';
import { StatusOverlays } from '@/app/_components/StatusOverlays';
import Analytics from '@/lib/analytics';
import { SettingsModals } from './_components/SettingsModal';
import { TranscriptPanel } from './_components/TranscriptPanel';
import { useModalState } from '@/hooks/useModalState';
import { useRecordingStateSync } from '@/hooks/useRecordingStateSync';
import { useRecordingStart } from '@/hooks/useRecordingStart';
import { useRecordingStop } from '@/hooks/useRecordingStop';
import { useTranscriptRecovery } from '@/hooks/useTranscriptRecovery';
import { recordingService } from '@/services/recordingService';
import { invoke } from '@tauri-apps/api/core';
import { isDev } from '@/lib/env';

import { TranscriptRecovery } from '@/components/TranscriptRecovery';
import { indexedDBService } from '@/services/indexedDBService';
import { toast } from 'sonner';
import { useRouter } from 'next/navigation';

// ─── Waveform visualizer config ──────────────────────────────────────────────
const WAVEFORM_BAR_COUNT = 5;       // number of bars
const WAVEFORM_GAIN = 1.0;          // amplify signal before mapping (raise for quiet mics)
const WAVEFORM_MIN_HEIGHT = 0.12;   // bar floor (0–1) when silent
const WAVEFORM_MAX_HEIGHT = 1.0;    // bar ceiling (0–1)
const WAVEFORM_HEIGHT_PX_MAX = 30;  // max bar height in px (mapped from 0–1)
const WAVEFORM_HEIGHT_PX_MIN = 4;   // min bar height in px (silence/paused)
// Per-bar multiplier and offset — length must match WAVEFORM_BAR_COUNT
const WAVEFORM_BAR_SHAPE = [
  { mul: 0.7,  off: 0.12 },
  { mul: 1.0,  off: 0.08 },
  { mul: 0.85, off: 0.10 },
];
// ─────────────────────────────────────────────────────────────────────────────

export default function Home() {
  // Local page state (not moved to contexts)
  const [isRecording, setIsRecordingState] = useState(false);
  const [audioLevelBars, setAudioLevelBars] = useState(
    Array.from({ length: WAVEFORM_BAR_COUNT }, (_, i) => WAVEFORM_BAR_SHAPE[i]?.off ?? WAVEFORM_MIN_HEIGHT)
  );
  const [showWaveformDebug, setShowWaveformDebug] = useState(false);
  const [waveformDebug, setWaveformDebug] = useState<{
    monitoring: boolean;
    deviceNames: string[];
    lastUpdateAt: number | null;
    eventCount: number;
    rms: number;
    peak: number;
    intensity: number;
    sourceCount: number;
  }>({
    monitoring: false,
    deviceNames: [],
    lastUpdateAt: null,
    eventCount: 0,
    rms: 0,
    peak: 0,
    intensity: 0,
    sourceCount: 0,
  });
  const [showRecoveryDialog, setShowRecoveryDialog] = useState(false);
  const waveformEventCountRef = useRef(0);

  // Use contexts for state management
  const { meetingTitle } = useTranscripts();
  const { transcriptModelConfig, selectedDevices } = useConfig();
  const recordingState = useRecordingState();

  // Extract status from global state
  const { status, isStopping, isProcessing, isSaving } = recordingState;

  // Hooks
  const { hasMicrophone } = usePermissionCheck();
  const { setIsMeetingActive, isCollapsed: sidebarCollapsed, refetchMeetings } = useSidebar();
  const { modals, messages, showModal, hideModal } = useModalState(transcriptModelConfig);
  const { isRecordingDisabled, setIsRecordingDisabled } = useRecordingStateSync(isRecording, setIsRecordingState, setIsMeetingActive);
  const { handleRecordingStart } = useRecordingStart(isRecording, setIsRecordingState, showModal);

  // Get handleRecordingStop function and setIsStopping (state comes from global context)
  const { handleRecordingStop, setIsStopping } = useRecordingStop(
    setIsRecordingState,
    setIsRecordingDisabled
  );

  const audioLevelDeviceNames = useMemo(
    () => [
      selectedDevices?.micDevice,
      selectedDevices?.systemDevice,
    ].filter((device): device is string => Boolean(device)),
    [selectedDevices?.micDevice, selectedDevices?.systemDevice]
  );
  const audioLevelDeviceNamesRef = useRef(audioLevelDeviceNames);
  useEffect(() => {
    audioLevelDeviceNamesRef.current = audioLevelDeviceNames;
  }, [audioLevelDeviceNames]);

  // Recovery hook
  const {
    recoverableMeetings,
    isLoading: isLoadingRecovery,
    isRecovering,
    checkForRecoverableTranscripts,
    recoverMeeting,
    loadMeetingTranscripts,
    deleteRecoverableMeeting
  } = useTranscriptRecovery();

  const router = useRouter();

  useEffect(() => {
    // Track page view
    Analytics.trackPageView('home');
  }, []);

  // Startup recovery check
  useEffect(() => {
    const performStartupChecks = async () => {
      try {
        // Skip recovery check if currently recording or processing stop
        // This prevents the recovery dialog from showing when:
        if (recordingState.isRecording ||
          status === RecordingStatus.STOPPING ||
          status === RecordingStatus.PROCESSING_TRANSCRIPTS ||
          status === RecordingStatus.SAVING) {
          console.log('Skipping recovery check - recording in progress or processing');
          return;
        }

        // 1. Clean up old meetings (7+ days)
        try {
          await indexedDBService.deleteOldMeetings(7);
        } catch (error) {
          console.warn('⚠️ Failed to clean up old meetings:', error);
        }

        // 2. Clean up saved meetings (24+ hours after save)
        try {
          await indexedDBService.deleteSavedMeetings(24);
        } catch (error) {
          console.warn('⚠️ Failed to clean up saved meetings:', error);
        }

        // 3. Always check for recoverable meetings on startup
        // Don't skip based on sessionStorage - we need to check every time
        await checkForRecoverableTranscripts();
      } catch (error) {
        console.error('Failed to perform startup checks:', error);
      }
    };

    performStartupChecks();
  }, [checkForRecoverableTranscripts, recordingState.isRecording, status]);

  // Watch for recoverable meetings changes and show dialog once per session
  useEffect(() => {
    // Only show dialog if we have meetings and haven't shown it yet this session
    if (recoverableMeetings.length > 0) {
      const shownThisSession = sessionStorage.getItem('recovery_dialog_shown');
      if (!shownThisSession) {
        setShowRecoveryDialog(true);
        sessionStorage.setItem('recovery_dialog_shown', 'true');
      }
    }
  }, [recoverableMeetings]);

  // Handle recovery with toast notifications and navigation
  const handleRecovery = async (meetingId: string) => {
    try {
      const result = await recoverMeeting(meetingId);

      if (result.success) {
        toast.success('Meeting recovered successfully!', {
          description: result.audioRecoveryStatus?.status === 'success'
            ? 'Transcripts and audio recovered'
            : 'Transcripts recovered (no audio available)',
          action: result.meetingId ? {
            label: 'View Meeting',
            onClick: () => {
              router.push(`/meeting-details?id=${result.meetingId}`);
            }
          } : undefined,
          duration: 10000,
        });

        // Refresh sidebar to show the newly recovered meeting
        await refetchMeetings();

        // If no more recoverable meetings, clear session flag so dialog can show again
        if (recoverableMeetings.length === 0) {
          sessionStorage.removeItem('recovery_dialog_shown');
        }

        // Auto-navigate after a short delay
        if (result.meetingId) {
          setTimeout(() => {
            router.push(`/meeting-details?id=${result.meetingId}`);
          }, 2000);
        }
      }
    } catch (error) {
      toast.error('Failed to recover meeting', {
        description: error instanceof Error ? error.message : 'Unknown error occurred',
      });
      throw error;
    }
  };

  // Handle dialog close - clear session flag if no meetings left
  const handleDialogClose = () => {
    setShowRecoveryDialog(false);
    // If user closes dialog and there are no more meetings, clear the flag
    // This allows the dialog to show again next session if new meetings appear
    if (recoverableMeetings.length === 0) {
      sessionStorage.removeItem('recovery_dialog_shown');
    }
  };

  useEffect(() => {
    let unlistenAudioLevels: (() => void) | undefined;
    let cancelled = false;

    const stopMonitoring = async () => {
      try {
        console.log('[WaveformDebug] stopping audio level monitoring');
        await recordingService.stopAudioLevelMonitoring();
      } catch (error) {
        console.warn('Failed to stop audio level monitoring:', error);
      }
    };

    const startMonitoring = async () => {
      try {
        let monitorDeviceNames = audioLevelDeviceNamesRef.current;
        console.log('[WaveformDebug] recording started; selected devices:', monitorDeviceNames);

        if (monitorDeviceNames.length === 0) {
          const devices = await invoke<Array<{ name: string; device_type: 'Input' | 'Output' }>>('get_audio_devices');
          const inputDevices = devices.filter(device => device.device_type === 'Input').map(device => device.name);
          monitorDeviceNames = inputDevices.slice(0, 1);
          console.log('[WaveformDebug] fallback audio devices from backend:', monitorDeviceNames);
        }

        if (cancelled) {
          return;
        }

        // Even with no device names we still start monitoring — the backend
        // reads real RMS from the audio pipeline regardless of device names.
        if (monitorDeviceNames.length === 0) {
          console.warn('[WaveformDebug] no device names resolved; starting monitoring anyway (pipeline provides levels)');
        }

        // Re-check cancellation after any async gap — device-name changes can
        // trigger a dep-array re-run mid-await, making this invocation stale.
        if (cancelled) {
          return;
        }

        unlistenAudioLevels = await recordingService.onAudioLevels((payload) => {
          const sourceLevels = payload.levels.filter((level) => level.is_active);
          // Use all levels for waveform signal — is_active (>0.001) is too strict
          // for quiet mics; we still want the bars to react to real signal.
          const rms = payload.levels.length > 0
            ? payload.levels.reduce((sum, level) => sum + level.rms_level, 0) / payload.levels.length
            : 0;
          const peak = payload.levels.length > 0
            ? Math.max(...payload.levels.map((level) => level.peak_level))
            : 0;

          const intensity = Math.max(rms, peak, 0.04);
          waveformEventCountRef.current += 1;
          const eventCount = waveformEventCountRef.current;
          console.log('[WaveformDebug] audio-levels event', {
            eventCount,
            timestamp: payload.timestamp,
            levels: payload.levels,
            sourceCount: sourceLevels.length,
            rms,
            peak,
            intensity,
          });

          const gained = Math.sqrt(intensity) * WAVEFORM_GAIN;
          setAudioLevelBars(
            Array.from({ length: WAVEFORM_BAR_COUNT }, (_, i) => {
              const { mul, off } = WAVEFORM_BAR_SHAPE[i] ?? { mul: 1, off: 0.1 };
              return Math.max(WAVEFORM_MIN_HEIGHT, Math.min(WAVEFORM_MAX_HEIGHT, gained * mul + off));
            })
          );

          setWaveformDebug({
            monitoring: true,
            deviceNames: monitorDeviceNames,
            lastUpdateAt: payload.timestamp,
            eventCount,
            rms,
            peak,
            intensity,
            sourceCount: sourceLevels.length,
          });
        });

        if (cancelled) {
          unlistenAudioLevels?.();
          return;
        }

        await recordingService.startAudioLevelMonitoring(monitorDeviceNames);
        setWaveformDebug(prev => ({
          ...prev,
          monitoring: true,
          deviceNames: monitorDeviceNames,
        }));
      } catch (error) {
        console.warn('Failed to start audio level monitoring:', error);
        setWaveformDebug(prev => ({
          ...prev,
          monitoring: false,
          deviceNames: audioLevelDeviceNamesRef.current,
        }));
      }
    };

    if (recordingState.isRecording) {
      startMonitoring();
    } else {
      setAudioLevelBars(Array.from({ length: WAVEFORM_BAR_COUNT }, (_, i) => WAVEFORM_BAR_SHAPE[i]?.off ?? WAVEFORM_MIN_HEIGHT));
      waveformEventCountRef.current = 0;
      setWaveformDebug({
        monitoring: false,
        deviceNames: audioLevelDeviceNamesRef.current,
        lastUpdateAt: null,
        eventCount: 0,
        rms: 0,
        peak: 0,
        intensity: 0,
        sourceCount: 0,
      });
      void stopMonitoring();
    }

    return () => {
      cancelled = true;
      unlistenAudioLevels?.();
      void stopMonitoring();
    };
  }, [recordingState.isRecording, audioLevelDeviceNames]); // eslint-disable-line react-hooks/exhaustive-deps

  // Computed values using global status
  const isProcessingStop = status === RecordingStatus.PROCESSING_TRANSCRIPTS || isProcessing;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: 'easeOut' }}
      className="flex flex-col h-screen bg-background"
    >
      {/* All Modals supported*/}
      <SettingsModals
        modals={modals}
        messages={messages}
        onClose={hideModal}
      />

      {/* Recovery Dialog */}
      <TranscriptRecovery
        isOpen={showRecoveryDialog}
        onClose={handleDialogClose}
        recoverableMeetings={recoverableMeetings}
        onRecover={handleRecovery}
        onDelete={deleteRecoverableMeeting}
        onLoadPreview={loadMeetingTranscripts}
      />
      <div className="flex flex-1 overflow-hidden">
        <TranscriptPanel
          isProcessingStop={isProcessingStop}
          isStopping={isStopping}
          showModal={showModal}
        />

        {/* Recording controls - only show when permissions are granted or already recording and not showing status messages */}
        {(hasMicrophone || isRecording) &&
          status !== RecordingStatus.PROCESSING_TRANSCRIPTS &&
          status !== RecordingStatus.SAVING && (
            <div className="fixed bottom-12 left-0 right-0 z-10">
              <div
                className="flex justify-center pl-8 transition-[margin] duration-300"
                style={{
                  marginLeft: sidebarCollapsed ? '4rem' : '16rem'
                }}
              >
                <div className="w-2/3 max-w-[750px] flex flex-col items-center gap-2">
                  <div className="bg-card rounded-full shadow-lg flex items-center">
                    <RecordingControls
                      isRecording={recordingState.isRecording}
                      onRecordingStop={(callApi = true) => handleRecordingStop(callApi)}
                      onRecordingStart={handleRecordingStart}
                      onTranscriptReceived={() => { }} // Not actually used by RecordingControls
                      onStopInitiated={() => setIsStopping(true)}
                      barHeights={audioLevelBars.map((level) => `${Math.round(level * WAVEFORM_HEIGHT_PX_MAX) + WAVEFORM_HEIGHT_PX_MIN}px`)}
                      onTranscriptionError={(message) => {
                        showModal('errorAlert', message);
                      }}
                      isRecordingDisabled={isRecordingDisabled}
                      isParentProcessing={isProcessingStop}
                      selectedDevices={selectedDevices}
                      meetingName={meetingTitle}
                    />
                  </div>
                  {isDev && recordingState.isRecording && (
                    <div className="flex flex-col items-center gap-1">
                      <button
                        onClick={() => setShowWaveformDebug(v => !v)}
                        className="text-base leading-none opacity-40 hover:opacity-80 transition-opacity"
                        title="Toggle waveform debug"
                      >
                        🐛
                      </button>
                      {showWaveformDebug && (
                        <div className="rounded-md border border-border bg-card/80 px-3 py-2 text-[11px] text-muted-foreground">
                          <div className="font-mono">
                            Waveform debug — {waveformDebug.monitoring ? 'monitoring' : 'idle'} | devices: {waveformDebug.deviceNames.length > 0 ? waveformDebug.deviceNames.join(', ') : 'none'} | events: {waveformDebug.eventCount}
                          </div>
                          <div className="font-mono">
                            last rms: {waveformDebug.rms.toFixed(3)} | peak: {waveformDebug.peak.toFixed(3)} | intensity: {waveformDebug.intensity.toFixed(3)} | sources: {waveformDebug.sourceCount}
                          </div>
                          <div className="font-mono">
                            bars: {audioLevelBars.map((value) => value.toFixed(2)).join(' / ')} | last update: {waveformDebug.lastUpdateAt ? new Date(waveformDebug.lastUpdateAt).toLocaleTimeString() : 'never'}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

        {/* Status Overlays - Processing and Saving */}
        <StatusOverlays
          isProcessing={status === RecordingStatus.PROCESSING_TRANSCRIPTS && !recordingState.isRecording}
          isSaving={status === RecordingStatus.SAVING}
          sidebarCollapsed={sidebarCollapsed}
        />
      </div>
    </motion.div>
  );
}
