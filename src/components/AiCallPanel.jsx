import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Bot,
  Mic,
  MicOff,
  Headphones,
  HeadphoneOff,
  Volume2,
  Play,
  Square,
  Pause,
  RotateCcw,
  Trash2,
  Send,
  Key,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertCircle,
  Sparkles,
  Zap,
  Crown,
  Sliders,
  RefreshCw,
  ExternalLink,
  Keyboard,
  AudioLines,
  MessageSquare,
  Clock,
  DollarSign,
  Users
} from 'lucide-react';
import aiCallEngine from '../audio/AiCallEngine';
import {
  LLM_PROVIDERS,
  STT_PROVIDERS,
  ELEVENLABS_MODELS,
  DEFAULT_PERSONA_PRESETS,
  getProviderMeta,
  getSttMeta
} from '../audio/aiProviders';
import { NEURAL_VOICES } from '../audio/AccentTransformer';

const STATUS_STYLES = {
  idle: { label: 'Inactif', dot: 'bg-slate-500', badge: 'bg-white/[0.04] border-white/[0.08] text-slate-400' },
  starting: { label: 'Démarrage...', dot: 'bg-cyan-400 animate-pulse', badge: 'bg-cyan-500/15 border-cyan-500/30 text-cyan-300' },
  listening: { label: 'En écoute', dot: 'bg-emerald-400 animate-pulse', badge: 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300' },
  speech_detected: { label: 'Parole détectée', dot: 'bg-cyan-400 animate-ping', badge: 'bg-cyan-500/20 border-cyan-500/40 text-cyan-200' },
  thinking: { label: 'Réflexion...', dot: 'bg-indigo-400 animate-pulse', badge: 'bg-indigo-500/20 border-indigo-500/40 text-indigo-200' },
  speaking: { label: 'Parle dans l\'appel', dot: 'bg-pink-400 animate-pulse', badge: 'bg-pink-500/20 border-pink-500/40 text-pink-200' },
  paused: { label: 'En pause', dot: 'bg-amber-400', badge: 'bg-amber-500/15 border-amber-500/30 text-amber-300' },
  error: { label: 'Erreur', dot: 'bg-rose-400', badge: 'bg-rose-500/15 border-rose-500/30 text-rose-300' }
};

function formatUsd(val) {
  const n = Number(val) || 0;
  if (n === 0) return '0,00 $';
  if (n < 0.001) return '< 0,001 $';
  if (n < 0.1) return `${n.toFixed(4).replace('.', ',')} $`;
  return `${n.toFixed(3).replace('.', ',')} $`;
}

function formatHotkeyFromEvent(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  const key = e.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return null;
  const label = key === ' ' ? 'Space' : (key.length === 1 ? key.toUpperCase() : key);
  parts.push(label);
  return parts.join(' + ');
}

function meterPercent(rms) {
  // Higher sensitivity curve so quiet Discord friends show clearly on the meter!
  const clamped = Math.max(0, Math.min(1, (Number(rms) || 0) * 12.0));
  return Math.round(Math.pow(clamped, 0.65) * 100);
}

export default function AiCallPanel({ audioInputDevices = [], onNotify }) {
  const [snap, setSnap] = useState(() => aiCallEngine.getSnapshot());
  const [levels, setLevels] = useState({ mic: 0, others: 0, mixed: 0 });
  const [configTab, setConfigTab] = useState('llm'); // 'llm' | 'stt' | 'voice'
  const [showLlmKey, setShowLlmKey] = useState(false);
  const [showSttKey, setShowSttKey] = useState(false);
  const [showElevenKey, setShowElevenKey] = useState(false);

  const [testState, setTestState] = useState({ loading: false, msg: '', ok: null });
  const [manualText, setManualText] = useState('');
  const [isSendingManual, setIsSendingManual] = useState(false);
  const [isPreviewingVoice, setIsPreviewingVoice] = useState(false);
  const [isCapturingHotkey, setIsCapturingHotkey] = useState(false);

  // ElevenLabs voices list
  const [elevenVoices, setElevenVoices] = useState([]);
  const [isLoadingElevenVoices, setIsLoadingElevenVoices] = useState(false);
  const [elevenError, setElevenError] = useState('');

  const cfg = snap.config;
  const provMeta = useMemo(() => getProviderMeta(cfg.provider), [cfg.provider]);
  const sttMeta = useMemo(() => getSttMeta(cfg.sttProvider), [cfg.sttProvider]);
  const statusInfo = STATUS_STYLES[snap.status] || STATUS_STYLES.idle;

  // Subscribe to engine state & high-frequency audio meters separately
  useEffect(() => {
    aiCallEngine.refreshElevenLabsKeyFromStorage();
    const unsubState = aiCallEngine.subscribe(setSnap);
    let lastEmit = 0;
    const unsubLevels = aiCallEngine.subscribeLevels((lv) => {
      const now = performance.now();
      if (now - lastEmit >= 75) {
        lastEmit = now;
        setLevels(lv);
      }
    });
    return () => {
      unsubState();
      unsubLevels();
    };
  }, []);

  // Load ElevenLabs voices automatically when key exists & user opens Voice tab
  useEffect(() => {
    if (
      cfg.ttsEngine === 'elevenlabs' &&
      snap.elevenLabsApiKey &&
      snap.elevenLabsApiKey.length > 15 &&
      elevenVoices.length === 0 &&
      !isLoadingElevenVoices
    ) {
      loadElevenVoices(snap.elevenLabsApiKey);
    }
  }, [cfg.ttsEngine, snap.elevenLabsApiKey]);

  // Capture global hotkey when user clicks rebind button
  useEffect(() => {
    if (!isCapturingHotkey) return;
    const handler = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setIsCapturingHotkey(false);
        return;
      }
      const combo = formatHotkeyFromEvent(e);
      if (!combo) return;
      setIsCapturingHotkey(false);
      if (window.electronAPI?.setAiCallHotkey) {
        const res = await window.electronAPI.setAiCallHotkey({ hotkey: combo });
        if (res?.success) {
          aiCallEngine.updateConfig({ hotkey: res.hotkey || combo });
          onNotify?.(`Raccourci IA défini : ${res.hotkey || combo}`, 'success');
        } else {
          onNotify?.(`Impossible d'enregistrer ${combo} (déjà utilisé ?)`, 'error');
        }
      } else {
        aiCallEngine.updateConfig({ hotkey: combo });
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [isCapturingHotkey, onNotify]);

  const loadElevenVoices = async (apiKey) => {
    const key = String(apiKey || snap.elevenLabsApiKey || '').trim();
    if (!key) {
      setElevenError('Renseigne ta clé API ElevenLabs.');
      return;
    }
    setIsLoadingElevenVoices(true);
    setElevenError('');
    try {
      const res = await window.electronAPI?.getElevenLabsVoices?.({ apiKey: key });
      if (res?.success && Array.isArray(res.voices)) {
        setElevenVoices(res.voices);
        if (res.voices.length > 0 && !cfg.elevenLabsVoiceId) {
          aiCallEngine.updateConfig({ elevenLabsVoiceId: res.voices[0].voice_id });
        }
      } else {
        setElevenError(res?.error || 'Impossible de charger les voix ElevenLabs.');
      }
    } catch (e) {
      setElevenError(e?.message || 'Erreur ElevenLabs');
    } finally {
      setIsLoadingElevenVoices(false);
    }
  };

  const handleToggleStart = async () => {
    if (snap.isActive) {
      aiCallEngine.stop();
      onNotify?.('IA en appel arrêtée', 'info');
    } else {
      const ok = await aiCallEngine.start();
      if (ok) {
        onNotify?.('IA en appel activée — écoute continue lancée !', 'success');
      }
    }
  };

  const handleTestKey = async () => {
    setTestState({ loading: true, msg: '', ok: null });
    try {
      const res = await aiCallEngine.testLlmConnection();
      if (res?.success) {
        setTestState({
          loading: false,
          ok: true,
          msg: `Connecté (${res.latencyMs}ms) — "${res.reply || 'OK'}"`
        });
      } else {
        setTestState({
          loading: false,
          ok: false,
          msg: res?.error || 'Échec de connexion'
        });
      }
    } catch (e) {
      setTestState({ loading: false, ok: false, msg: e?.message || 'Erreur' });
    }
  };

  const handleSendManual = async (e) => {
    e?.preventDefault?.();
    if (!manualText.trim() || isSendingManual) return;
    const text = manualText.trim();
    setManualText('');
    setIsSendingManual(true);
    try {
      await aiCallEngine.sendTextPrompt(text);
    } finally {
      setIsSendingManual(false);
    }
  };

  const handlePreviewVoice = async () => {
    if (isPreviewingVoice) return;
    setIsPreviewingVoice(true);
    try {
      const res = await aiCallEngine.previewVoice();
      if (!res?.success) {
        onNotify?.(res?.error || 'Erreur test vocal', 'error');
      } else {
        onNotify?.(`Voix testée (${res.latencyMs}ms)`, 'success');
      }
    } finally {
      setIsPreviewingVoice(false);
    }
  };

  const openUrl = (url) => {
    if (!url) return;
    if (window.electronAPI?.openExternalUrl) {
      window.electronAPI.openExternalUrl(url).catch(() => {});
    }
  };

  const currentLlmKey = cfg.apiKeys?.[cfg.provider] || '';
  const currentModel = cfg.models?.[cfg.provider] || provMeta.defaultModel;
  const currentSttKey = cfg.sttApiKeys?.[cfg.sttProvider] || '';
  const sttAutoReused =
    !currentSttKey &&
    ((cfg.sttProvider === 'openai' && !!cfg.apiKeys?.openai) ||
      (cfg.sttProvider === 'groq' && !!cfg.apiKeys?.groq));

  const frNeuralVoices = useMemo(
    () => NEURAL_VOICES.filter((v) => v.category === 'fr_standard' || v.category === 'fr_accents'),
    []
  );

  const mixedPct = meterPercent(levels.mixed);
  const micPct = meterPercent(levels.mic);
  const othersPct = meterPercent(levels.others);
  const thresholdPct = meterPercent(cfg.vadThreshold);
  const totalTokens = (snap.stats?.inputTokens || 0) + (snap.stats?.outputTokens || 0);

  return (
    <div className="h-full flex flex-col gap-3 max-w-[1440px] mx-auto">
      {/* TOP CONTROL & LIVE STATUS BAR */}
      <div className="rounded-2xl bg-[#0d1019]/95 border border-white/[0.08] p-3 flex flex-wrap items-center justify-between gap-3 shrink-0 shadow-lg">
        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={handleToggleStart}
            className={`px-4 py-2 rounded-xl font-bold text-xs flex items-center gap-2 transition-all cursor-pointer active:scale-95 shadow-md ${
              snap.isActive
                ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-600/20'
                : 'bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white shadow-emerald-600/20'
            }`}
          >
            {snap.isActive ? <Square className="w-3.5 h-3.5 fill-current" /> : <Bot className="w-4 h-4" />}
            <span>{snap.isActive ? 'Arrêter l\'IA' : 'Ajouter l\'IA à l\'appel'}</span>
          </button>

          {/* Status Pill */}
          <div className={`px-3 py-1.5 rounded-xl border text-xs font-semibold flex items-center gap-2 ${statusInfo.badge}`}>
            <span className={`w-2 h-2 rounded-full ${statusInfo.dot}`} />
            <span>
              {snap.status === 'paused' && snap.pauseRemainingSec > 0
                ? `En pause (${snap.pauseRemainingSec}s)`
                : statusInfo.label}
            </span>
          </div>

          {/* Pause / Resume + Temporary Pause Buttons */}
          {snap.isActive && (
            <div className="flex items-center gap-1 bg-black/40 p-1 rounded-xl border border-white/[0.06]">
              <button
                onClick={() => (snap.isPaused ? aiCallEngine.resume() : aiCallEngine.pause(null))}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                  snap.isPaused
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                    : 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30'
                }`}
                title={`Pause / Reprendre (${cfg.hotkey || 'F9'})`}
              >
                {snap.isPaused ? <Play className="w-3 h-3 fill-current" /> : <Pause className="w-3 h-3" />}
                <span>{snap.isPaused ? 'Reprendre' : 'Pause'}</span>
                <span className="px-1 py-0 rounded bg-black/40 text-[9px] font-mono">{cfg.hotkey || 'F9'}</span>
              </button>

              {[10, 30, 60].map((sec) => (
                <button
                  key={sec}
                  onClick={() => aiCallEngine.pause(sec)}
                  className="px-2 py-1 rounded-lg bg-white/[0.04] hover:bg-amber-500/20 text-slate-300 hover:text-amber-200 text-[10px] font-mono font-semibold transition-all cursor-pointer"
                  title={`Couper l'IA pendant ${sec} secondes puis reprendre automatiquement`}
                >
                  {sec === 60 ? '1m' : `${sec}s`}
                </button>
              ))}
            </div>
          )}

          {/* Cut speech immediately */}
          {(snap.status === 'speaking' || snap.status === 'thinking') && (
            <button
              onClick={() => aiCallEngine.abortCurrentTurn(true)}
              className="px-3 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-all"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Couper</span>
            </button>
          )}
        </div>

        {/* Right: Quick token / cost summary */}
        <div className="flex items-center gap-2 text-[11px]">
          {snap.lastLatencyMs > 0 && (
            <div className="px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.08] text-cyan-300 font-mono flex items-center gap-1">
              <Zap className="w-3 h-3" />
              <span>{(snap.lastLatencyMs / 1000).toFixed(1)}s</span>
            </div>
          )}
          <div
            className="px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.08] text-slate-300 font-mono flex items-center gap-1.5"
            title="Tokens consommés (Entrée + Sortie) sur cette session"
          >
            <Sparkles className="w-3 h-3 text-indigo-400" />
            <span>{totalTokens.toLocaleString('fr-FR')} tok</span>
            <span className="text-slate-600">•</span>
            <span className="text-emerald-300">{formatUsd(snap.stats?.estimatedCostUsd)}</span>
          </div>
        </div>
      </div>

      {/* Error / Warning Strip */}
      {(snap.error || snap.lastWarning) && (
        <div className={`px-3.5 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 shrink-0 ${
          snap.error
            ? 'bg-rose-950/70 border-rose-500/40 text-rose-200'
            : 'bg-amber-950/60 border-amber-500/30 text-amber-200'
        }`}>
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="truncate">{snap.error || snap.lastWarning}</span>
          </div>
          <button
            onClick={() => aiCallEngine.clearError()}
            className="text-xs px-1.5 py-0.5 rounded hover:bg-white/10 cursor-pointer shrink-0"
          >
            ✕
          </button>
        </div>
      )}

      {/* MAIN 3-COLUMN STUDIO LAYOUT */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-3 overflow-y-auto lg:overflow-hidden">
        {/* COLUMN 1: AUDIO & VAD (3 cols) */}
        <section className="lg:col-span-3 rounded-2xl bg-[#0d1019]/90 border border-white/[0.08] p-3.5 flex flex-col gap-3 overflow-y-auto">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <AudioLines className="w-3.5 h-3.5 text-cyan-400" />
              <span>Écoute en direct</span>
            </h3>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
              Anti-écho ON
            </span>
          </div>

          {/* Source 1: Others (Discord / System Loopback) */}
          <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <button
                onClick={() => aiCallEngine.updateConfig({ listenOthers: !cfg.listenOthers })}
                className={`flex items-center gap-2 text-xs font-semibold cursor-pointer ${
                  cfg.listenOthers ? 'text-cyan-300' : 'text-slate-500'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Les autres (Appel / PC)</span>
              </button>
              <button
                onClick={() => aiCallEngine.updateConfig({ listenOthers: !cfg.listenOthers })}
                className={`w-8 h-4.5 rounded-full transition-colors p-0.5 cursor-pointer ${
                  cfg.listenOthers ? 'bg-cyan-500' : 'bg-slate-700'
                }`}
              >
                <span className={`block w-3.5 h-3.5 rounded-full bg-white transition-transform ${
                  cfg.listenOthers ? 'translate-x-3.5' : 'translate-x-0'
                }`} />
              </button>
            </div>
            <div className="h-1.5 w-full bg-slate-900 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-cyan-500 to-emerald-400 transition-all duration-75"
                style={{ width: `${cfg.listenOthers ? othersPct : 0}%` }}
              />
            </div>
            {snap.isActive && cfg.listenOthers && (
              <p className={`text-[10px] ${snap.othersActive ? 'text-cyan-300/80' : 'text-amber-300'}`}>
                {snap.othersActive ? (snap.othersSourceLabel || 'WASAPI actif') : 'Flux appel non détecté.'}
              </p>
            )}
          </div>

          {/* Source 2: My Microphone */}
          <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <button
                onClick={() => aiCallEngine.updateConfig({ listenMic: !cfg.listenMic })}
                className={`flex items-center gap-2 text-xs font-semibold cursor-pointer ${
                  cfg.listenMic ? 'text-emerald-300' : 'text-slate-500'
                }`}
              >
                {cfg.listenMic ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
                <span>Mon micro</span>
              </button>
              <button
                onClick={() => aiCallEngine.updateConfig({ listenMic: !cfg.listenMic })}
                className={`w-8 h-4.5 rounded-full transition-colors p-0.5 cursor-pointer ${
                  cfg.listenMic ? 'bg-emerald-500' : 'bg-slate-700'
                }`}
              >
                <span className={`block w-3.5 h-3.5 rounded-full bg-white transition-transform ${
                  cfg.listenMic ? 'translate-x-3.5' : 'translate-x-0'
                }`} />
              </button>
            </div>
            <div className="h-1.5 w-full bg-slate-900 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-emerald-500 to-lime-400 transition-all duration-75"
                style={{ width: `${cfg.listenMic ? micPct : 0}%` }}
              />
            </div>
            {audioInputDevices.length > 0 && (
              <select
                value={cfg.micDeviceId || ''}
                onChange={(e) => aiCallEngine.updateConfig({ micDeviceId: e.target.value })}
                className="w-full bg-black/50 border border-white/[0.08] rounded-lg px-2 py-1 text-[10px] text-slate-300 focus:outline-none focus:border-emerald-500"
              >
                <option value="">Micro FreePad par défaut</option>
                {audioInputDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Micro ${d.deviceId.slice(0, 6)}`}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* VAD Sensitivity with Live Threshold Bar */}
          <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-300 font-semibold">Seuil de détection</span>
              <span className="font-mono text-cyan-300">{Math.round(cfg.vadThreshold * 1000)}</span>
            </div>
            <div className="relative h-2 w-full bg-slate-900 rounded-full overflow-hidden">
              <div
                className={`h-full transition-all duration-75 ${
                  mixedPct >= thresholdPct ? 'bg-emerald-400' : 'bg-indigo-500/70'
                }`}
                style={{ width: `${mixedPct}%` }}
              />
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-amber-300"
                style={{ left: `${Math.min(98, thresholdPct)}%` }}
                title="Seuil actuel"
              />
            </div>
            <input
              type="range"
              min="0.002"
              max="0.08"
              step="0.001"
              value={cfg.vadThreshold}
              onChange={(e) => aiCallEngine.updateConfig({ vadThreshold: Number(e.target.value) })}
              className="w-full accent-cyan-400 cursor-pointer"
            />
            <div className="flex items-center justify-between text-[11px] pt-1">
              <span className="text-slate-400">Fin de phrase</span>
              <span className="font-mono text-slate-200">{(cfg.silenceDurationMs / 1000).toFixed(2)}s</span>
            </div>
            <input
              type="range"
              min="300"
              max="1800"
              step="20"
              value={cfg.silenceDurationMs}
              onChange={(e) => aiCallEngine.updateConfig({ silenceDurationMs: Number(e.target.value) })}
              className="w-full accent-indigo-400 cursor-pointer"
            />
          </div>

          {/* Trigger Mode */}
          <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
            <span className="text-[11px] font-semibold text-slate-300">Déclenchement</span>
            <div className="grid grid-cols-2 gap-1 bg-black/40 p-0.5 rounded-lg">
              <button
                onClick={() => aiCallEngine.updateConfig({ triggerMode: 'continuous' })}
                className={`py-1 rounded-md text-[10px] font-semibold cursor-pointer transition-all ${
                  cfg.triggerMode === 'continuous'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Écoute continue
              </button>
              <button
                onClick={() => aiCallEngine.updateConfig({ triggerMode: 'wakeword' })}
                className={`py-1 rounded-md text-[10px] font-semibold cursor-pointer transition-all ${
                  cfg.triggerMode === 'wakeword'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Mot-clé
              </button>
            </div>
            {cfg.triggerMode === 'wakeword' && (
              <input
                type="text"
                value={cfg.wakeWords}
                onChange={(e) => aiCallEngine.updateConfig({ wakeWords: e.target.value })}
                placeholder="ia, alex, hey alex"
                className="w-full bg-black/50 border border-white/[0.08] rounded-lg px-2 py-1 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500"
              />
            )}
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-400">Pause entre réponses</span>
              <span className="font-mono text-slate-200">{cfg.cooldownSeconds}s</span>
            </div>
            <input
              type="range"
              min="0"
              max="10"
              step="0.5"
              value={cfg.cooldownSeconds}
              onChange={(e) => aiCallEngine.updateConfig({ cooldownSeconds: Number(e.target.value) })}
              className="w-full accent-indigo-400 cursor-pointer"
            />
          </div>

          {/* Output Volume & Monitor + Hotkey */}
          <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-300 font-semibold flex items-center gap-1.5">
                <Volume2 className="w-3.5 h-3.5 text-pink-400" />
                <span>Volume IA</span>
              </span>
              <span className="font-mono text-pink-300">{Math.round(cfg.aiVolume * 100)}%</span>
            </div>
            <input
              type="range"
              min="0.1"
              max="1.5"
              step="0.05"
              value={cfg.aiVolume}
              onChange={(e) => aiCallEngine.updateConfig({ aiVolume: Number(e.target.value) })}
              className="w-full accent-pink-500 cursor-pointer"
            />
            <button
              onClick={() => aiCallEngine.updateConfig({ monitorLocal: !cfg.monitorLocal })}
              className={`w-full px-2.5 py-1.5 rounded-lg border text-[11px] font-medium flex items-center justify-between cursor-pointer transition-all ${
                cfg.monitorLocal
                  ? 'bg-pink-500/10 border-pink-500/30 text-pink-200'
                  : 'bg-white/[0.02] border-white/[0.06] text-slate-500'
              }`}
            >
              <span className="flex items-center gap-1.5">
                {cfg.monitorLocal ? <Headphones className="w-3.5 h-3.5" /> : <HeadphoneOff className="w-3.5 h-3.5" />}
                <span>Entendre dans mon casque</span>
              </span>
              <span className="font-mono text-[10px]">{cfg.monitorLocal ? 'ON' : 'OFF'}</span>
            </button>
            <button
              onClick={() => setIsCapturingHotkey((v) => !v)}
              className={`w-full px-2.5 py-1.5 rounded-lg border text-[11px] font-medium flex items-center justify-between cursor-pointer transition-all ${
                isCapturingHotkey
                  ? 'bg-indigo-600/30 border-indigo-400 text-white animate-pulse'
                  : 'bg-white/[0.02] border-white/[0.08] text-slate-300 hover:bg-white/[0.06]'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <Keyboard className="w-3.5 h-3.5 text-indigo-400" />
                <span>{isCapturingHotkey ? 'Appuie sur une touche...' : 'Raccourci Pause'}</span>
              </span>
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-black/40 text-indigo-200">
                {cfg.hotkey || 'F9'}
              </span>
            </button>
          </div>
        </section>

        {/* COLUMN 2: CONVERSATION & BUDGET (4 cols) */}
        <section className="lg:col-span-4 rounded-2xl bg-[#0d1019]/90 border border-white/[0.08] p-3.5 flex flex-col gap-3 min-h-[340px]">
          <div className="flex items-center justify-between shrink-0">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <MessageSquare className="w-3.5 h-3.5 text-indigo-400" />
              <span>Discussion en direct</span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/[0.05] text-slate-400">
                {snap.historyCount} éch. mém.
              </span>
            </h3>
            <div className="flex items-center gap-1">
              <button
                onClick={() => aiCallEngine.clearHistory()}
                className="px-2 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-slate-400 hover:text-white text-[10px] flex items-center gap-1 cursor-pointer"
                title="Effacer la mémoire de conversation (économise des tokens)"
              >
                <Trash2 className="w-3 h-3" />
                <span>Mémoire</span>
              </button>
              <button
                onClick={() => aiCallEngine.resetStats()}
                className="p-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-slate-400 hover:text-white cursor-pointer"
                title="Réinitialiser le compteur de tokens & coût"
              >
                <RotateCcw className="w-3 h-3" />
              </button>
            </div>
          </div>

          {/* Live Diagnostic Line (never silently drops utterances!) */}
          {snap.lastDebugNote && (
            <div className="px-2.5 py-1.5 rounded-lg bg-cyan-950/40 border border-cyan-500/20 text-[10px] font-mono text-cyan-200 truncate shrink-0" title={snap.lastDebugNote}>
              {snap.lastDebugNote}
            </div>
          )}

          {/* Messages Feed */}
          <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2 pr-1">
            {snap.messagesLog.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center px-4 py-8 text-slate-500">
                <Bot className="w-10 h-10 mb-2 text-indigo-500/40" />
                <p className="text-xs font-semibold text-slate-400">Prêt pour l'appel</p>
                <p className="text-[11px] mt-1 max-w-[260px]">
                  Configure ta clé API à droite, puis clique sur <strong className="text-emerald-300">Ajouter l'IA à l'appel</strong> ou envoie un test ci-dessous.
                </p>
              </div>
            ) : (
              snap.messagesLog.map((m) => (
                <div
                  key={m.id}
                  className={`rounded-xl p-2.5 border text-xs flex flex-col gap-1.5 ${
                    m.type === 'error'
                      ? 'bg-rose-950/40 border-rose-500/30 text-rose-200'
                      : 'bg-black/30 border-white/[0.06]'
                  }`}
                >
                  {m.heard && (
                    <div className="text-[11px] text-slate-400 flex items-start justify-between gap-2">
                      <span><strong className="text-cyan-300">Appel :</strong> « {m.heard} »</span>
                      <span className="text-[9px] font-mono text-slate-500 shrink-0">{m.time}</span>
                    </div>
                  )}
                  <div className={m.type === 'error' ? 'text-rose-300 text-[11px]' : 'text-slate-100 leading-snug'}>
                    {m.type !== 'error' && (
                      <strong className="text-pink-300">{cfg.aiName || 'IA'} : </strong>
                    )}
                    {m.reply}
                  </div>
                  {m.type === 'exchange' && (
                    <div className="flex items-center gap-2 text-[9px] font-mono text-slate-500 pt-0.5 flex-wrap">
                      <span className="text-cyan-400/90 flex items-center gap-0.5">
                        <Clock className="w-2.5 h-2.5" />
                        {(m.latencyMs / 1000).toFixed(1)}s
                      </span>
                      <span>({m.inputTokens}→{m.outputTokens} tok)</span>
                      {m.sttMs > 0 && <span>STT {m.sttMs}ms</span>}
                      {m.llmMs > 0 && <span>IA {m.llmMs}ms</span>}
                      {m.ttsMs > 0 && <span>Voix {m.ttsMs}ms</span>}
                      <span className="ml-auto px-1 rounded bg-white/[0.05] text-slate-400">
                        {m.engine === 'elevenlabs' ? 'ElevenLabs' : m.engine === 'neural' ? 'Neural HD' : 'TTS'}
                      </span>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Token & Cost Breakdown */}
          <div className="grid grid-cols-4 gap-1.5 shrink-0 text-center">
            <div className="rounded-lg bg-black/40 border border-white/[0.06] py-1.5 px-1">
              <div className="text-[9px] text-slate-500 uppercase">Entrée</div>
              <div className="text-[11px] font-mono font-bold text-slate-200">{snap.stats.inputTokens.toLocaleString('fr-FR')}</div>
            </div>
            <div className="rounded-lg bg-black/40 border border-white/[0.06] py-1.5 px-1">
              <div className="text-[9px] text-slate-500 uppercase">Sortie</div>
              <div className="text-[11px] font-mono font-bold text-indigo-300">{snap.stats.outputTokens.toLocaleString('fr-FR')}</div>
            </div>
            <div className="rounded-lg bg-black/40 border border-white/[0.06] py-1.5 px-1">
              <div className="text-[9px] text-slate-500 uppercase">Audio STT</div>
              <div className="text-[11px] font-mono font-bold text-cyan-300">{Math.round(snap.stats.sttSeconds)}s</div>
            </div>
            <div className="rounded-lg bg-black/40 border border-white/[0.06] py-1.5 px-1">
              <div className="text-[9px] text-slate-500 uppercase flex items-center justify-center gap-0.5">
                <DollarSign className="w-2.5 h-2.5" />Est.
              </div>
              <div className="text-[11px] font-mono font-bold text-emerald-300">{formatUsd(snap.stats.estimatedCostUsd)}</div>
            </div>
          </div>

          {/* Quick Manual Test Bar */}
          <form onSubmit={handleSendManual} className="flex gap-1.5 shrink-0">
            <input
              type="text"
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
              placeholder="Tester une phrase (l'IA répond à voix haute)..."
              className="flex-1 bg-black/40 border border-white/[0.08] rounded-xl px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              disabled={!manualText.trim() || isSendingManual}
              className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer transition-all"
              title="Envoyer"
            >
              {isSendingManual ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            </button>
          </form>
        </section>

        {/* COLUMN 3: API, STT & VOICE CONFIG (5 cols) */}
        <section className="lg:col-span-5 rounded-2xl bg-[#0d1019]/90 border border-white/[0.08] p-3.5 flex flex-col gap-3 overflow-y-auto">
          {/* Sub-tabs */}
          <div className="grid grid-cols-3 gap-1 bg-black/40 p-1 rounded-xl border border-white/[0.06] shrink-0">
            <button
              onClick={() => setConfigTab('llm')}
              className={`py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-all ${
                configTab === 'llm' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>IA (API)</span>
            </button>
            <button
              onClick={() => setConfigTab('stt')}
              className={`py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-all ${
                configTab === 'stt' ? 'bg-cyan-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Mic className="w-3.5 h-3.5" />
              <span>Écoute STT</span>
            </button>
            <button
              onClick={() => setConfigTab('voice')}
              className={`py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-all ${
                configTab === 'voice' ? 'bg-gradient-to-r from-pink-600 to-purple-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Voix</span>
            </button>
          </div>

          {/* SUB-TAB 1: LLM API */}
          {configTab === 'llm' && (
            <div className="flex flex-col gap-3">
              {/* Provider Chips */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                {LLM_PROVIDERS.map((p) => {
                  const selected = cfg.provider === p.id;
                  const hasKey = !p.needsApiKey || !!(cfg.apiKeys?.[p.id]?.trim());
                  return (
                    <button
                      key={p.id}
                      onClick={() => {
                        setTestState({ loading: false, msg: '', ok: null });
                        aiCallEngine.updateConfig({ provider: p.id });
                      }}
                      className={`p-2 rounded-xl border text-left transition-all cursor-pointer flex flex-col gap-0.5 ${
                        selected
                          ? 'bg-indigo-600/20 border-indigo-400 text-white'
                          : 'bg-black/30 border-white/[0.06] text-slate-300 hover:bg-white/[0.04]'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold">{p.shortName}</span>
                        {hasKey && (
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" title="Clé configurée" />
                        )}
                      </div>
                      <span className="text-[9px] text-slate-400 truncate">{p.badge}</span>
                    </button>
                  );
                })}
              </div>

              {/* API Key */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px]">
                  <label className="text-slate-300 font-semibold flex items-center gap-1">
                    <Key className="w-3 h-3 text-amber-400" />
                    <span>Clé API {provMeta.name}</span>
                  </label>
                  {provMeta.keyUrl && (
                    <button
                      onClick={() => openUrl(provMeta.keyUrl)}
                      className="text-cyan-400 hover:text-cyan-300 flex items-center gap-1 text-[10px] cursor-pointer"
                    >
                      <span>Obtenir une clé</span>
                      <ExternalLink className="w-2.5 h-2.5" />
                    </button>
                  )}
                </div>
                <div className="flex gap-1.5">
                  <div className="relative flex-1">
                    <input
                      type={showLlmKey ? 'text' : 'password'}
                      value={currentLlmKey}
                      onChange={(e) =>
                        aiCallEngine.updateConfig({
                          apiKeys: { ...cfg.apiKeys, [cfg.provider]: e.target.value }
                        })
                      }
                      placeholder={provMeta.keyPlaceholder}
                      className="w-full bg-black/40 border border-white/[0.08] rounded-xl pl-3 pr-8 py-1.5 text-xs font-mono text-slate-100 focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowLlmKey((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                    >
                      {showLlmKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  <button
                    onClick={handleTestKey}
                    disabled={testState.loading}
                    className="px-3 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-xs font-semibold text-slate-200 cursor-pointer shrink-0 flex items-center gap-1"
                  >
                    {testState.loading ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Zap className="w-3 h-3 text-amber-400" />}
                    <span>Tester</span>
                  </button>
                </div>
                {testState.msg && (
                  <p className={`text-[10px] flex items-center gap-1 ${testState.ok ? 'text-emerald-300' : 'text-rose-300'}`}>
                    {testState.ok ? <CheckCircle2 className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
                    <span className="truncate">{testState.msg}</span>
                  </p>
                )}
              </div>

              {/* Custom Base URL */}
              {cfg.provider === 'custom' && (
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-semibold text-slate-300">URL de base (compatible OpenAI)</label>
                  <input
                    type="text"
                    value={cfg.customBaseUrl}
                    onChange={(e) => aiCallEngine.updateConfig({ customBaseUrl: e.target.value })}
                    placeholder="http://localhost:11434/v1"
                    className="w-full bg-black/40 border border-white/[0.08] rounded-xl px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}

              {/* Model Selector + Custom Input */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-semibold text-slate-300">Modèle rapide</label>
                  <select
                    value={provMeta.models.some((m) => m.id === currentModel) ? currentModel : '__custom__'}
                    onChange={(e) => {
                      if (e.target.value !== '__custom__') {
                        aiCallEngine.updateConfig({
                          models: { ...cfg.models, [cfg.provider]: e.target.value }
                        });
                      }
                    }}
                    className="w-full bg-black/40 border border-white/[0.08] rounded-xl px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    {provMeta.models.map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                    <option value="__custom__">Autre modèle (manuel)</option>
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-semibold text-slate-300">ID exact (optionnel)</label>
                  <input
                    type="text"
                    value={currentModel}
                    onChange={(e) =>
                      aiCallEngine.updateConfig({
                        models: { ...cfg.models, [cfg.provider]: e.target.value }
                      })
                    }
                    className="w-full bg-black/40 border border-white/[0.08] rounded-xl px-2.5 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Token Saving & Persona */}
              <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-300 font-semibold flex items-center gap-1">
                    <Sliders className="w-3 h-3 text-emerald-400" />
                    <span>Longueur max (anti-pavé)</span>
                  </span>
                  <span className="font-mono text-emerald-300">
                    {cfg.maxTokens <= 45 ? '1 phrase courte' : cfg.maxTokens <= 70 ? '1 phrase' : '2-3 phrases'} ({cfg.maxTokens} tok)
                  </span>
                </div>
                <input
                  type="range"
                  min="20"
                  max="180"
                  step="5"
                  value={cfg.maxTokens}
                  onChange={(e) => aiCallEngine.updateConfig({ maxTokens: Number(e.target.value) })}
                  className="w-full accent-emerald-400 cursor-pointer"
                />
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">Mémoire glissante (économie tokens)</span>
                  <span className="font-mono text-slate-200">{cfg.historyLimit} échanges</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="12"
                  step="1"
                  value={cfg.historyLimit}
                  onChange={(e) => aiCallEngine.updateConfig({ historyLimit: Number(e.target.value) })}
                  className="w-full accent-indigo-400 cursor-pointer"
                />
              </div>

              {/* Name & Persona */}
              <div className="flex flex-col gap-1.5">
                <div className="flex gap-2">
                  <div className="w-28">
                    <label className="text-[10px] font-semibold text-slate-400">Prénom IA</label>
                    <input
                      type="text"
                      value={cfg.aiName}
                      onChange={(e) => aiCallEngine.updateConfig({ aiName: e.target.value })}
                      className="w-full bg-black/40 border border-white/[0.08] rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div className="flex-1">
                    <label className="text-[10px] font-semibold text-slate-400">Style court (~10 mots)</label>
                    <input
                      type="text"
                      value={cfg.persona}
                      onChange={(e) => aiCallEngine.updateConfig({ persona: e.target.value })}
                      className="w-full bg-black/40 border border-white/[0.08] rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {DEFAULT_PERSONA_PRESETS.map((pr) => (
                    <button
                      key={pr.id}
                      onClick={() => aiCallEngine.updateConfig({ persona: pr.text })}
                      className="px-2 py-0.5 rounded-md bg-white/[0.04] hover:bg-indigo-500/20 border border-white/[0.06] text-[10px] text-slate-300 hover:text-indigo-200 cursor-pointer"
                    >
                      {pr.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* SUB-TAB 2: STT (Speech to Text) */}
          {configTab === 'stt' && (
            <div className="flex flex-col gap-2.5">
              <p className="text-[11px] text-slate-400 leading-snug">
                Convertit ce que disent les gens en texte ultra-vite. Avec <strong className="text-cyan-300">Gemini</strong>, aucune 2e clé API n'est nécessaire !
              </p>

              <div className="flex flex-col gap-1.5">
                {STT_PROVIDERS.map((s) => {
                  const disabled = s.id === 'gemini_direct' && cfg.provider !== 'gemini';
                  const selected = cfg.sttProvider === s.id;
                  return (
                    <button
                      key={s.id}
                      disabled={disabled}
                      onClick={() => aiCallEngine.updateConfig({ sttProvider: s.id })}
                      className={`p-2.5 rounded-xl border text-left transition-all flex flex-col gap-0.5 ${
                        disabled
                          ? 'opacity-40 cursor-not-allowed bg-black/20 border-white/[0.04]'
                          : selected
                            ? 'bg-cyan-500/15 border-cyan-400 text-white cursor-pointer'
                            : 'bg-black/30 border-white/[0.06] text-slate-300 hover:bg-white/[0.04] cursor-pointer'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold">{s.name}</span>
                        <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-black/40 text-cyan-300">
                          {disabled ? 'Requiert Gemini' : s.badge}
                        </span>
                      </div>
                      <span className="text-[10px] text-slate-400">{s.description}</span>
                    </button>
                  );
                })}
              </div>

              {cfg.sttProvider !== 'gemini_direct' && (
                <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 flex flex-col gap-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <label className="text-slate-300 font-semibold">Clé API {sttMeta.name}</label>
                    {sttMeta.keyUrl && (
                      <button
                        onClick={() => openUrl(sttMeta.keyUrl)}
                        className="text-cyan-400 hover:text-cyan-300 flex items-center gap-1 text-[10px] cursor-pointer"
                      >
                        <span>Obtenir</span>
                        <ExternalLink className="w-2.5 h-2.5" />
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type={showSttKey ? 'text' : 'password'}
                      value={currentSttKey}
                      onChange={(e) =>
                        aiCallEngine.updateConfig({
                          sttApiKeys: { ...cfg.sttApiKeys, [cfg.sttProvider]: e.target.value }
                        })
                      }
                      placeholder={sttMeta.keyPlaceholder}
                      className="w-full bg-black/50 border border-white/[0.08] rounded-xl pl-3 pr-8 py-1.5 text-xs font-mono text-slate-100 focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowSttKey((v) => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                    >
                      {showSttKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  {sttAutoReused && (
                    <p className="text-[10px] text-emerald-300 flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" />
                      <span>Réutilise automatiquement ta clé {cfg.sttProvider === 'openai' ? 'OpenAI' : 'Groq'} !</span>
                    </p>
                  )}

                  {cfg.sttProvider === 'custom' && (
                    <input
                      type="text"
                      value={cfg.sttCustomBaseUrl}
                      onChange={(e) => aiCallEngine.updateConfig({ sttCustomBaseUrl: e.target.value })}
                      placeholder="http://localhost:8000/v1"
                      className="w-full bg-black/50 border border-white/[0.08] rounded-xl px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-cyan-500"
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {/* SUB-TAB 3: VOICE (Microsoft Neural HD + ElevenLabs) */}
          {configTab === 'voice' && (
            <div className="flex flex-col gap-3">
              {/* Engine Selector */}
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => aiCallEngine.updateConfig({ ttsEngine: 'neural' })}
                  className={`p-2.5 rounded-xl border text-left cursor-pointer transition-all ${
                    cfg.ttsEngine === 'neural'
                      ? 'bg-emerald-500/15 border-emerald-400 text-white'
                      : 'bg-black/30 border-white/[0.06] text-slate-400 hover:text-white'
                  }`}
                >
                  <div className="text-xs font-bold flex items-center justify-between">
                    <span>Neural HD</span>
                    <span className="text-[9px] px-1 rounded bg-emerald-500/20 text-emerald-300">Gratuit</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">Voix réalistes, 0 €</div>
                </button>
                <button
                  onClick={() => aiCallEngine.updateConfig({ ttsEngine: 'elevenlabs' })}
                  className={`p-2.5 rounded-xl border text-left cursor-pointer transition-all ${
                    cfg.ttsEngine === 'elevenlabs'
                      ? 'bg-purple-500/20 border-purple-400 text-white'
                      : 'bg-black/30 border-white/[0.06] text-slate-400 hover:text-white'
                  }`}
                >
                  <div className="text-xs font-bold flex items-center justify-between">
                    <span className="flex items-center gap-1"><Crown className="w-3 h-3 text-purple-300" />ElevenLabs</span>
                    <span className="text-[9px] px-1 rounded bg-purple-500/20 text-purple-200">Pro</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">Ultra-réaliste / clonée</div>
                </button>
              </div>

              {/* Neural Voices Grid */}
              {cfg.ttsEngine === 'neural' ? (
                <div className="grid grid-cols-2 gap-1.5 max-h-[260px] overflow-y-auto pr-1">
                  {frNeuralVoices.map((v) => {
                    const selected = cfg.neuralVoiceId === v.id;
                    return (
                      <button
                        key={v.id}
                        onClick={() => aiCallEngine.updateConfig({ neuralVoiceId: v.id })}
                        className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                          selected
                            ? 'bg-emerald-500/15 border-emerald-400 text-white'
                            : 'bg-black/30 border-white/[0.06] text-slate-300 hover:bg-white/[0.04]'
                        }`}
                      >
                        <div className="text-xs font-bold flex items-center gap-1.5">
                          <span>{v.flag}</span>
                          <span className="truncate">{v.name}</span>
                        </div>
                        <div className="text-[10px] text-slate-400 truncate">{v.subtitle}</div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                /* ElevenLabs Config */
                <div className="flex flex-col gap-2.5">
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <label className="text-slate-300 font-semibold">Clé API ElevenLabs (partagée avec Studio)</label>
                      <button
                        onClick={() => openUrl('https://elevenlabs.io/app/settings/api-keys')}
                        className="text-purple-300 hover:text-purple-200 flex items-center gap-1 text-[10px] cursor-pointer"
                      >
                        <span>Clé</span>
                        <ExternalLink className="w-2.5 h-2.5" />
                      </button>
                    </div>
                    <div className="flex gap-1.5">
                      <div className="relative flex-1">
                        <input
                          type={showElevenKey ? 'text' : 'password'}
                          value={snap.elevenLabsApiKey}
                          onChange={(e) => aiCallEngine.setElevenLabsApiKey(e.target.value)}
                          placeholder="sk_..."
                          className="w-full bg-black/40 border border-white/[0.08] rounded-xl pl-3 pr-8 py-1.5 text-xs font-mono text-slate-100 focus:outline-none focus:border-purple-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowElevenKey((v) => !v)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                        >
                          {showElevenKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                      <button
                        onClick={() => loadElevenVoices(snap.elevenLabsApiKey)}
                        disabled={isLoadingElevenVoices}
                        className="px-2.5 py-1.5 rounded-xl bg-purple-600/30 hover:bg-purple-600/50 border border-purple-500/40 text-purple-100 text-[11px] font-semibold cursor-pointer shrink-0 flex items-center gap-1"
                      >
                        <RefreshCw className={`w-3 h-3 ${isLoadingElevenVoices ? 'animate-spin' : ''}`} />
                        <span>Voix</span>
                      </button>
                    </div>
                    {elevenError && <p className="text-[10px] text-rose-300">{elevenError}</p>}
                  </div>

                  {/* Voice Picker */}
                  <div className="flex flex-col gap-1">
                    <label className="text-[11px] font-semibold text-slate-300">Voix ElevenLabs</label>
                    <select
                      value={cfg.elevenLabsVoiceId}
                      onChange={(e) => aiCallEngine.updateConfig({ elevenLabsVoiceId: e.target.value })}
                      className="w-full bg-black/40 border border-white/[0.08] rounded-xl px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
                    >
                      <option value="">
                        {elevenVoices.length === 0 ? 'Clique sur "Voix" pour charger...' : 'Choisis une voix...'}
                      </option>
                      {elevenVoices.map((v) => (
                        <option key={v.voice_id} value={v.voice_id}>
                          {v.name} {v.labels?.accent ? `(${v.labels.accent})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Model Picker (defaults to Flash v2.5 = 2x cheaper & ultra-low latency!) */}
                  <div className="flex flex-col gap-1">
                    <label className="text-[11px] font-semibold text-slate-300">Modèle vocal</label>
                    <select
                      value={cfg.elevenLabsModel}
                      onChange={(e) => aiCallEngine.updateConfig({ elevenLabsModel: e.target.value })}
                      className="w-full bg-black/40 border border-white/[0.08] rounded-xl px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-purple-500"
                    >
                      {ELEVENLABS_MODELS.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                    </select>
                  </div>

                  {/* Stability & Similarity */}
                  <div className="rounded-xl bg-black/30 border border-white/[0.06] p-2.5 grid grid-cols-2 gap-3">
                    <div>
                      <div className="flex justify-between text-[10px] text-slate-400">
                        <span>Stabilité</span>
                        <span className="font-mono text-purple-200">{Math.round(cfg.elevenStability * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.05"
                        value={cfg.elevenStability}
                        onChange={(e) => aiCallEngine.updateConfig({ elevenStability: Number(e.target.value) })}
                        className="w-full accent-purple-400 cursor-pointer"
                      />
                    </div>
                    <div>
                      <div className="flex justify-between text-[10px] text-slate-400">
                        <span>Similarité</span>
                        <span className="font-mono text-purple-200">{Math.round(cfg.elevenSimilarity * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.05"
                        value={cfg.elevenSimilarity}
                        onChange={(e) => aiCallEngine.updateConfig({ elevenSimilarity: Number(e.target.value) })}
                        className="w-full accent-purple-400 cursor-pointer"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Preview Voice Button */}
              <button
                onClick={handlePreviewVoice}
                disabled={isPreviewingVoice}
                className="w-full py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-xs font-semibold text-white flex items-center justify-center gap-2 cursor-pointer transition-all"
              >
                {isPreviewingVoice ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-pink-400" />
                ) : (
                  <Play className="w-3.5 h-3.5 text-pink-400 fill-pink-400" />
                )}
                <span>Tester la voix sélectionnée</span>
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
