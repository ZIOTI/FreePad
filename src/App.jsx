import React, { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react';
import {
  LayoutGrid,
  List,
  Search,
  Plus,
  Settings,
  Sparkles,
  FolderOpen,
  Music2,
  Upload,
  Radio,
  Flame,
  Crown,
  Scissors,
  CheckCircle,
  AlertCircle,
  Zap,
  Smartphone,
  SquarePlay,
  Mic,
  MicOff,
  RefreshCw,
  Bot
} from 'lucide-react';
import soundEngine from './audio/SoundEngine';
import audioClipRecorder from './audio/AudioClipRecorder';
import aiCallEngine from './audio/AiCallEngine';
import VolumeControls from './components/VolumeControls';
import SoundPadGrid from './components/SoundPadGrid';
import SoundListTable from './components/SoundListTable';
import UpdateModal from './components/UpdateModal';
import ProfileBar from './components/ProfileBar';
import CategoryBar from './components/CategoryBar';
import { parseSpl, exportToSpl } from './utils/splParser';
import {
  DEFAULT_CATEGORIES,
  loadInitialProfiles,
  moveItemById,
  normalizeCategories,
  formatHotkeyEvent,
  isExternalFileDrag,
  compactProfilesForStorage,
  safePersistToLocalStorage,
} from './utils/profileStorage';
import { hasSoundImage, isVoicemodSound } from './utils/soundImage';

// Lazy-load secondary tabs & modals for ultra-fast cold startup
const HotkeyModal = lazy(() => import('./components/HotkeyModal'));
const SettingsModal = lazy(() => import('./components/SettingsModal'));
const MyInstantsTab = lazy(() => import('./components/MyInstantsTab'));
const VoicemodTab = lazy(() => import('./components/VoicemodTab'));
const AiVoiceStudioPanel = lazy(() => import('./components/AiVoiceStudioPanel'));
const AiCallPanel = lazy(() => import('./components/AiCallPanel'));
const RemoteControlModal = lazy(() => import('./components/RemoteControlModal'));
const MediaImportModal = lazy(() => import('./components/MediaImportModal'));
const AudioTrimmerModal = lazy(() => import('./components/AudioTrimmerModal'));
const InstantRemixModal = lazy(() => import('./components/InstantRemixModal'));
const ProfileModal = lazy(() => import('./components/ProfileModal'));

function TabLoadingFallback() {
  return (
    <div className="flex items-center justify-center h-64 text-slate-400 text-xs gap-2">
      <RefreshCw className="w-4 h-4 text-cyan-400 animate-spin" />
      <span>Chargement...</span>
    </div>
  );
}

export default function App() {
  const [profiles, setProfiles] = useState(() => loadInitialProfiles());
  const [activeProfileId, setActiveProfileId] = useState(() => {
    return localStorage.getItem('freepad_active_profile_id') || 'profile-default';
  });

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) || profiles[0],
    [profiles, activeProfileId]
  );
  const sounds = activeProfile?.sounds || [];
  const categories = activeProfile?.categories || DEFAULT_CATEGORIES;

  const updateProfileById = useCallback((targetProfileId, updater) => {
    setProfiles((prev) =>
      prev.map((p) => (p.id === targetProfileId ? updater(p) : p))
    );
  }, []);

  const setSounds = useCallback((updater, targetProfileId) => {
    setProfiles((prev) =>
      prev.map((p) => {
        const id = targetProfileId || activeProfileId;
        if (p.id !== id) return p;
        const nextSounds = typeof updater === 'function' ? updater(p.sounds) : updater;
        return { ...p, sounds: nextSounds };
      })
    );
  }, [activeProfileId]);

  const setCategories = useCallback((updater, targetProfileId) => {
    setProfiles((prev) =>
      prev.map((p) => {
        const id = targetProfileId || activeProfileId;
        if (p.id !== id) return p;
        const nextCats = typeof updater === 'function' ? updater(p.categories) : updater;
        return { ...p, categories: normalizeCategories(nextCats) };
      })
    );
  }, [activeProfileId]);

  const [activeCategory, setActiveCategory] = useState('Tous les sons');
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState('grid'); // 'grid' | 'table' | 'myinstants' | 'voicemod' | 'tts' | 'aicall'
  const [aiCallNavState, setAiCallNavState] = useState(() => ({
    isActive: aiCallEngine.isActive,
    status: aiCallEngine.status,
    isPaused: aiCallEngine.isPaused,
    pauseRemainingSec: aiCallEngine.pauseRemainingSec
  }));

  // Audio Playback state (live currentTime/duration live inside VolumeControls to avoid 60 FPS App re-renders)
  const [currentPlayingId, setCurrentPlayingId] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isPaused, setIsPaused] = useState(false);

  // Audio Settings & Devices
  const [headphonesVol, setHeadphonesVol] = useState(0.8);
  const [micVol, setMicVol] = useState(1.0);
  const [isNormalized, setIsNormalized] = useState(true);
  const [isLooping, setIsLooping] = useState(false);
  const [audioDevices, setAudioDevices] = useState([]);
  const [audioInputDevices, setAudioInputDevices] = useState([]);
  const [localOutput, setLocalOutput] = useState(() => {
    return localStorage.getItem('freepad_local_output') || 'default';
  });
  const [broadcastOutput, setBroadcastOutput] = useState(() => {
    return localStorage.getItem('freepad_broadcast_output') || 'default';
  });
  const [selectedMicInput, setSelectedMicInput] = useState(() => {
    return localStorage.getItem('freepad_selected_mic') || '';
  });
  const [isMicPassthrough, setIsMicPassthrough] = useState(true);
  const [realMicVol, setRealMicVol] = useState(1.0);

  // Injection Mode: 'direct' (APO bridge directly into microphone)
  const [injectionMode, setInjectionMode] = useState(() => {
    return localStorage.getItem('freepad_injection_mode') || 'direct';
  });
  const [loudnessBoost, setLoudnessBoost] = useState(() => {
    const saved = localStorage.getItem('freepad_loudness_boost');
    return saved ? parseFloat(saved) : 1.4;
  });

  // Instant Replay Discord / Rolling Buffer State
  const [isReplayListening, setIsReplayListening] = useState(false);
  const [clipDuration, setClipDuration] = useState(5); // 5s or 10s
  const [replaySource, setReplaySource] = useState('loopback'); // 'loopback' | 'mic'
  const [includeMicInClip, setIncludeMicInClip] = useState(() => {
    return localStorage.getItem('freepad_clip_include_mic') !== 'false';
  });
  const [toast, setToast] = useState(null);
  const toastTimeoutRef = useRef(null);

  // Direct APO Driver Status (Zero VB-Cable - Fait par zioti)
  const [isApoInstalled, setIsApoInstalled] = useState(true);
  const [isInstallingApo, setIsInstallingApo] = useState(false);
  const [apoBannerMsg, setApoBannerMsg] = useState('');
  const [showDiscordTip, setShowDiscordTip] = useState(() => !localStorage.getItem('freepad_hide_discord_tip'));

  const showToast = (message, type = 'info') => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToast({ message, type });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
    }, 4500);
  };

  // Modals
  const [hotkeySound, setHotkeySound] = useState(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isRemoteModalOpen, setIsRemoteModalOpen] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [trimmingSound, setTrimmingSound] = useState(null);
  const [isRemixModalOpen, setIsRemixModalOpen] = useState(false);
  const [profileModalState, setProfileModalState] = useState({
    isOpen: false,
    mode: 'create',
    profile: null,
  });

  // Zero-delay mandatory auto-updater state
  const [updateState, setUpdateState] = useState(() => ({
    status: window.electronAPI?.getUpdateState ? 'checking' : 'up-to-date',
    mandatory: false,
    checked: !window.electronAPI?.getUpdateState,
    currentVersion: '',
    version: null,
    releaseName: '',
    releaseNotes: '',
    downloadUrl: '',
    progress: null,
    error: null,
    installAt: null,
  }));

  const isUpdateLocked =
    updateState.status === 'checking' ||
    (Boolean(updateState.mandatory) &&
      updateState.status !== 'up-to-date' &&
      updateState.status !== 'offline');
  const isUpdateLockedRef = useRef(isUpdateLocked);
  isUpdateLockedRef.current = isUpdateLocked;

  useEffect(() => {
    if (!window.electronAPI) return;
    let mounted = true;

    const unregState = window.electronAPI.onUpdateState?.((state) => {
      if (!mounted || !state) return;
      setUpdateState(state);
    });

    if (window.electronAPI.getUpdateState) {
      window.electronAPI.getUpdateState()
        .then((state) => {
          if (mounted && state) setUpdateState(state);
        })
        .catch(() => {
          if (mounted) {
            setUpdateState((prev) => ({ ...prev, status: 'offline', mandatory: false, checked: true }));
          }
        });
    }

    return () => {
      mounted = false;
      if (unregState) unregState();
    };
  }, []);

  // Immediately stop playback if a mandatory update locks the app
  useEffect(() => {
    if (isUpdateLocked && updateState.mandatory) {
      soundEngine.stop();
    }
  }, [isUpdateLocked, updateState.mandatory]);

  // Instant Remix F7 Global Trigger (lazy-loads InstantRemixEngine only when triggered!)
  useEffect(() => {
    if (!window.electronAPI) return;
    const unregRemix = window.electronAPI.onTriggerInstantRemix?.(async () => {
      if (isUpdateLockedRef.current) return;
      showToast("Remix en cours dans ton micro !", "info");
      try {
        const { default: instantRemixEngine } = await import('./audio/InstantRemixEngine');
        const res = await instantRemixEngine.triggerRemix({ style: 'drill', captureSeconds: 2.5 });
        if (!res?.success && res?.error) {
          showToast(`Erreur remix: ${res.error}`, "error");
        }
      } catch (err) {
        showToast(`Erreur remix: ${err?.message || err}`, "error");
      }
    });
    return () => {
      if (unregRemix) unregRemix();
    };
  }, []);

  // Drag & drop (external files + internal reordering/routing)
  const [isDragging, setIsDragging] = useState(false);
  const [activeDrag, setActiveDrag] = useState(null);
  const fileInputRef = useRef(null);
  const isDiskLoadedRef = useRef(false);
  const [isDiskLoaded, setIsDiskLoaded] = useState(false);
  const logoBackfillAttemptedRef = useRef(new Set());
  const logoBackfillRunningRef = useRef(false);

  // Hydrate full library from %APPDATA%/FreePad/library.json (no 5MB localStorage limit)
  useEffect(() => {
    let mounted = true;
    const hydrateFromDisk = async () => {
      if (!window.electronAPI?.loadLibraryData) {
        isDiskLoadedRef.current = true;
        setIsDiskLoaded(true);
        return;
      }
      try {
        const res = await window.electronAPI.loadLibraryData();
        if (!mounted) return;
        if (res?.success && res.exists && Array.isArray(res.data?.profiles) && res.data.profiles.length > 0) {
          const normalizedProfiles = res.data.profiles.map((p, idx) => ({
            ...p,
            id: p.id || `profile-${idx + 1}`,
            name: p.name || `Page ${idx + 1}`,
            icon: p.icon || '🎛️',
            color: p.color || 'indigo',
            hotkey: p.hotkey || '',
            sounds: Array.isArray(p.sounds) ? p.sounds : [],
            categories: normalizeCategories(p.categories || DEFAULT_CATEGORIES),
          }));
          setProfiles(normalizedProfiles);
          if (res.data.activeProfileId && normalizedProfiles.some((p) => p.id === res.data.activeProfileId)) {
            setActiveProfileId(res.data.activeProfileId);
          }
          isDiskLoadedRef.current = true;
          setIsDiskLoaded(true);
        } else {
          // First run after upgrade: migrate current localStorage state to library.json
          isDiskLoadedRef.current = true;
          setIsDiskLoaded(true);
          const compacted = compactProfilesForStorage(profiles);
          window.electronAPI.saveLibraryData?.({
            profiles: compacted,
            activeProfileId,
          }).catch(() => {});
        }
      } catch (e) {
        console.warn('hydrateFromDisk error:', e);
        isDiskLoadedRef.current = true;
        setIsDiskLoaded(true);
      }
    };
    hydrateFromDisk();
    return () => {
      mounted = false;
    };
  }, []);

  // Automatically recover and cache missing logos for existing Voicemod sounds (deferred & batched)
  useEffect(() => {
    if (isUpdateLocked || !isDiskLoaded || logoBackfillRunningRef.current) return;
    if (!window.electronAPI?.resolveVoicemodImage) return;

    const missing = [];
    for (const profile of profiles) {
      for (const sound of profile.sounds || []) {
        if (
          isVoicemodSound(sound) &&
          !hasSoundImage(sound) &&
          !logoBackfillAttemptedRef.current.has(sound.id)
        ) {
          missing.push({ profileId: profile.id, sound });
        }
      }
    }

    if (missing.length === 0) return;

    let cancelled = false;
    const startTimer = setTimeout(() => {
      if (cancelled || logoBackfillRunningRef.current) return;
      logoBackfillRunningRef.current = true;
      missing.forEach((item) => logoBackfillAttemptedRef.current.add(item.sound.id));

      (async () => {
        const pendingUpdates = [];
        const flushUpdates = () => {
          if (pendingUpdates.length === 0) return;
          const batch = pendingUpdates.splice(0, pendingUpdates.length);
          const bySoundKey = new Map(batch.map((u) => [`${u.profileId}::${u.soundId}`, u]));
          setProfiles((prev) =>
            prev.map((p) => {
              let changed = false;
              const nextSounds = (p.sounds || []).map((s) => {
                const upd = bySoundKey.get(`${p.id}::${s.id}`);
                if (!upd || hasSoundImage(s)) return s;
                changed = true;
                return {
                  ...s,
                  image: upd.imagePath || upd.remoteImageUrl,
                  imagePath: upd.imagePath || s.imagePath || '',
                  imageSourceUrl: upd.remoteImageUrl || s.imageSourceUrl || '',
                  voicemodId: s.voicemodId || upd.voicemodId || '',
                  sourceUrl: s.sourceUrl || upd.sourceUrl || '',
                };
              });
              return changed ? { ...p, sounds: nextSounds } : p;
            })
          );
        };

        let updatedCount = 0;
        try {
          for (const item of missing) {
            if (cancelled) break;
            try {
              const res = await window.electronAPI.resolveVoicemodImage({
                title: item.sound.title,
                duration: item.sound.duration,
                sourceUrl: item.sound.sourceUrl,
                voicemodId: item.sound.voicemodId,
              });
              if (res?.success && (res.imagePath || res.remoteImageUrl)) {
                updatedCount++;
                pendingUpdates.push({
                  profileId: item.profileId,
                  soundId: item.sound.id,
                  imagePath: res.imagePath,
                  remoteImageUrl: res.remoteImageUrl,
                  voicemodId: res.voicemodId,
                  sourceUrl: res.sourceUrl,
                });
                if (pendingUpdates.length >= 4) flushUpdates();
              }
            } catch (err) {
              console.warn('Voicemod logo backfill item warning:', err);
            }
            await new Promise((r) => setTimeout(r, 120));
          }
          flushUpdates();
          if (updatedCount > 0 && !cancelled) {
            showToast(
              `${updatedCount} logo${updatedCount > 1 ? 's' : ''} Voicemod ajouté${updatedCount > 1 ? 's' : ''} à votre soundboard !`,
              'success'
            );
          }
        } finally {
          logoBackfillRunningRef.current = false;
        }
      })();
    }, 1500);

    return () => {
      cancelled = true;
      clearTimeout(startTimer);
    };
  }, [isUpdateLocked, isDiskLoaded, profiles]);

  // Debounced persistence (avoids triple sync write & double compaction on every state change)
  const latestPersistRef = useRef({ profiles, activeProfileId });
  latestPersistRef.current = { profiles, activeProfileId };
  const persistTimerRef = useRef(null);

  const flushPersistNow = useCallback(() => {
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    if (!isDiskLoadedRef.current) return;
    const { profiles: p, activeProfileId: apId } = latestPersistRef.current;
    const compacted = compactProfilesForStorage(p);
    safePersistToLocalStorage(compacted, apId, true);
    if (window.electronAPI?.saveLibraryData) {
      window.electronAPI.saveLibraryData({
        profiles: compacted,
        activeProfileId: apId,
      }).catch((err) => console.warn('saveLibraryData error:', err));
    }
  }, []);

  useEffect(() => {
    if (!isDiskLoadedRef.current) return;
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      flushPersistNow();
    }, 250);
    return () => {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    };
  }, [profiles, activeProfileId, flushPersistNow]);

  useEffect(() => {
    window.addEventListener('beforeunload', flushPersistNow);
    return () => window.removeEventListener('beforeunload', flushPersistNow);
  }, [flushPersistNow]);

  useEffect(() => {
    try {
      localStorage.setItem('freepad_active_profile_id', activeProfileId);
    } catch { /* ignore */ }
  }, [activeProfileId]);

  useEffect(() => {
    // 100% Direct Driver Mode (Zero VB-Cable - Fait par zioti)
    localStorage.setItem('freepad_injection_mode', 'direct');
    soundEngine.setSoundpadMode(true);
  }, []);

  // Monitor Direct APO Driver Status (smart polling: 6s if missing, 30s if installed + on focus)
  useEffect(() => {
    if (isUpdateLocked) return;
    let mounted = true;
    const checkApo = async () => {
      if (window.electronAPI && typeof window.electronAPI.checkApoStatus === 'function') {
        try {
          const res = await window.electronAPI.checkApoStatus();
          if (mounted && res) {
            setIsApoInstalled(!!res.isAvailable);
          }
        } catch (e) {
          console.warn("checkApoStatus error:", e);
        }
      }
    };
    checkApo();
    const interval = setInterval(checkApo, isApoInstalled ? 30000 : 6000);
    window.addEventListener('focus', checkApo);
    return () => {
      mounted = false;
      clearInterval(interval);
      window.removeEventListener('focus', checkApo);
    };
  }, [isUpdateLocked, isApoInstalled]);

  const handleQuickInstallApo = async () => {
    setIsInstallingApo(true);
    setApoBannerMsg("Installation du pilote micro en cours... Accepte la fenêtre Windows (UAC) !");
    try {
      if (window.electronAPI && typeof window.electronAPI.installApoDriver === 'function') {
        const res = await window.electronAPI.installApoDriver();
        if (res && res.success) {
          setApoBannerMsg("Configuration du pilote sur vos microphones...");
          setTimeout(async () => {
            const check = await window.electronAPI.checkApoStatus();
            if (check && check.isAvailable) {
              setIsApoInstalled(true);
              setApoBannerMsg("Pilote micro activé ! Vos sons entrent directement dans Discord.");
              setTimeout(() => setApoBannerMsg(''), 5000);
            } else {
              setApoBannerMsg("Si Windows a demandé confirmation, redémarrez FreePad pour valider.");
            }
            setIsInstallingApo(false);
          }, 3500);
          return;
        }
      }
    } catch (e) {
      console.warn("installApo error:", e);
    }
    setIsInstallingApo(false);
  };

  // Ensure AudioContext is running on user interaction
  useEffect(() => {
    const unlockAudio = () => {
      if (soundEngine && soundEngine.ctx && soundEngine.ctx.state === 'suspended') {
        soundEngine.ctx.resume().catch(() => {});
      }
      if (soundEngine && soundEngine.broadcastCtx && soundEngine.broadcastCtx.state === 'suspended') {
        soundEngine.broadcastCtx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem('freepad_loudness_boost', loudnessBoost.toString());
    soundEngine.setLoudnessBoost(loudnessBoost);
  }, [loudnessBoost]);

  useEffect(() => {
    localStorage.setItem('freepad_local_output', localOutput);
    soundEngine.setOutputDevice('local', localOutput);
  }, [localOutput]);

  useEffect(() => {
    localStorage.setItem('freepad_broadcast_output', broadcastOutput);
    soundEngine.setOutputDevice('broadcast', broadcastOutput);
  }, [broadcastOutput]);

  const didScanDevicesRef = useRef(false);

  useEffect(() => {
    if (!selectedMicInput || !didScanDevicesRef.current || isUpdateLocked) return;
    localStorage.setItem('freepad_selected_mic', selectedMicInput);
    const timer = setTimeout(() => {
      if (selectedMicInput === 'none') {
        soundEngine.toggleMicPassthrough(false);
      } else {
        const micObj = audioInputDevices.find(d => d.deviceId === selectedMicInput);
        soundEngine.toggleMicPassthrough(
          isMicPassthrough,
          selectedMicInput,
          micObj?.label || '',
          false
        );
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [selectedMicInput, isMicPassthrough, audioInputDevices, isUpdateLocked]);

  // Deferred mic scan so first paint is instantaneous (and skipped while mandatory update locks app)
  useEffect(() => {
    if (isUpdateLocked || didScanDevicesRef.current) return;
    didScanDevicesRef.current = true;
    const timer = setTimeout(async () => {
      try {
        if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach(t => t.stop());
        }
      } catch (err) {
        console.warn("Mic permission prompt:", err);
      }

      if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const outputs = devices.filter(d => d.kind === 'audiooutput');
          const inputs = devices.filter(d => d.kind === 'audioinput');

          setAudioDevices(outputs);
          setAudioInputDevices(inputs);

          const isVirtualDevice = (lbl) => {
            const s = (lbl || '').toLowerCase();
            return s.includes('cable') || s.includes('vb-audio') || s.includes('voicemeeter') ||
                   s.includes('virtual') || s.includes('stereo mix') || s.includes('mixage');
          };

          const savedMic = localStorage.getItem('freepad_selected_mic');
          const currentMicObj = inputs.find(d => d.deviceId === savedMic);

          const physicalMics = inputs.filter(d => !isVirtualDevice(d.label) && d.deviceId !== 'default' && d.deviceId !== 'communications');
          const fallbackMics = inputs.filter(d => !isVirtualDevice(d.label));
          const bestRealMic = physicalMics[0] || fallbackMics[0] || inputs.find(d => d.deviceId !== 'default') || inputs[0] || null;

          const needsAutoSelect = !savedMic ||
                                  savedMic === 'default' ||
                                  !currentMicObj ||
                                  isVirtualDevice(currentMicObj.label);

          if (needsAutoSelect && bestRealMic) {
            setSelectedMicInput(bestRealMic.deviceId);
            localStorage.setItem('freepad_selected_mic', bestRealMic.deviceId);
            soundEngine.toggleMicPassthrough(isMicPassthrough, bestRealMic.deviceId, bestRealMic.label, true);
          } else if (currentMicObj) {
            soundEngine.toggleMicPassthrough(isMicPassthrough, currentMicObj.deviceId, currentMicObj.label, false);
          }

          const savedBroadcast = localStorage.getItem('freepad_broadcast_output');
          if (!savedBroadcast || savedBroadcast === 'default') {
            const virtualOut = outputs.find(d => {
              const l = (d.label || '').toLowerCase();
              return (l.includes('cable') || l.includes('vb-audio') || l.includes('freepad') || l.includes('virtual')) && !l.includes('steam');
            });
            if (virtualOut) {
              setBroadcastOutput(virtualOut.deviceId);
              soundEngine.setOutputDevice('broadcast', virtualOut.deviceId);
            }
          }
        } catch (e) {
          console.warn("Device enumeration:", e);
        }
      }
    }, 60);

    return () => clearTimeout(timer);
  }, [isUpdateLocked]);

  // Configure SoundEngine callbacks (no onTimeUpdate here — VolumeControls subscribes directly!)
  useEffect(() => {
    soundEngine.onStateChange = () => {
      setIsPlaying(soundEngine.isPlaying);
      setIsPaused(soundEngine.isPaused);
      setCurrentPlayingId(soundEngine.currentSoundId);
    };

    soundEngine.onEnded = () => {
      setIsPlaying(false);
      setIsPaused(false);
      setCurrentPlayingId(null);
    };

    return () => {
      soundEngine.onStateChange = null;
      soundEngine.onEnded = null;
    };
  }, []);

  // Sync audioClipRecorder status (deferred until update gate clears)
  useEffect(() => {
    if (isUpdateLocked) return;
    audioClipRecorder.onStatusChange = (status) => {
      setIsReplayListening(status === 'listening');
    };
    audioClipRecorder.checkNativeStatus().then((active) => {
      if (active) setIsReplayListening(true);
      else {
        audioClipRecorder.startListening('loopback').then(() => {
          setIsReplayListening(true);
        }).catch(() => {});
      }
    });
    return () => {
      audioClipRecorder.onStatusChange = null;
    };
  }, [isUpdateLocked]);

  const handleToggleReplayListening = async () => {
    try {
      if (audioClipRecorder.isListening()) {
        audioClipRecorder.stopListening();
        setIsReplayListening(false);
        showToast("Écoute Discord en pause.", "info");
      } else {
        await audioClipRecorder.startListening(replaySource, replaySource === 'mic' ? selectedMicInput : null);
        setIsReplayListening(true);
        showToast("Écoute Discord active ! Appuyez sur F8 pour clipper.", "success");
      }
    } catch (err) {
      setIsReplayListening(false);
      showToast("Erreur écoute audio : " + (err.message || err), "error");
    }
  };

  const handleToggleIncludeMicInClip = () => {
    const nextVal = !includeMicInClip;
    setIncludeMicInClip(nextVal);
    audioClipRecorder.setIncludeMic(nextVal);
    showToast(
      nextVal
        ? "Microphone activé : votre voix sera incluse dans les clips."
        : "Microphone coupé : seul le flux Discord / jeu sera capturé.",
      "info"
    );
  };

  const handleInstantClip = async (seconds = 5) => {
    try {
      if (!audioClipRecorder.isListening()) {
        showToast("Démarrage de l'écoute Discord... Ré-appuyez sur F8 dans quelques secondes !", "info");
        await audioClipRecorder.startListening(replaySource, replaySource === 'mic' ? selectedMicInput : null);
        setIsReplayListening(true);
        return;
      }

      showToast(`Découpage des ${seconds} dernières secondes...`, "info");
      const newClip = await audioClipRecorder.clipLastSeconds(seconds);

      setSounds((prev) => [newClip, ...prev]);

      setCategories((prev) => {
        if (!prev.includes('Mes Clips')) {
          return ['Tous les sons', 'Mes Clips', ...prev.filter(c => c !== 'Tous les sons')];
        }
        return prev;
      });
      setActiveCategory('Mes Clips');

      showToast(`Clip de ${seconds}s enregistré ! Rejouez-le ou téléchargez-le sur votre PC.`, "success");
    } catch (err) {
      console.warn("Clip error:", err);
      showToast(err.message || "Erreur lors du découpage du clip.", "error");
    }
  };

  const handleExportSound = async (sound) => {
    if (!sound) return;
    try {
      if (window.electronAPI && typeof window.electronAPI.exportAudioFile === 'function') {
        const res = await window.electronAPI.exportAudioFile({
          filePath: sound.filePath,
          dataUrl: sound.url,
          title: sound.title || 'clip_freepad',
          ext: sound.filePath ? sound.filePath.split('.').pop() : 'wav'
        });

        if (res && res.canceled) return;

        if (res && res.success) {
          showToast(`Clip "${res.fileName || sound.title}" enregistré sur votre PC !`, "success");
        } else {
          showToast(res?.error || "Erreur lors de l'enregistrement", "error");
        }
        return;
      }

      if (sound.url) {
        const a = document.createElement('a');
        a.href = sound.url;
        const cleanName = (sound.title || 'clip_freepad').replace(/[/\\?%*:|"<>]/g, '_');
        a.download = cleanName.endsWith('.wav') || cleanName.endsWith('.mp3') ? cleanName : `${cleanName}.wav`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showToast(`"${sound.title}" téléchargé !`, "success");
      }
    } catch (err) {
      console.warn("handleExportSound error:", err);
      showToast("Erreur lors du téléchargement : " + err.message, "error");
    }
  };

  // IPC listener for F8 global hotkey
  useEffect(() => {
    if (window.electronAPI?.onTriggerInstantReplay) {
      const cleanup = window.electronAPI.onTriggerInstantReplay(({ duration }) => {
        handleInstantClip(duration || clipDuration);
      });
      return cleanup;
    }
  }, [clipDuration, replaySource, selectedMicInput]);

  // AI Call live status indicator (nav badge) & global hotkey (F9)
  useEffect(() => {
    const unsub = aiCallEngine.subscribe((s) => {
      setAiCallNavState((prev) => {
        if (
          prev.isActive === s.isActive &&
          prev.status === s.status &&
          prev.isPaused === s.isPaused &&
          prev.pauseRemainingSec === s.pauseRemainingSec
        ) {
          return prev;
        }
        return {
          isActive: s.isActive,
          status: s.status,
          isPaused: s.isPaused,
          pauseRemainingSec: s.pauseRemainingSec
        };
      });
    });

    const savedHotkey = aiCallEngine.config?.hotkey;
    if (savedHotkey && savedHotkey !== 'F9' && window.electronAPI?.setAiCallHotkey) {
      window.electronAPI.setAiCallHotkey({ hotkey: savedHotkey }).catch(() => {});
    }

    let cleanupHotkey = null;
    if (window.electronAPI?.onTriggerAiCallToggle) {
      cleanupHotkey = window.electronAPI.onTriggerAiCallToggle(() => {
        if (isUpdateLockedRef.current) return;
        if (!aiCallEngine.isActive) {
          aiCallEngine.start().then((ok) => {
            if (!ok) {
              setViewMode('aicall');
              showToast(aiCallEngine.error || "Configure l'IA en appel avant de démarrer", 'error');
            } else {
              showToast('IA en appel activée !', 'success');
            }
          });
        } else if (aiCallEngine.isPaused) {
          aiCallEngine.resume();
          showToast('IA en appel reprise', 'success');
        } else {
          aiCallEngine.pause(null);
          showToast('IA en appel en pause', 'info');
        }
      });
    }

    return () => {
      unsub();
      if (cleanupHotkey) cleanupHotkey();
    };
  }, []);

  // Sync sounds & categories with Stream Deck Mobile (debounced)
  useEffect(() => {
    if (!isDiskLoaded || !window.electronAPI?.syncRemoteSounds) return;
    const timer = setTimeout(() => {
      window.electronAPI.syncRemoteSounds({ sounds, categories });
    }, 200);
    return () => clearTimeout(timer);
  }, [sounds, categories, isDiskLoaded]);

  // Broadcast playback state to Stream Deck Mobile
  useEffect(() => {
    if (window.electronAPI?.broadcastRemoteState) {
      window.electronAPI.broadcastRemoteState({
        isPlaying,
        soundId: currentPlayingId,
        volume: headphonesVol
      });
    }
  }, [isPlaying, currentPlayingId, headphonesVol]);

  // Remote phone listener
  useEffect(() => {
    if (window.electronAPI?.onRemotePlaySound) {
      const cleanupPlay = window.electronAPI.onRemotePlaySound((soundId) => {
        if (isUpdateLockedRef.current) return;
        const sound = sounds.find((s) => s.id === soundId);
        if (sound) {
          soundEngine.play(sound);
          showToast(`Lancé depuis votre smartphone : "${sound.title}"`, 'info');
        }
      });
      const cleanupStop = window.electronAPI.onRemoteStopSound(() => {
        soundEngine.stop();
        showToast('Arrêté depuis votre smartphone', 'info');
      });
      return () => {
        cleanupPlay();
        cleanupStop();
      };
    }
  }, [sounds]);

  // Global Keyboard listener
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (isUpdateLockedRef.current) return;
      if (e.repeat) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

      if (e.key === 'Escape') {
        e.preventDefault();
        soundEngine.stop();
        return;
      }

      if (e.key === 'F8') {
        e.preventDefault();
        handleInstantClip(clipDuration);
        return;
      }

      if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && profiles.length > 1) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const currentIdx = Math.max(0, profiles.findIndex((p) => p.id === activeProfile?.id));
          const delta = e.key === 'ArrowRight' ? 1 : -1;
          const nextIdx = (currentIdx + delta + profiles.length) % profiles.length;
          const nextProfile = profiles[nextIdx];
          if (nextProfile) {
            handleSelectProfile(nextProfile.id, true);
          }
          return;
        }
      }

      const pressedCombo = formatHotkeyEvent(e);
      if (!pressedCombo) return;

      const matchedProfile = profiles.find(
        (p) => p.hotkey && p.hotkey.toLowerCase() === pressedCombo.toLowerCase()
      );
      if (matchedProfile) {
        e.preventDefault();
        handleSelectProfile(matchedProfile.id, true);
        return;
      }

      const matchedSound = sounds.find((s) => s.hotkey && s.hotkey.toLowerCase() === pressedCombo.toLowerCase());
      if (matchedSound) {
        e.preventDefault();
        if (currentPlayingId === matchedSound.id && isPlaying) {
          soundEngine.stop();
        } else {
          soundEngine.play(matchedSound);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [sounds, profiles, activeProfile?.id, currentPlayingId, isPlaying, clipDuration]);

  const filteredSounds = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return sounds.filter((s) => {
      const matchesCategory = activeCategory === 'Tous les sons' || s.category === activeCategory;
      if (!matchesCategory) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        (s.hotkey && s.hotkey.toLowerCase().includes(q))
      );
    });
  }, [sounds, activeCategory, searchQuery]);

  const existingSoundUrls = useMemo(
    () => sounds.flatMap((s) => [s.url, s.sourceUrl].filter(Boolean)),
    [sounds]
  );

  const currentSound = useMemo(
    () => sounds.find((s) => s.id === currentPlayingId),
    [sounds, currentPlayingId]
  );

  const handlePlaySound = useCallback(async (sound) => {
    if (isUpdateLockedRef.current) return;
    const ok = await soundEngine.play(sound);
    if (!ok) {
      const isDeadBlob = typeof sound.url === 'string' && sound.url.startsWith('blob:') && !sound.filePath;
      if (isDeadBlob && window.electronAPI?.openAudioDialog && window.electronAPI?.saveLocalSound) {
        const shouldRelink = window.confirm(
          `Le son "${sound.title}" utilisait un lien temporaire d'une ancienne version et a expiré.\n\nVoulez-vous sélectionner le fichier audio sur votre PC pour le réparer définitivement ?`
        );
        if (shouldRelink) {
          try {
            const paths = await window.electronAPI.openAudioDialog();
            const pickedPath = paths && paths[0];
            if (pickedPath) {
              const saved = await window.electronAPI.saveLocalSound({ sourcePath: pickedPath });
              if (saved?.success && saved.filePath) {
                const repairedSound = { ...sound, url: saved.filePath, filePath: saved.filePath };
                setSounds((prev) => prev.map((s) => (s.id === sound.id ? repairedSound : s)));
                showToast(`"${sound.title}" réparé et sauvegardé définitivement !`, 'success');
                await soundEngine.play(repairedSound);
                return;
              }
            }
          } catch (err) {
            console.warn('Relink error:', err);
          }
        }
        return;
      }

      alert(`Impossible de lire le son "${sound.title}". Le fichier ou l'URL est inaccessible.`);
    }
  }, [setSounds]);

  const handlePlayPause = useCallback(async () => {
    if (isUpdateLockedRef.current || !currentSound) return;
    if (isPlaying) {
      soundEngine.pause();
    } else if (isPaused) {
      soundEngine.resume(currentSound);
    } else {
      const ok = await soundEngine.play(currentSound);
      if (!ok) {
        alert(`Impossible de lire le son "${currentSound.title}".`);
      }
    }
  }, [currentSound, isPlaying, isPaused]);

  const handleStop = useCallback(() => soundEngine.stop(), []);

  const handleAddFiles = async (files, options = {}) => {
    const targetProfileId = options.targetProfileId || activeProfile?.id || activeProfileId;
    const targetProfileObj = profiles.find((p) => p.id === targetProfileId) || activeProfile;
    const fallbackCat = activeCategory === 'Tous les sons' ? 'Mes sons' : activeCategory;
    const targetCat =
      options.targetCategory && options.targetCategory !== 'Tous les sons'
        ? options.targetCategory
        : targetProfileId === activeProfile?.id
        ? fallbackCat
        : 'Mes sons';

    const allFiles = Array.from(files || []);
    const splFiles = allFiles.filter((f) => /\.(spl|xml)$/i.test(f.name || ''));
    splFiles.forEach((splFile) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          const parsed = parseSpl(ev.target.result);
          setSounds((prev) => [...prev, ...parsed.sounds], targetProfileId);
          setCategories((prev) => Array.from(new Set([...prev, ...parsed.categories])), targetProfileId);
          showToast(`${parsed.sounds.length} sons importés depuis ${splFile.name} !`, 'success');
        } catch (err) {
          showToast(`Erreur .spl : ${err.message}`, 'error');
        }
      };
      reader.readAsText(splFile);
    });

    const audioFiles = allFiles.filter((file) => {
      const name = (file.name || '').toLowerCase();
      return (
        file.type.startsWith('audio/') ||
        /\.(mp3|wav|ogg|m4a|flac|aac|webm|opus)$/.test(name)
      );
    });

    if (audioFiles.length === 0) return;

    const newSounds = [];
    const persistJobs = [];

    audioFiles.forEach((file, i) => {
      const tempObjectUrl = URL.createObjectURL(file);
      const fileName = file.name.replace(/\.[^/.]+$/, "");
      const soundId = `sound-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`;
      const nativePath =
        (window.electronAPI?.getPathForFile && window.electronAPI.getPathForFile(file)) ||
        file.path ||
        '';

      newSounds.push({
        id: soundId,
        title: fileName,
        artist: '',
        url: nativePath || tempObjectUrl,
        filePath: nativePath,
        duration: '...',
        hotkey: '',
        category: targetCat,
        addedOn: new Date().toISOString().split('T')[0],
        volumeMultiplier: 1.0,
      });

      const tempAudio = new Audio(tempObjectUrl);
      const cleanupTemp = () => {
        try { URL.revokeObjectURL(tempObjectUrl); } catch { /* ignore */ }
      };
      tempAudio.addEventListener('loadedmetadata', () => {
        const m = Math.floor(tempAudio.duration / 60);
        const s = Math.floor(tempAudio.duration % 60);
        const formatted = `${m}:${s < 10 ? '0' : ''}${s}`;
        setSounds(
          (prev) => prev.map((snd) => (snd.id === soundId ? { ...snd, duration: formatted } : snd)),
          targetProfileId
        );
        cleanupTemp();
      });
      tempAudio.addEventListener('error', cleanupTemp);

      // Copy the audio file permanently into %APPDATA%/FreePad/sounds/library so it survives restarts & file moves
      if (window.electronAPI?.saveLocalSound) {
        const job = (async () => {
          try {
            let res;
            if (nativePath) {
              res = await window.electronAPI.saveLocalSound({
                sourcePath: nativePath,
                fileName: file.name,
              });
            } else {
              const ab = await file.arrayBuffer();
              res = await window.electronAPI.saveLocalSound({
                fileName: file.name,
                bytes: new Uint8Array(ab),
              });
            }
            if (res?.success && res.filePath) {
              setSounds(
                (prev) =>
                  prev.map((snd) =>
                    snd.id === soundId ? { ...snd, url: res.filePath, filePath: res.filePath } : snd
                  ),
                targetProfileId
              );
            }
          } catch (err) {
            console.warn('saveLocalSound error:', err);
          }
        })();
        persistJobs.push(job);
      }
    });

    setSounds((prev) => [...prev, ...newSounds], targetProfileId);
    if (targetCat && !targetProfileObj?.categories?.includes(targetCat)) {
      setCategories((prev) => [...prev, targetCat], targetProfileId);
    }

    Promise.all(persistJobs).catch(() => {});

    if (options.targetProfileId || options.targetCategory) {
      const targetName = targetProfileObj?.name || 'Page';
      showToast(
        `${newSounds.length} son${newSounds.length > 1 ? 's' : ''} ajouté${newSounds.length > 1 ? 's' : ''} dans ${targetName} (${targetCat})`,
        'success'
      );
    }
  };

  // --- Profiles / Pages & Advanced Drag & Drop Handlers ---
  const handleSelectProfile = (profileId, notify = false) => {
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;
    setActiveProfileId(target.id);
    if (!target.categories.includes(activeCategory)) {
      setActiveCategory('Tous les sons');
    }
    if (notify) {
      showToast(`Page active : ${target.icon} ${target.name}`, 'info');
    }
  };

  const handleSaveProfile = ({ name, icon, color, hotkey, cloneCurrent }) => {
    if (profileModalState.mode === 'edit' && profileModalState.profile) {
      const targetId = profileModalState.profile.id;
      updateProfileById(targetId, (p) => ({ ...p, name, icon, color, hotkey }));
      showToast(`Page "${icon} ${name}" mise à jour !`, 'success');
      return;
    }

    const now = Date.now();
    const newId = `profile-${now}`;
    const clonedSounds = cloneCurrent
      ? sounds.map((s, idx) => ({ ...s, id: `${s.id}-copy-${now}-${idx}` }))
      : [];
    const clonedCategories = cloneCurrent ? [...categories] : [...DEFAULT_CATEGORIES];

    const newProfile = {
      id: newId,
      name,
      icon,
      color,
      hotkey,
      sounds: clonedSounds,
      categories: normalizeCategories(clonedCategories),
    };

    setProfiles((prev) => [...prev, newProfile]);
    setActiveProfileId(newId);
    setActiveCategory('Tous les sons');
    showToast(`Page "${icon} ${name}" créée !`, 'success');
  };

  const handleDuplicateProfile = (profileId) => {
    const source = profiles.find((p) => p.id === profileId);
    if (!source) return;
    const now = Date.now();
    const newId = `profile-${now}`;
    const copy = {
      ...source,
      id: newId,
      name: `${source.name} (copie)`,
      hotkey: '',
      sounds: source.sounds.map((s, idx) => ({ ...s, id: `${s.id}-copy-${now}-${idx}` })),
      categories: [...source.categories],
    };
    setProfiles((prev) => [...prev, copy]);
    setActiveProfileId(newId);
    setActiveCategory('Tous les sons');
    showToast(`Page "${source.name}" dupliquée !`, 'success');
  };

  const handleDeleteProfile = (profileId) => {
    if (profiles.length <= 1) return;
    const target = profiles.find((p) => p.id === profileId);
    const remaining = profiles.filter((p) => p.id !== profileId);
    setProfiles(remaining);
    if (activeProfile?.id === profileId && remaining[0]) {
      setActiveProfileId(remaining[0].id);
      setActiveCategory('Tous les sons');
    }
    if (target) {
      showToast(`Page "${target.name}" supprimée.`, 'info');
    }
  };

  const handleReorderProfiles = (draggedId, targetId, position) => {
    setProfiles((prev) => moveItemById(prev, draggedId, targetId, position));
  };

  const handleReorderSound = (draggedId, targetId, position) => {
    setSounds((prev) => moveItemById(prev, draggedId, targetId, position));
  };

  const handleDropSoundToCategory = (soundId, targetCategory) => {
    const soundObj = sounds.find((s) => s.id === soundId);
    if (!soundObj || soundObj.category === targetCategory) return;
    setSounds((prev) =>
      prev.map((s) => (s.id === soundId ? { ...s, category: targetCategory } : s))
    );
    showToast(`"${soundObj.title}" classé dans "${targetCategory}"`, 'success');
  };

  const handleDropSoundToProfile = (soundId, targetProfileId, isCopy) => {
    const sourceProfileId = activeProfile?.id;
    const soundObj = sounds.find((s) => s.id === soundId);
    const targetProfile = profiles.find((p) => p.id === targetProfileId);
    if (!soundObj || !targetProfile) return;

    const targetCat = targetProfile.categories.includes(soundObj.category)
      ? soundObj.category
      : 'Mes sons';

    if (isCopy) {
      const cloned = {
        ...soundObj,
        id: `sound-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        category: targetCat,
      };
      setSounds((prev) => [cloned, ...prev], targetProfileId);
      showToast(`"${soundObj.title}" copié vers ${targetProfile.icon} ${targetProfile.name}`, 'success');
    } else if (targetProfileId !== sourceProfileId) {
      const moved = { ...soundObj, category: targetCat };
      setProfiles((prev) =>
        prev.map((p) => {
          if (p.id === sourceProfileId) {
            return { ...p, sounds: p.sounds.filter((s) => s.id !== soundId) };
          }
          if (p.id === targetProfileId) {
            return { ...p, sounds: [moved, ...p.sounds] };
          }
          return p;
        })
      );
      showToast(`"${soundObj.title}" déplacé vers ${targetProfile.icon} ${targetProfile.name}`, 'success');
    }
  };

  const handleAddCategory = (catName) => {
    if (categories.includes(catName)) {
      setActiveCategory(catName);
      return;
    }
    setCategories((prev) => [...prev, catName]);
    setActiveCategory(catName);
    showToast(`Catégorie "${catName}" ajoutée !`, 'success');
  };

  const handleDeleteCategory = (catName) => {
    if (catName === 'Tous les sons' || catName === 'Mes sons') return;
    setSounds((prev) =>
      prev.map((s) => (s.category === catName ? { ...s, category: 'Mes sons' } : s))
    );
    setCategories((prev) => prev.filter((c) => c !== catName));
    if (activeCategory === catName) {
      setActiveCategory('Tous les sons');
    }
    showToast(`Catégorie "${catName}" supprimée (sons déplacés dans Mes sons).`, 'info');
  };

  const handleReorderCategories = (draggedName, targetName, position) => {
    if (draggedName === 'Tous les sons' || targetName === 'Tous les sons') return;
    setCategories((prev) =>
      normalizeCategories(
        moveItemById(prev, draggedName, targetName, position, (item) => item)
      )
    );
  };

  const handleImportFromMyInstants = (instantSound) => {
    setSounds((prev) => [instantSound, ...prev]);
    if (!categories.includes(instantSound.category)) {
      setCategories((prev) => [...prev, instantSound.category]);
    }
  };

  const handleAddTtsSound = (ttsSound) => {
    setSounds((prev) => [ttsSound, ...prev]);
    if (!categories.includes(ttsSound.category)) {
      setCategories((prev) => [...prev, ttsSound.category]);
    }
  };

  const handleImportMediaSound = (newSound) => {
    setSounds((prev) => [newSound, ...prev]);
    if (!categories.includes(newSound.category)) {
      setCategories((prev) => [...prev, newSound.category]);
    }
    setActiveCategory(newSound.category);
    showToast(`"${newSound.title}" importé dans votre bibliothèque !`, "success");
  };

  const handleSaveTrimmedSound = (newSound, replaceOriginalId) => {
    if (replaceOriginalId) {
      setSounds((prev) => prev.map((s) => (s.id === replaceOriginalId ? newSound : s)));
      showToast(`Son "${newSound.title}" mis à jour !`, "success");
    } else {
      setSounds((prev) => [newSound, ...prev]);
      if (!categories.includes(newSound.category)) {
        setCategories((prev) => [...prev, newSound.category]);
      }
      setActiveCategory(newSound.category);
      showToast(`Son découpé "${newSound.title}" ajouté !`, "success");
    }
  };

  const handleImportSpl = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const xml = event.target.result;
        const parsed = parseSpl(xml);
        setSounds((prev) => [...prev, ...parsed.sounds]);
        setCategories((prev) => Array.from(new Set([...prev, ...parsed.categories])));
        alert(`Succès : ${parsed.sounds.length} sons importés depuis la liste Soundpad !`);
      } catch (err) {
        alert("Erreur lors de la lecture du fichier .spl : " + err.message);
      }
    };
    reader.readAsText(file);
  };

  const handleExportSpl = () => {
    try {
      const xml = exportToSpl(sounds, categories);
      const blob = new Blob([xml], { type: 'text/xml' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `freepad_soundlist_${new Date().toISOString().split('T')[0]}.spl`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert("Erreur lors de l'exportation : " + err.message);
    }
  };

  return (
    <div
      onDragOver={(e) => {
        if (!activeDrag && isExternalFileDrag(e.dataTransfer)) {
          e.preventDefault();
          setIsDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setIsDragging(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        setActiveDrag(null);
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          handleAddFiles(e.dataTransfer.files);
        }
      }}
      className="flex flex-col h-screen max-h-screen bg-[#080a10] text-slate-100 overflow-hidden relative font-['Plus_Jakarta_Sans',sans-serif]"
    >
      {/* Drag & drop overlay */}
      {isDragging && (
        <div className="absolute inset-0 z-50 bg-[#080a10]/90 backdrop-blur-md border-2 border-dashed border-indigo-500 flex flex-col items-center justify-center pointer-events-none animate-in fade-in">
          <Upload className="w-12 h-12 text-indigo-400 animate-bounce mb-2" />
          <h2 className="text-xl font-bold text-white mb-1">Déposez vos fichiers audio ici</h2>
          <p className="text-xs text-slate-400 mb-2">MP3, WAV, OGG, M4A, FLAC acceptés</p>
          <span className="text-[11px] font-medium px-3 py-1 rounded-full bg-indigo-500/20 border border-indigo-500/40 text-indigo-200">
            Destination : {activeProfile?.icon} {activeProfile?.name} • {activeCategory === 'Tous les sons' ? 'Mes sons' : activeCategory}
          </span>
        </div>
      )}

      {/* TOP COMPACT STUDIO HEADER */}
      <header className="h-14 px-4 bg-[#0d1019]/95 backdrop-blur-md border-b border-white/[0.08] flex items-center justify-between gap-3 z-20 shrink-0">
        
        {/* Left: Brand Identity */}
        <div className="flex items-center gap-2.5 shrink-0">
          <div className="w-8 h-8 rounded-lg bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
            <Radio className="w-4 h-4" />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-base font-bold tracking-tight text-white">FreePad</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/10 text-slate-400 font-medium">PRO</span>
            <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/25 text-amber-300 text-[10px] font-semibold tracking-wide">
              <Crown className="w-3 h-3 text-amber-400 fill-amber-400" />
              <span>Fait par zioti</span>
            </div>
          </div>
        </div>

        {/* Center: Clean Segmented View Selector */}
        <nav className="flex items-center bg-black/40 p-1 rounded-xl border border-white/[0.06] shrink-0">
          <button
            onClick={() => setViewMode(viewMode === 'table' ? 'table' : 'grid')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              viewMode === 'grid' || viewMode === 'table'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
            }`}
          >
            <Music2 className="w-3.5 h-3.5" />
            <span>Soundboard</span>
          </button>

          <button
            onClick={() => setViewMode('myinstants')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              viewMode === 'myinstants'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
            }`}
          >
            <Flame className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden sm:inline">MyInstants</span>
          </button>

          <button
            onClick={() => setViewMode('voicemod')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              viewMode === 'voicemod'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
            }`}
          >
            <Radio className="w-3.5 h-3.5 text-cyan-400" />
            <span className="hidden md:inline">Sons Voicemod</span>
          </button>

          <button
            onClick={() => setViewMode('tts')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              viewMode === 'tts'
                ? 'bg-gradient-to-r from-pink-600 to-indigo-600 text-white shadow-xs'
                : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5 text-pink-400" />
            <span className="hidden md:inline">Studio Voix IA</span>
          </button>

          <button
            onClick={() => setViewMode('aicall')}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer relative ${
              viewMode === 'aicall'
                ? 'bg-gradient-to-r from-emerald-600 to-cyan-600 text-white shadow-xs'
                : aiCallNavState.isActive
                  ? 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-300'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
            }`}
            title="Ajouter une IA en direct dans ton appel vocal (écoute continue micro + Discord)"
          >
            <Bot className={`w-3.5 h-3.5 ${aiCallNavState.isActive ? (aiCallNavState.isPaused ? 'text-amber-300' : 'text-emerald-300') : 'text-emerald-400'}`} />
            <span className="hidden md:inline">IA Appel</span>
            {aiCallNavState.isActive && (
              <span className={`w-2 h-2 rounded-full ${aiCallNavState.isPaused ? 'bg-amber-400' : 'bg-emerald-400 animate-pulse'}`} />
            )}
          </button>
        </nav>

        {/* Right: Studio Actions & Tools */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Stream Deck Mobile */}
          <button
            onClick={() => setIsRemoteModalOpen(true)}
            className="px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer"
            title="Contrôler depuis un smartphone (Stream Deck tactile)"
          >
            <Smartphone className="w-3.5 h-3.5 text-cyan-400" />
            <span className="hidden lg:inline">Téléphone</span>
          </button>

          {/* Media URL Importer */}
          <button
            onClick={() => setIsImportModalOpen(true)}
            className="px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer"
            title="Importer directement depuis YouTube, TikTok ou lien audio"
          >
            <SquarePlay className="w-3.5 h-3.5 text-rose-400" />
            <span className="hidden lg:inline">Importer URL</span>
          </button>

          {/* Instant Remix */}
          <button
            onClick={() => setIsRemixModalOpen(true)}
            className="px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer"
            title="Instant Remix (F7)"
          >
            <Flame className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden xl:inline">Remix (F7)</span>
          </button>

          {/* Add Local Sound Button */}
          <button
            onClick={() => fileInputRef.current?.click()}
            className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer active:scale-95 ml-1"
          >
            <Plus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Ajouter</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="audio/*,.spl"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleAddFiles(e.target.files);
                e.target.value = '';
              }
            }}
            className="hidden"
          />

          {/* View Mode Toggle (Grid / List) */}
          {(viewMode === 'grid' || viewMode === 'table') && (
            <div className="flex bg-black/40 border border-white/[0.06] rounded-lg p-0.5 ml-1">
              <button
                onClick={() => setViewMode('grid')}
                className={`p-1 rounded cursor-pointer transition-colors ${
                  viewMode === 'grid' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
                title="Vue Grille"
              >
                <LayoutGrid className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setViewMode('table')}
                className={`p-1 rounded cursor-pointer transition-colors ${
                  viewMode === 'table' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
                }`}
                title="Vue Liste"
              >
                <List className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Settings Button */}
          <button
            onClick={() => setIsSettingsOpen(true)}
            className="p-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-400 hover:text-white transition-colors cursor-pointer ml-1"
            title="Paramètres d'injection micro & sorties"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* DISMISSIBLE BANNERS (COMPACT) */}
      {!isApoInstalled && (
        <div className="bg-amber-950/90 text-amber-200 px-4 py-1.5 border-b border-amber-500/30 flex items-center justify-between text-xs shrink-0">
          <div className="flex items-center gap-2">
            <Zap className="w-3.5 h-3.5 text-amber-400" />
            <span>Activez l'injection micro directe pour diffuser dans Discord sans VB-Cable. Fait par zioti.</span>
          </div>
          <button
            onClick={handleQuickInstallApo}
            disabled={isInstallingApo}
            className="px-2.5 py-0.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-bold cursor-pointer transition-all"
          >
            {isInstallingApo ? "Activation..." : "Activer mon micro"}
          </button>
        </div>
      )}
      {apoBannerMsg && (
        <div className="bg-emerald-950/90 text-emerald-200 border-b border-emerald-500/40 px-4 py-1 text-xs text-center flex items-center justify-center gap-2 shrink-0">
          <CheckCircle className="w-3.5 h-3.5 text-emerald-400" />
          <span>{apoBannerMsg}</span>
        </div>
      )}
      {showDiscordTip && (
        <div className="bg-slate-900/90 text-slate-300 border-b border-white/[0.06] px-4 py-1 text-[11px] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 overflow-hidden truncate">
            <span className="font-semibold text-indigo-400 shrink-0">Conseil Discord :</span>
            <span className="truncate">
              Dans Discord &gt; Voix &amp; Vidéo, désactivez <strong>'Suppression du bruit (Krisp)'</strong> et <strong>'Annulation de l'écho'</strong> pour que vos sons ne soient pas étouffés.
            </span>
          </div>
          <button
            onClick={() => {
              setShowDiscordTip(false);
              localStorage.setItem('freepad_hide_discord_tip', 'true');
            }}
            className="text-slate-400 hover:text-white text-xs px-1.5 py-0.2 rounded hover:bg-white/[0.06] cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* TOAST NOTIFICATION */}
      {toast && (
        <div className="absolute top-16 right-5 z-50 animate-in fade-in slide-in-from-top-2 duration-150 pointer-events-none">
          <div className={`px-3.5 py-2 rounded-xl shadow-xl backdrop-blur-md border flex items-center gap-2 text-xs font-medium ${
            toast.type === 'success'
              ? 'bg-[#0f172a]/95 border-emerald-500/40 text-emerald-200'
              : toast.type === 'error'
              ? 'bg-[#0f172a]/95 border-rose-500/40 text-rose-200'
              : 'bg-[#0f172a]/95 border-indigo-500/40 text-indigo-200'
          }`}>
            {toast.type === 'success' ? (
              <CheckCircle className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            ) : toast.type === 'error' ? (
              <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0 animate-spin" />
            )}
            <span>{toast.message}</span>
          </div>
        </div>
      )}

      {/* PROFILES / PAGES BAR */}
      {(viewMode === 'grid' || viewMode === 'table') && (
        <ProfileBar
          profiles={profiles}
          activeProfileId={activeProfile?.id}
          onSelectProfile={(id) => handleSelectProfile(id, false)}
          onCreateProfile={() => setProfileModalState({ isOpen: true, mode: 'create', profile: null })}
          onEditProfile={(profile) => setProfileModalState({ isOpen: true, mode: 'edit', profile })}
          onReorderProfiles={handleReorderProfiles}
          onDropSoundToProfile={handleDropSoundToProfile}
          onDropFilesToProfile={(files, targetProfileId) => handleAddFiles(files, { targetProfileId })}
          activeDrag={activeDrag}
          onDragStartProfile={(id) => setActiveDrag({ type: 'profile', id })}
          onDragEnd={() => setActiveDrag(null)}
        />
      )}

      {/* COMPACT STUDIO TOOLBAR STRIP (Categories + Search + Instant Replay Clipper) */}
      {(viewMode === 'grid' || viewMode === 'table') && (
        <div className="px-4 py-2 bg-[#0b0e17]/80 border-b border-white/[0.06] flex items-center justify-between gap-3 shrink-0 flex-wrap sm:flex-nowrap">
          
          {/* Left: Category Navigation (with Drag & Drop support) */}
          <CategoryBar
            categories={categories}
            sounds={sounds}
            activeCategory={activeCategory}
            onSelectCategory={setActiveCategory}
            onAddCategory={handleAddCategory}
            onDeleteCategory={handleDeleteCategory}
            onReorderCategories={handleReorderCategories}
            onDropSoundToCategory={handleDropSoundToCategory}
            onDropFilesToCategory={(files, targetCategory) => handleAddFiles(files, { targetCategory })}
            activeDrag={activeDrag}
            onDragStartCategory={(name) => setActiveDrag({ type: 'category', name })}
            onDragEnd={() => setActiveDrag(null)}
          />

          {/* Right Group: Search + Integrated Clipper Capsule */}
          <div className="flex items-center gap-2 shrink-0">
            {/* Search Input */}
            <div className="relative w-40 sm:w-52">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Rechercher..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-black/40 border border-white/[0.08] rounded-lg pl-8 pr-2.5 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
              />
            </div>

            {/* Clipper Capsule */}
            <div className="flex items-center gap-1.5 bg-black/40 px-2 py-0.5 rounded-xl border border-white/[0.06]">
              <button
                onClick={handleToggleReplayListening}
                className={`flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11px] font-semibold transition-all cursor-pointer ${
                  isReplayListening
                    ? 'text-emerald-300 hover:bg-emerald-500/10'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
                }`}
                title={isReplayListening ? "Écoute Discord active (cliquez pour désactiver)" : "Activer l'écoute Discord"}
              >
                <span className={`w-2 h-2 rounded-full ${isReplayListening ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'}`} />
                <span className="hidden md:inline">{isReplayListening ? 'Écoute Discord' : 'Écoute'}</span>
              </button>

              <div className="flex bg-white/[0.04] p-0.5 rounded-md text-[10px] font-mono">
                <button
                  onClick={() => setClipDuration(5)}
                  className={`px-1.5 py-0.5 rounded cursor-pointer ${
                    clipDuration === 5 ? 'bg-indigo-600 text-white font-bold' : 'text-slate-400'
                  }`}
                >
                  5s
                </button>
                <button
                  onClick={() => setClipDuration(10)}
                  className={`px-1.5 py-0.5 rounded cursor-pointer ${
                    clipDuration === 10 ? 'bg-indigo-600 text-white font-bold' : 'text-slate-400'
                  }`}
                >
                  10s
                </button>
              </div>

              {/* Toggle user voice in clips (Fait par zioti) */}
              <button
                onClick={handleToggleIncludeMicInClip}
                className={`flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold transition-all cursor-pointer ${
                  includeMicInClip
                    ? 'text-emerald-300 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30'
                    : 'text-slate-500 hover:text-slate-300 bg-white/[0.02] hover:bg-white/[0.06] border border-white/[0.04]'
                }`}
                title={
                  includeMicInClip
                    ? "Ma voix (micro) est INCLUSE dans le clip. Cliquez pour la couper."
                    : "Ma voix (micro) est COUPÉE du clip. Cliquez pour l'inclure."
                }
              >
                {includeMicInClip ? (
                  <>
                    <Mic className="w-3 h-3 text-emerald-400" />
                    <span className="hidden sm:inline">Ma voix</span>
                  </>
                ) : (
                  <>
                    <MicOff className="w-3 h-3 text-slate-500" />
                    <span className="hidden sm:inline text-slate-500 line-through">Ma voix</span>
                  </>
                )}
              </button>

              <button
                onClick={() => handleInstantClip(clipDuration)}
                className="px-2.5 py-1 rounded-lg bg-rose-500 hover:bg-rose-400 text-white text-[11px] font-bold flex items-center gap-1 transition-all active:scale-95 cursor-pointer shadow-xs"
                title="Clipper les dernières secondes de ce que ton pote vient de dire !"
              >
                <Scissors className="w-3 h-3" />
                <span>Clip {clipDuration}s</span>
                <span className="px-1 py-0.2 rounded bg-black/40 text-[9px] font-mono">F8</span>
              </button>

              <button
                onClick={async () => {
                  if (window.electronAPI?.openClipsFolder) {
                    await window.electronAPI.openClipsFolder();
                    showToast("Dossier des clips ouvert !", "info");
                  }
                }}
                className="p-1 text-slate-400 hover:text-white rounded hover:bg-white/[0.06] transition-colors cursor-pointer"
                title="Ouvrir le dossier des clips sur votre PC"
              >
                <FolderOpen className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

        </div>
      )}

      {/* MAIN CONTENT AREA */}
      <main className="flex-1 min-h-0 p-3 sm:p-4 overflow-y-auto">
        {(viewMode === 'grid' || viewMode === 'table') && activeCategory === 'Mes Clips' && (
          <div className="mb-3 p-3 rounded-xl bg-white/[0.02] border border-white/[0.08] flex items-center justify-between gap-3 animate-in fade-in">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-lg bg-rose-500/10 text-rose-400 border border-rose-500/20">
                <Scissors className="w-4 h-4 text-rose-400" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-white flex items-center gap-2">
                  <span>Mes Clips Discord &amp; Instant Replay</span>
                  <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-rose-500/15 text-rose-300">
                    {filteredSounds.length} clip{filteredSounds.length > 1 ? 's' : ''}
                  </span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Rejouez vos clips en direct dans votre micro ou téléchargez-les avec le bouton 📥.
                </p>
              </div>
            </div>
            <button
              onClick={async () => {
                if (window.electronAPI?.openClipsFolder) {
                  await window.electronAPI.openClipsFolder();
                  showToast("Dossier des clips ouvert !", "info");
                }
              }}
              className="px-3 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5 text-rose-400" />
              <span>Ouvrir le dossier</span>
            </button>
          </div>
        )}

        {viewMode === 'myinstants' ? (
          <Suspense fallback={<TabLoadingFallback />}>
            <MyInstantsTab
              onImportSound={handleImportFromMyInstants}
              existingSoundUrls={existingSoundUrls}
            />
          </Suspense>
        ) : viewMode === 'voicemod' ? (
          <Suspense fallback={<TabLoadingFallback />}>
            <VoicemodTab
              onImportSound={handleImportFromMyInstants}
              existingSoundUrls={existingSoundUrls}
            />
          </Suspense>
        ) : viewMode === 'tts' ? (
          <Suspense fallback={<TabLoadingFallback />}>
            <AiVoiceStudioPanel
              onAddToSoundboard={handleAddTtsSound}
            />
          </Suspense>
        ) : viewMode === 'aicall' ? (
          <Suspense fallback={<TabLoadingFallback />}>
            <AiCallPanel
              audioInputDevices={audioInputDevices}
              onNotify={showToast}
            />
          </Suspense>
        ) : viewMode === 'grid' ? (
          <SoundPadGrid
            sounds={filteredSounds}
            currentPlayingId={currentPlayingId}
            isPlaying={isPlaying}
            onPlay={handlePlaySound}
            onStop={handleStop}
            onEditHotkey={(sound) => setHotkeySound(sound)}
            onDeleteSound={(id) => setSounds((prev) => prev.filter((s) => s.id !== id))}
            onTrimSound={(sound) => setTrimmingSound(sound)}
            onExportSound={handleExportSound}
            onAddSoundClick={() => fileInputRef.current?.click()}
            activeDrag={activeDrag}
            onDragStartSound={(id) => setActiveDrag({ type: 'sound', id })}
            onDragEnd={() => setActiveDrag(null)}
            onReorderSound={handleReorderSound}
          />
        ) : (
          <SoundListTable
            sounds={filteredSounds}
            currentPlayingId={currentPlayingId}
            isPlaying={isPlaying}
            onPlay={handlePlaySound}
            onStop={handleStop}
            onEditHotkey={(sound) => setHotkeySound(sound)}
            onDeleteSound={(id) => setSounds((prev) => prev.filter((s) => s.id !== id))}
            onTrimSound={(sound) => setTrimmingSound(sound)}
            onExportSound={handleExportSound}
            activeDrag={activeDrag}
            onDragStartSound={(id) => setActiveDrag({ type: 'sound', id })}
            onDragEnd={() => setActiveDrag(null)}
            onReorderSound={handleReorderSound}
          />
        )}
      </main>

      {/* BOTTOM PERSISTENT CONTROL BAR */}
      <footer className="p-3 bg-[#080a10] border-t border-white/[0.08] z-20 shrink-0">
        <VolumeControls
          headphonesVol={headphonesVol}
          setHeadphonesVol={setHeadphonesVol}
          micVol={micVol}
          setMicVol={setMicVol}
          isNormalized={isNormalized}
          setIsNormalized={setIsNormalized}
          isLooping={isLooping}
          setIsLooping={setIsLooping}
          isPlaying={isPlaying}
          isPaused={isPaused}
          currentSound={currentSound}
          onPlayPause={handlePlayPause}
          onStop={handleStop}
        />
      </footer>

      {/* LAZY-LOADED MODALS (mounted only when open) */}
      {hotkeySound && (
        <Suspense fallback={null}>
          <HotkeyModal
            sound={hotkeySound}
            isOpen={true}
            onClose={() => setHotkeySound(null)}
            onSave={(soundId, hotkey) => {
              setSounds((prev) =>
                prev.map((s) => (s.id === soundId ? { ...s, hotkey } : s))
              );
            }}
          />
        </Suspense>
      )}

      {isSettingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            isOpen={true}
            onClose={() => setIsSettingsOpen(false)}
            onImportSpl={handleImportSpl}
            onExportSpl={handleExportSpl}
            audioDevices={audioDevices}
            audioInputDevices={audioInputDevices}
            localOutput={localOutput}
            setLocalOutput={setLocalOutput}
            broadcastOutput={broadcastOutput}
            setBroadcastOutput={setBroadcastOutput}
            selectedMicInput={selectedMicInput}
            setSelectedMicInput={setSelectedMicInput}
            isMicPassthrough={isMicPassthrough}
            setIsMicPassthrough={setIsMicPassthrough}
            realMicVol={realMicVol}
            setRealMicVol={setRealMicVol}
            injectionMode={injectionMode}
            setInjectionMode={setInjectionMode}
            loudnessBoost={loudnessBoost}
            setLoudnessBoost={setLoudnessBoost}
            includeMicInClip={includeMicInClip}
            onToggleIncludeMicInClip={handleToggleIncludeMicInClip}
          />
        </Suspense>
      )}

      {isRemoteModalOpen && (
        <Suspense fallback={null}>
          <RemoteControlModal
            isOpen={true}
            onClose={() => setIsRemoteModalOpen(false)}
          />
        </Suspense>
      )}

      {isImportModalOpen && (
        <Suspense fallback={null}>
          <MediaImportModal
            isOpen={true}
            onClose={() => setIsImportModalOpen(false)}
            onImportComplete={handleImportMediaSound}
            categories={categories}
          />
        </Suspense>
      )}

      {trimmingSound && (
        <Suspense fallback={null}>
          <AudioTrimmerModal
            sound={trimmingSound}
            isOpen={true}
            onClose={() => setTrimmingSound(null)}
            onSave={handleSaveTrimmedSound}
          />
        </Suspense>
      )}

      {isRemixModalOpen && (
        <Suspense fallback={null}>
          <InstantRemixModal
            isOpen={true}
            onClose={() => setIsRemixModalOpen(false)}
            onAddSound={(newSound) => {
              setSounds((prev) => [newSound, ...prev]);
              showToast(`Remix ajouté à votre bibliothèque : ${newSound.title}`, 'success');
            }}
          />
        </Suspense>
      )}

      {profileModalState.isOpen && (
        <Suspense fallback={null}>
          <ProfileModal
            isOpen={true}
            mode={profileModalState.mode}
            profile={profileModalState.profile}
            canDelete={profiles.length > 1}
            onClose={() => setProfileModalState({ isOpen: false, mode: 'create', profile: null })}
            onSave={handleSaveProfile}
            onDuplicate={handleDuplicateProfile}
            onDelete={handleDeleteProfile}
          />
        </Suspense>
      )}

      {/* MANDATORY ZERO-DELAY UPDATE LOCK (Unclosable when update is required) */}
      <UpdateModal updateState={updateState} />
    </div>
  );
}
