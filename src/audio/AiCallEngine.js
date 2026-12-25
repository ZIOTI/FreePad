/**
 * FreePad AiCallEngine — Singleton d'IA en Appel (Écoute continue micro + Discord/PC, VAD, Anti-écho, BYOK)
 * Fait par zioti
 */
import {
  DEFAULT_AI_CALL_CONFIG,
  buildCompactSystemPrompt,
  cleanTextForSpeech,
  encodeWav16kMono,
  estimateCostUsd,
  getProviderMeta
} from './aiProviders';
import { NEURAL_VOICES } from './AccentTransformer';
import soundEngine from './SoundEngine';

const STORAGE_KEY = 'freepad_ai_call_config';
const ELEVEN_KEY_STORAGE = 'freepad_elevenlabs_key';

function deepMergeConfig(base, saved) {
  if (!saved || typeof saved !== 'object') return { ...base };
  return {
    ...base,
    ...saved,
    apiKeys: { ...base.apiKeys, ...(saved.apiKeys || {}) },
    models: { ...base.models, ...(saved.models || {}) },
    sttApiKeys: { ...base.sttApiKeys, ...(saved.sttApiKeys || {}) }
  };
}

function normalizeForMatch(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function computeRms(floatArr) {
  if (!floatArr || floatArr.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < floatArr.length; i++) {
    const v = floatArr[i];
    sum += v * v;
  }
  return Math.sqrt(sum / floatArr.length);
}

class AiCallEngine {
  constructor() {
    this.config = this._loadConfig();
    this.elevenLabsApiKey = this._loadElevenLabsKey();

    // Runtime state
    this.isActive = false;
    this.isPaused = false;
    this.pauseUntil = null;
    this.pauseRemainingSec = 0;
    this.status = 'idle'; // 'idle' | 'starting' | 'listening' | 'speech_detected' | 'thinking' | 'speaking' | 'paused' | 'error'
    this.error = '';
    this.lastWarning = '';
    this.othersActive = false;
    this.micActive = false;
    this.lastLatencyMs = 0;

    // Conversation & budget
    this.history = [];
    this.messagesLog = [];
    this.stats = {
      inputTokens: 0,
      outputTokens: 0,
      sttSeconds: 0,
      ttsChars: 0,
      requests: 0,
      estimatedCostUsd: 0
    };

    // Audio pipeline
    this._audioCtx = null;
    this._othersStream = null;
    this._micStream = null;
    this._othersGain = null;
    this._micGain = null;
    this._mixGain = null;
    this._processor = null;
    this._zeroOut = null;
    this._othersAnalyser = null;
    this._micAnalyser = null;
    this._othersBuf = null;
    this._micBuf = null;

    // VAD buffers
    this._preRollChunks = [];
    this._speechChunks = [];
    this._speechSampleCount = 0;
    this._isCapturingSpeech = false;
    this._onsetStartedAt = 0;
    this._lastVoiceAt = 0;
    this._speechStartedAt = 0;
    this._echoCooldownUntil = 0;
    this._lastReplyEndedAt = 0;

    // Concurrency & timers
    this._turnId = 0;
    this._activeRequestId = null;
    this._pauseTimer = null;

    // Subscribers
    this._listeners = new Set();
    this._levelListeners = new Set();
  }

  _loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        return deepMergeConfig(DEFAULT_AI_CALL_CONFIG, JSON.parse(raw));
      }
    } catch {}
    return deepMergeConfig(DEFAULT_AI_CALL_CONFIG, null);
  }

  _saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.config));
    } catch {}
  }

  _loadElevenLabsKey() {
    try {
      return localStorage.getItem(ELEVEN_KEY_STORAGE) || '';
    } catch {
      return '';
    }
  }

  setElevenLabsApiKey(key) {
    this.elevenLabsApiKey = String(key || '').trim();
    try {
      localStorage.setItem(ELEVEN_KEY_STORAGE, this.elevenLabsApiKey);
    } catch {}
    this._emit();
  }

  refreshElevenLabsKeyFromStorage() {
    const fresh = this._loadElevenLabsKey();
    if (fresh !== this.elevenLabsApiKey) {
      this.elevenLabsApiKey = fresh;
      this._emit();
    }
  }

  getSnapshot() {
    return {
      config: this.config,
      elevenLabsApiKey: this.elevenLabsApiKey,
      isActive: this.isActive,
      isPaused: this.isPaused,
      pauseUntil: this.pauseUntil,
      pauseRemainingSec: this.pauseRemainingSec,
      status: this.status,
      error: this.error,
      lastWarning: this.lastWarning,
      othersActive: this.othersActive,
      micActive: this.micActive,
      lastLatencyMs: this.lastLatencyMs,
      messagesLog: this.messagesLog,
      historyCount: Math.floor(this.history.length / 2),
      stats: { ...this.stats }
    };
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    listener(this.getSnapshot());
    return () => this._listeners.delete(listener);
  }

  subscribeLevels(listener) {
    if (typeof listener !== 'function') return () => {};
    this._levelListeners.add(listener);
    return () => this._levelListeners.delete(listener);
  }

  _emit() {
    const snap = this.getSnapshot();
    for (const fn of this._listeners) {
      try { fn(snap); } catch {}
    }
  }

  _emitLevels(levels) {
    for (const fn of this._levelListeners) {
      try { fn(levels); } catch {}
    }
  }

  _setStatus(status, error = '') {
    this.status = status;
    if (status === 'error') {
      this.error = error || 'Erreur inconnue';
    } else if (error === '') {
      this.error = '';
    }
    this._emit();
  }

  _recomputeCost() {
    this.stats.estimatedCostUsd = estimateCostUsd(this.stats, this.config);
  }

  updateConfig(patch) {
    const prevProvider = this.config.provider;
    const prevListenOthers = this.config.listenOthers;
    const prevListenMic = this.config.listenMic;
    const prevMicDeviceId = this.config.micDeviceId;

    this.config = deepMergeConfig(this.config, patch);

    // Smart STT defaults when switching LLM provider
    if (patch.provider && patch.provider !== prevProvider && !patch.sttProvider) {
      if (patch.provider === 'gemini') {
        const hasOtherStt = this.config.sttApiKeys?.groq || this.config.sttApiKeys?.deepgram || this.config.sttApiKeys?.openai;
        if (!hasOtherStt) {
          this.config.sttProvider = 'gemini_direct';
        }
      } else if (this.config.sttProvider === 'gemini_direct') {
        if (patch.provider === 'openai' || this.config.apiKeys?.openai) {
          this.config.sttProvider = 'openai';
        } else {
          this.config.sttProvider = 'groq';
        }
      }
    }

    this._saveConfig();
    this._recomputeCost();

    // Hot-apply audio gains if active
    if (this.isActive && this._audioCtx) {
      if (this._othersGain) {
        this._othersGain.gain.setTargetAtTime(this.config.listenOthers ? 1.0 : 0.0, this._audioCtx.currentTime, 0.02);
      }
      if (this._micGain) {
        this._micGain.gain.setTargetAtTime(this.config.listenMic ? 1.0 : 0.0, this._audioCtx.currentTime, 0.02);
      }
      if (this.config.listenOthers && !prevListenOthers && !this.othersActive) {
        this._attachOthersStream().catch(() => {});
      }
      if ((this.config.listenMic && !prevListenMic && !this.micActive) ||
          (this.config.micDeviceId !== prevMicDeviceId && this.config.listenMic)) {
        this._attachMicStream().catch(() => {});
      }
    }

    this._emit();
  }

  getResolvedLlmKey() {
    const p = this.config.provider;
    return String(this.config.apiKeys?.[p] || '').trim();
  }

  getResolvedModel() {
    const p = this.config.provider;
    const meta = getProviderMeta(p);
    return String(this.config.models?.[p] || meta.defaultModel || '').trim();
  }

  getResolvedSttKey() {
    const stt = this.config.sttProvider;
    if (stt === 'gemini_direct') return this.getResolvedLlmKey();
    const own = String(this.config.sttApiKeys?.[stt] || '').trim();
    if (own) return own;
    // Seamless key reuse
    if (stt === 'openai') return String(this.config.apiKeys?.openai || '').trim();
    if (stt === 'groq') return String(this.config.apiKeys?.groq || '').trim();
    return '';
  }

  getSelectedNeuralVoiceEdgeId() {
    const found = NEURAL_VOICES.find((v) => v.id === this.config.neuralVoiceId);
    return found?.edgeVoice || 'fr-FR-RemyMultilingualNeural';
  }

  validateBeforeStart() {
    const provMeta = getProviderMeta(this.config.provider);
    if (provMeta.needsApiKey && !this.getResolvedLlmKey()) {
      return `Ajoute ta clé API ${provMeta.shortName} avant de démarrer.`;
    }
    if (this.config.sttProvider === 'gemini_direct' && this.config.provider !== 'gemini') {
      return 'Audio Direct fonctionne uniquement avec Google Gemini. Choisis Groq Whisper, OpenAI Whisper ou Deepgram.';
    }
    if (this.config.sttProvider !== 'gemini_direct' && this.config.sttProvider !== 'custom' && !this.getResolvedSttKey()) {
      const label = this.config.sttProvider === 'groq' ? 'Groq' : this.config.sttProvider === 'deepgram' ? 'Deepgram' : 'OpenAI';
      return `Ajoute une clé API ${label} pour la transcription vocale (STT), ou passe sur Gemini Audio Direct.`;
    }
    if (this.config.ttsEngine === 'elevenlabs') {
      this.refreshElevenLabsKeyFromStorage();
      if (!this.elevenLabsApiKey) {
        return 'Ajoute ta clé API ElevenLabs (ou bascule sur Microsoft Neural HD gratuit).';
      }
      if (!this.config.elevenLabsVoiceId) {
        return 'Charge et sélectionne une voix ElevenLabs.';
      }
    }
    if (!this.config.listenOthers && !this.config.listenMic) {
      return 'Active au moins une source audio : Les autres (appel) ou Mon micro.';
    }
    return null;
  }

  clearHistory() {
    this.history = [];
    this.messagesLog = [];
    this._emit();
  }

  clearError() {
    this.error = '';
    this.lastWarning = '';
    if (this.status === 'error' && !this.isActive) {
      this.status = 'idle';
    }
    this._emit();
  }

  resetStats() {
    this.stats = {
      inputTokens: 0,
      outputTokens: 0,
      sttSeconds: 0,
      ttsChars: 0,
      requests: 0,
      estimatedCostUsd: 0
    };
    this._emit();
  }

  async _attachOthersStream() {
    if (!this._audioCtx || !this._mixGain) return false;
    if (this._othersStream) {
      this._othersStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      this._othersStream = null;
    }
    this.othersActive = false;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true
      });
      // Immediately release video capture — keep only system/Discord loopback audio!
      stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch {} });
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0 || audioTracks[0].readyState !== 'live') {
        throw new Error('Piste audio système indisponible');
      }
      audioTracks[0].onended = () => {
        this.othersActive = false;
        this._emit();
      };
      this._othersStream = stream;
      const src = this._audioCtx.createMediaStreamSource(stream);
      const gain = this._audioCtx.createGain();
      gain.gain.value = this.config.listenOthers ? 1.0 : 0.0;
      const analyser = this._audioCtx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(gain);
      gain.connect(analyser);
      gain.connect(this._mixGain);
      this._othersGain = gain;
      this._othersAnalyser = analyser;
      this._othersBuf = new Float32Array(analyser.fftSize);
      this.othersActive = true;
      this._emit();
      return true;
    } catch (err) {
      console.warn('[AiCall] Loopback capture failed:', err?.message || err);
      this.lastWarning = 'Capture de l\'appel (les autres) indisponible — vérifie les permissions Windows.';
      this.othersActive = false;
      this._emit();
      return false;
    }
  }

  async _attachMicStream() {
    if (!this._audioCtx || !this._mixGain) return false;
    if (this._micStream) {
      this._micStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      this._micStream = null;
    }
    this.micActive = false;
    try {
      const savedMic = this.config.micDeviceId || localStorage.getItem('freepad_selected_mic') || '';
      const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      };
      if (savedMic && savedMic !== 'default' && savedMic !== 'none') {
        audioConstraints.deviceId = { ideal: savedMic };
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) throw new Error('Aucune piste micro');
      audioTracks[0].onended = () => {
        this.micActive = false;
        this._emit();
      };
      this._micStream = stream;
      const src = this._audioCtx.createMediaStreamSource(stream);
      const gain = this._audioCtx.createGain();
      gain.gain.value = this.config.listenMic ? 1.0 : 0.0;
      const analyser = this._audioCtx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(gain);
      gain.connect(analyser);
      gain.connect(this._mixGain);
      this._micGain = gain;
      this._micAnalyser = analyser;
      this._micBuf = new Float32Array(analyser.fftSize);
      this.micActive = true;
      this._emit();
      return true;
    } catch (err) {
      console.warn('[AiCall] Mic capture failed:', err?.message || err);
      this.lastWarning = 'Capture du micro indisponible.';
      this.micActive = false;
      this._emit();
      return false;
    }
  }

  async start() {
    if (this.isActive) return true;
    const validationError = this.validateBeforeStart();
    if (validationError) {
      this._setStatus('error', validationError);
      return false;
    }

    this.lastWarning = '';
    this._clearPauseTimer();
    this.isPaused = false;
    this.pauseUntil = null;
    this.pauseRemainingSec = 0;
    this._setStatus('starting');

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx({ latencyHint: 'interactive' });
      if (ctx.state === 'suspended') await ctx.resume();
      this._audioCtx = ctx;

      const mixGain = ctx.createGain();
      mixGain.gain.value = 1.0;
      mixGain.channelCount = 1;
      mixGain.channelCountMode = 'explicit';
      this._mixGain = mixGain;

      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const zeroOut = ctx.createGain();
      zeroOut.gain.value = 0.0;
      this._processor = processor;
      this._zeroOut = zeroOut;

      mixGain.connect(processor);
      processor.connect(zeroOut);
      zeroOut.connect(ctx.destination);

      this._resetVadBuffers();

      processor.onaudioprocess = (e) => {
        this._handleAudioFrame(e.inputBuffer.getChannelData(0));
      };

      const tasks = [];
      if (this.config.listenOthers) tasks.push(this._attachOthersStream());
      if (this.config.listenMic) tasks.push(this._attachMicStream());
      await Promise.all(tasks);

      if (!this.othersActive && !this.micActive) {
        throw new Error('Impossible de capter l\'audio (ni appel système, ni micro).');
      }

      this.isActive = true;
      this._echoCooldownUntil = Date.now() + 350;
      this._setStatus('listening');
      return true;
    } catch (err) {
      console.error('[AiCall] Start error:', err);
      this._teardownAudio();
      this.isActive = false;
      this._setStatus('error', err?.message || 'Erreur au démarrage');
      return false;
    }
  }

  _resetVadBuffers() {
    this._preRollChunks = [];
    this._speechChunks = [];
    this._speechSampleCount = 0;
    this._isCapturingSpeech = false;
    this._onsetStartedAt = 0;
    this._lastVoiceAt = 0;
    this._speechStartedAt = 0;
  }

  _teardownAudio() {
    if (this._processor) {
      try {
        this._processor.onaudioprocess = null;
        this._processor.disconnect();
      } catch {}
      this._processor = null;
    }
    if (this._zeroOut) {
      try { this._zeroOut.disconnect(); } catch {}
      this._zeroOut = null;
    }
    if (this._mixGain) {
      try { this._mixGain.disconnect(); } catch {}
      this._mixGain = null;
    }
    if (this._othersStream) {
      this._othersStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      this._othersStream = null;
    }
    if (this._micStream) {
      this._micStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      this._micStream = null;
    }
    this._othersGain = null;
    this._micGain = null;
    this._othersAnalyser = null;
    this._micAnalyser = null;
    this.othersActive = false;
    this.micActive = false;
    if (this._audioCtx) {
      try { this._audioCtx.close(); } catch {}
      this._audioCtx = null;
    }
    this._resetVadBuffers();
    this._emitLevels({ mic: 0, others: 0, mixed: 0 });
  }

  stop() {
    this._clearPauseTimer();
    this.abortCurrentTurn(false);
    this._teardownAudio();
    this.isActive = false;
    this.isPaused = false;
    this.pauseUntil = null;
    this.pauseRemainingSec = 0;
    this._setStatus('idle');
  }

  _clearPauseTimer() {
    if (this._pauseTimer) {
      clearInterval(this._pauseTimer);
      this._pauseTimer = null;
    }
  }

  pause(durationSeconds = null) {
    if (!this.isActive) return;
    this._clearPauseTimer();
    this.abortCurrentTurn(false);
    this._resetVadBuffers();
    this.isPaused = true;

    if (durationSeconds && Number(durationSeconds) > 0) {
      const secs = Math.max(1, Math.round(Number(durationSeconds)));
      this.pauseUntil = Date.now() + secs * 1000;
      this.pauseRemainingSec = secs;
      this._pauseTimer = setInterval(() => {
        if (!this.isActive || !this.isPaused || !this.pauseUntil) {
          this._clearPauseTimer();
          return;
        }
        const rem = Math.ceil((this.pauseUntil - Date.now()) / 1000);
        if (rem <= 0) {
          this.resume();
        } else if (rem !== this.pauseRemainingSec) {
          this.pauseRemainingSec = rem;
          this._emit();
        }
      }, 250);
    } else {
      this.pauseUntil = null;
      this.pauseRemainingSec = 0;
    }
    this._setStatus('paused');
  }

  resume() {
    if (!this.isActive) return;
    this._clearPauseTimer();
    this.isPaused = false;
    this.pauseUntil = null;
    this.pauseRemainingSec = 0;
    this._resetVadBuffers();
    this._echoCooldownUntil = Date.now() + 300;
    this._setStatus('listening');
  }

  togglePauseOrStart() {
    if (!this.isActive) {
      return this.start();
    }
    if (this.isPaused) {
      this.resume();
    } else {
      this.pause(null);
    }
    return true;
  }

  abortCurrentTurn(returnToListening = true) {
    this._turnId++;
    if (this._activeRequestId) {
      const reqId = this._activeRequestId;
      this._activeRequestId = null;
      window.electronAPI?.aiCallAbort?.({ requestId: reqId }).catch(() => {});
    }
    if (this.status === 'speaking' || soundEngine.currentSoundId?.startsWith('ai-speech-')) {
      soundEngine.stop(false);
    }
    this._resetVadBuffers();
    this._echoCooldownUntil = Date.now() + (this.config.echoCooldownMs || 700);
    if (returnToListening && this.isActive && !this.isPaused) {
      this._setStatus('listening');
    }
  }

  _sampleIndividualLevels() {
    let others = 0;
    let mic = 0;
    if (this._othersAnalyser && this._othersBuf && this.config.listenOthers) {
      this._othersAnalyser.getFloatTimeDomainData(this._othersBuf);
      others = computeRms(this._othersBuf);
    }
    if (this._micAnalyser && this._micBuf && this.config.listenMic) {
      this._micAnalyser.getFloatTimeDomainData(this._micBuf);
      mic = computeRms(this._micBuf);
    }
    return { others, mic };
  }

  _handleAudioFrame(inputData) {
    if (!this.isActive || !this._audioCtx) return;

    const mixedRms = computeRms(inputData);
    const { others, mic } = this._sampleIndividualLevels();
    this._emitLevels({ mic, others, mixed: mixedRms });

    const now = Date.now();
    // Suppress VAD while paused, thinking, speaking, or draining echo tail
    if (
      this.isPaused ||
      this.status === 'thinking' ||
      this.status === 'speaking' ||
      now < this._echoCooldownUntil
    ) {
      if (this._isCapturingSpeech) {
        this._resetVadBuffers();
      }
      return;
    }

    // Cooldown between consecutive AI replies
    const cooldownMs = Math.max(0, (Number(this.config.cooldownSeconds) || 0) * 1000);
    if (cooldownMs > 0 && this._lastReplyEndedAt > 0 && now - this._lastReplyEndedAt < cooldownMs) {
      return;
    }

    const chunk = new Float32Array(inputData);
    const threshold = Math.max(0.004, Number(this.config.vadThreshold) || 0.022);
    const releaseThreshold = threshold * 0.78;
    const silenceMs = Math.max(400, Number(this.config.silenceDurationMs) || 850);
    const minSpeechMs = Math.max(250, Number(this.config.minSpeechMs) || 450);
    const maxSpeechMs = Math.max(3000, Number(this.config.maxSpeechMs) || 12000);

    // Maintain ~400ms pre-roll (5 chunks * 4096 / 48000 ≈ 426ms)
    this._preRollChunks.push(chunk);
    if (this._preRollChunks.length > 5) {
      this._preRollChunks.shift();
    }

    if (!this._isCapturingSpeech) {
      if (mixedRms >= threshold) {
        if (!this._onsetStartedAt) this._onsetStartedAt = now;
        if (now - this._onsetStartedAt >= 90) {
          this._isCapturingSpeech = true;
          this._speechStartedAt = this._onsetStartedAt;
          this._lastVoiceAt = now;
          this._speechChunks = this._preRollChunks.slice();
          this._speechSampleCount = this._speechChunks.reduce((acc, c) => acc + c.length, 0);
          if (this.status !== 'speech_detected') this._setStatus('speech_detected');
        }
      } else {
        this._onsetStartedAt = 0;
      }
      return;
    }

    // Currently capturing speech
    this._speechChunks.push(chunk);
    this._speechSampleCount += chunk.length;
    if (mixedRms >= releaseThreshold) {
      this._lastVoiceAt = now;
    }

    const elapsedSpeechMs = now - this._speechStartedAt;
    const elapsedSilenceMs = now - this._lastVoiceAt;

    if (elapsedSilenceMs >= silenceMs || elapsedSpeechMs >= maxSpeechMs) {
      const chunks = this._speechChunks;
      const totalSamples = this._speechSampleCount;
      const sampleRate = this._audioCtx.sampleRate;
      const durationMs = (totalSamples / sampleRate) * 1000;
      this._resetVadBuffers();

      if (durationMs >= minSpeechMs) {
        this._processUtteranceChunks(chunks, totalSamples, sampleRate).catch((e) => {
          console.error('[AiCall] Utterance error:', e);
        });
      } else if (this.isActive && !this.isPaused && this.status === 'speech_detected') {
        this._setStatus('listening');
      }
    }
  }

  _buildHistorySlice() {
    const limitPairs = Math.max(0, Math.min(16, Number(this.config.historyLimit) || 0));
    if (limitPairs === 0) return [];
    const maxMsgs = limitPairs * 2;
    return this.history.slice(-maxMsgs);
  }

  _pushHistory(userText, aiReply) {
    if (userText) this.history.push({ role: 'user', content: userText });
    if (aiReply) this.history.push({ role: 'assistant', content: aiReply });
    const maxKeep = 24;
    if (this.history.length > maxKeep) {
      this.history = this.history.slice(-maxKeep);
    }
  }

  _appendLog(entry) {
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    this.messagesLog = [{ id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, time, ...entry }, ...this.messagesLog].slice(0, 30);
    this._emit();
  }

  async _processUtteranceChunks(chunks, totalSamples, sampleRate) {
    const turnId = ++this._turnId;
    const reqId = `req-${Date.now()}-${turnId}`;
    this._activeRequestId = reqId;
    const turnStartedAt = Date.now();
    this._setStatus('thinking');

    try {
      // Merge Float32 chunks
      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }

      const wavBytes = encodeWav16kMono(merged, sampleRate);
      const audioDurationSec = totalSamples / sampleRate;

      const systemPrompt = buildCompactSystemPrompt({
        aiName: this.config.aiName,
        persona: this.config.persona,
        listenMic: this.config.listenMic,
        listenOthers: this.config.listenOthers
      });
      const wakeWords = String(this.config.wakeWords || '')
        .split(',')
        .map((w) => w.trim())
        .filter(Boolean);

      let heard = '';
      let reply = '';
      let sttMs = 0;
      let llmMs = 0;
      let inputTokens = 0;
      let outputTokens = 0;

      // PATH A: GEMINI DIRECT AUDIO (single API call, no separate STT key!)
      if (this.config.sttProvider === 'gemini_direct' && this.config.provider === 'gemini') {
        const res = await window.electronAPI.aiCallChat({
          requestId: reqId,
          provider: 'gemini',
          apiKey: this.getResolvedLlmKey(),
          model: this.getResolvedModel(),
          systemPrompt,
          messages: this._buildHistorySlice(),
          maxTokens: this.config.maxTokens,
          temperature: this.config.temperature,
          audioBytes: wavBytes,
          wakeMode: this.config.triggerMode,
          wakeWords
        });
        if (turnId !== this._turnId || !this.isActive || this.isPaused) return;
        if (!res?.success) {
          if (res?.aborted) return;
          throw new Error(res?.error || 'Erreur Gemini Audio Direct');
        }
        llmMs = res.latencyMs || 0;
        inputTokens = res.usage?.inputTokens || 0;
        outputTokens = res.usage?.outputTokens || 0;
        this.stats.inputTokens += inputTokens;
        this.stats.outputTokens += outputTokens;
        this.stats.requests += 1;
        this._recomputeCost();

        if (res.skip || !res.reply) {
          this._setStatus('listening');
          return;
        }
        heard = res.heard || '(audio)';
        reply = res.reply;
      } else {
        // PATH B: DEDICATED STT -> MULTI-PROVIDER LLM
        const sttRes = await window.electronAPI.aiCallTranscribe({
          requestId: reqId,
          sttProvider: this.config.sttProvider,
          apiKey: this.getResolvedSttKey(),
          baseUrl: this.config.sttCustomBaseUrl,
          model: this.config.sttModel,
          language: this.config.sttLanguage || 'fr',
          audioBytes: wavBytes
        });
        if (turnId !== this._turnId || !this.isActive || this.isPaused) return;
        if (!sttRes?.success) {
          if (sttRes?.aborted) return;
          throw new Error(sttRes?.error || 'Erreur transcription STT');
        }
        sttMs = sttRes.latencyMs || 0;
        this.stats.sttSeconds += audioDurationSec;
        this._recomputeCost();

        heard = String(sttRes.text || '').trim();
        if (sttRes.skip || !heard) {
          this._setStatus('listening');
          return;
        }

        // Optional wake word filter (saves LLM tokens!)
        if (this.config.triggerMode === 'wakeword' && wakeWords.length > 0) {
          const normHeard = normalizeForMatch(heard);
          const matched = wakeWords.some((w) => normHeard.includes(normalizeForMatch(w)));
          if (!matched) {
            this._setStatus('listening');
            return;
          }
        }

        const historySlice = this._buildHistorySlice();
        const messages = [...historySlice, { role: 'user', content: heard }];

        const llmRes = await window.electronAPI.aiCallChat({
          requestId: reqId,
          provider: this.config.provider,
          apiKey: this.getResolvedLlmKey(),
          baseUrl: this.config.customBaseUrl,
          model: this.getResolvedModel(),
          systemPrompt,
          messages,
          maxTokens: this.config.maxTokens,
          temperature: this.config.temperature
        });
        if (turnId !== this._turnId || !this.isActive || this.isPaused) return;
        if (!llmRes?.success) {
          if (llmRes?.aborted) return;
          throw new Error(llmRes?.error || 'Erreur API IA');
        }
        llmMs = llmRes.latencyMs || 0;
        inputTokens = llmRes.usage?.inputTokens || 0;
        outputTokens = llmRes.usage?.outputTokens || 0;
        this.stats.inputTokens += inputTokens;
        this.stats.outputTokens += outputTokens;
        this.stats.requests += 1;
        this._recomputeCost();

        reply = String(llmRes.reply || '').trim();
        if (!reply) {
          this._setStatus('listening');
          return;
        }
      }

      this._pushHistory(heard, reply);

      // TTS Synthesis & Playback into Mic (APO) + Headphones
      await this._synthesizeAndSpeak(reply, {
        turnId,
        reqId,
        heard,
        sttMs,
        llmMs,
        inputTokens,
        outputTokens,
        totalBeforeTtsMs: Date.now() - turnStartedAt
      });
    } catch (err) {
      if (turnId !== this._turnId) return;
      console.error('[AiCall] Pipeline error:', err);
      this.lastWarning = err?.message || 'Erreur lors de la réponse IA';
      this._appendLog({ type: 'error', heard: '', reply: this.lastWarning, latencyMs: Date.now() - turnStartedAt });
      if (this.isActive && !this.isPaused) {
        this._echoCooldownUntil = Date.now() + 900;
        this._setStatus('listening');
      }
    } finally {
      if (this._activeRequestId === reqId) {
        this._activeRequestId = null;
      }
    }
  }

  async _synthesizeAndSpeak(reply, meta = {}) {
    const cleanReply = cleanTextForSpeech(reply);
    if (!cleanReply) {
      if (this.isActive && !this.isPaused) this._setStatus('listening');
      return;
    }

    const turnId = meta.turnId ?? this._turnId;
    const reqId = meta.reqId ?? `tts-${Date.now()}-${turnId}`;
    this._activeRequestId = reqId;

    const ttsRes = await window.electronAPI.aiCallTts({
      requestId: reqId,
      engine: this.config.ttsEngine,
      text: cleanReply,
      voice: this.config.ttsEngine === 'elevenlabs'
        ? this.config.elevenLabsVoiceId
        : this.getSelectedNeuralVoiceEdgeId(),
      apiKey: this.config.ttsEngine === 'elevenlabs' ? this.elevenLabsApiKey : '',
      elevenModelId: this.config.elevenLabsModel,
      stability: this.config.elevenStability,
      similarityBoost: this.config.elevenSimilarity
    });

    if (turnId !== this._turnId) return;
    if (!ttsRes?.success) {
      if (ttsRes?.aborted) return;
      throw new Error(ttsRes?.error || 'Erreur synthèse vocale');
    }

    const ttsMs = ttsRes.latencyMs || 0;
    const totalLatencyMs = (meta.totalBeforeTtsMs || 0) + ttsMs;
    this.lastLatencyMs = totalLatencyMs;
    this.stats.ttsChars += ttsRes.chars || cleanReply.length;
    this._recomputeCost();

    if (meta.heard !== undefined && meta.heard !== null) {
      this._appendLog({
        type: 'exchange',
        heard: meta.heard,
        reply: cleanReply,
        sttMs: meta.sttMs || 0,
        llmMs: meta.llmMs || 0,
        ttsMs,
        latencyMs: totalLatencyMs,
        inputTokens: meta.inputTokens || 0,
        outputTokens: meta.outputTokens || 0,
        engine: ttsRes.engine || this.config.ttsEngine
      });
    }

    this._setStatus('speaking');
    await soundEngine.playAiSpeech(ttsRes.audioBytes, {
      volume: this.config.aiVolume,
      monitorLocal: this.config.monitorLocal,
      onFinish: () => {
        if (turnId !== this._turnId) return;
        this._lastReplyEndedAt = Date.now();
        this._echoCooldownUntil = Date.now() + (this.config.echoCooldownMs || 700);
        this._resetVadBuffers();
        if (this.isActive && !this.isPaused) {
          this._setStatus('listening');
        } else if (!this.isActive) {
          this._setStatus('idle');
        }
      }
    });
  }

  /**
   * Manually send a text prompt (works even while idle to test LLM + voice in 1 click!).
   */
  async sendTextPrompt(text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    const provMeta = getProviderMeta(this.config.provider);
    if (provMeta.needsApiKey && !this.getResolvedLlmKey()) {
      this._appendLog({ type: 'error', heard: clean, reply: `Clé API ${provMeta.shortName} manquante.` });
      return false;
    }
    if (this.config.ttsEngine === 'elevenlabs') {
      this.refreshElevenLabsKeyFromStorage();
      if (!this.elevenLabsApiKey || !this.config.elevenLabsVoiceId) {
        this._appendLog({ type: 'error', heard: clean, reply: 'Configure ta clé et ta voix ElevenLabs.' });
        return false;
      }
    }

    const turnId = ++this._turnId;
    const reqId = `manual-${Date.now()}-${turnId}`;
    this._activeRequestId = reqId;
    const startedAt = Date.now();
    this._setStatus('thinking');

    try {
      const systemPrompt = buildCompactSystemPrompt({
        aiName: this.config.aiName,
        persona: this.config.persona,
        listenMic: this.config.listenMic,
        listenOthers: this.config.listenOthers
      });
      const messages = [...this._buildHistorySlice(), { role: 'user', content: clean }];
      const res = await window.electronAPI.aiCallChat({
        requestId: reqId,
        provider: this.config.provider,
        apiKey: this.getResolvedLlmKey(),
        baseUrl: this.config.customBaseUrl,
        model: this.getResolvedModel(),
        systemPrompt,
        messages,
        maxTokens: this.config.maxTokens,
        temperature: this.config.temperature
      });
      if (turnId !== this._turnId) return false;
      if (!res?.success) {
        if (res?.aborted) return false;
        throw new Error(res?.error || 'Erreur API IA');
      }

      const inputTokens = res.usage?.inputTokens || 0;
      const outputTokens = res.usage?.outputTokens || 0;
      this.stats.inputTokens += inputTokens;
      this.stats.outputTokens += outputTokens;
      this.stats.requests += 1;
      this._recomputeCost();

      const reply = String(res.reply || '').trim();
      if (!reply) throw new Error('Réponse vide');

      this._pushHistory(clean, reply);
      await this._synthesizeAndSpeak(reply, {
        turnId,
        reqId,
        heard: clean,
        sttMs: 0,
        llmMs: res.latencyMs || 0,
        inputTokens,
        outputTokens,
        totalBeforeTtsMs: Date.now() - startedAt
      });
      return true;
    } catch (err) {
      if (turnId !== this._turnId) return false;
      this._appendLog({ type: 'error', heard: clean, reply: err?.message || 'Erreur' });
      this._setStatus(this.isActive ? (this.isPaused ? 'paused' : 'listening') : 'idle');
      return false;
    } finally {
      if (this._activeRequestId === reqId) this._activeRequestId = null;
    }
  }

  /**
   * Test the LLM connection with a minimal 10-token prompt.
   */
  async testLlmConnection() {
    const provMeta = getProviderMeta(this.config.provider);
    if (provMeta.needsApiKey && !this.getResolvedLlmKey()) {
      return { success: false, error: `Clé API ${provMeta.shortName} manquante` };
    }
    const res = await window.electronAPI.aiCallChat({
      requestId: `test-${Date.now()}`,
      provider: this.config.provider,
      apiKey: this.getResolvedLlmKey(),
      baseUrl: this.config.customBaseUrl,
      model: this.getResolvedModel(),
      systemPrompt: 'Réponds juste OK.',
      messages: [{ role: 'user', content: 'Test' }],
      maxTokens: 12,
      temperature: 0
    });
    return res;
  }

  /**
   * Preview the currently selected voice locally.
   */
  async previewVoice(sampleText = 'Salut tout le monde, je suis prêt pour l\'appel !') {
    if (this.config.ttsEngine === 'elevenlabs') {
      this.refreshElevenLabsKeyFromStorage();
      if (!this.elevenLabsApiKey) {
        return { success: false, error: 'Clé API ElevenLabs manquante' };
      }
      if (!this.config.elevenLabsVoiceId) {
        return { success: false, error: 'Sélectionne une voix ElevenLabs' };
      }
    }
    const ttsRes = await window.electronAPI.aiCallTts({
      requestId: `preview-${Date.now()}`,
      engine: this.config.ttsEngine,
      text: sampleText,
      voice: this.config.ttsEngine === 'elevenlabs'
        ? this.config.elevenLabsVoiceId
        : this.getSelectedNeuralVoiceEdgeId(),
      apiKey: this.config.ttsEngine === 'elevenlabs' ? this.elevenLabsApiKey : '',
      elevenModelId: this.config.elevenLabsModel,
      stability: this.config.elevenStability,
      similarityBoost: this.config.elevenSimilarity
    });
    if (!ttsRes?.success) return ttsRes;
    const prevStatus = this.status;
    this._echoCooldownUntil = Date.now() + 5000;
    await soundEngine.playAiSpeech(ttsRes.audioBytes, {
      volume: this.config.aiVolume,
      monitorLocal: true,
      onFinish: () => {
        this._echoCooldownUntil = Date.now() + (this.config.echoCooldownMs || 700);
        if (this.isActive && !this.isPaused && prevStatus === 'listening') {
          this._setStatus('listening');
        }
      }
    });
    return { success: true, latencyMs: ttsRes.latencyMs };
  }
}

export const aiCallEngine = new AiCallEngine();
export default aiCallEngine;
