/**
 * FreePad SoundEngine — Dual-Output (Headphones + Mic Injection) with Microphone Passthrough
 */
import voiceChangerEngine from './VoiceChangerEngine';
class SoundEngine {
  constructor() {
    this.ctx = null;
    this.broadcastCtx = null;
    this.audioCache = new Map(); // url -> AudioBuffer (LRU bounded)
    this.maxAudioCacheEntries = 40;
    this.pcmCache = new Map(); // key -> Uint8Array (LRU bounded)
    this.maxPcmCacheEntries = 16;
    this.maxPcmCacheBytes = 24 * 1024 * 1024;
    this.pcmCacheBytes = 0;

    // Reusable analyser buffers (zero 60 FPS GC churn)
    this._micFloatData = null;
    this._micByteData = null;
    this._vizData = null;

    // Time subscribers (prevents 60 FPS full-App React re-renders)
    this.timeListeners = new Set();

    // Sources and state
    this.currentSources = [];
    this.currentSoundId = null;
    this.startTime = 0;
    this.pauseOffset = 0;
    this.isPlaying = false;
    this.isPaused = false;
    this.duration = 0;

    // Gain nodes
    this.headphonesGain = null;
    this.broadcastGain = null;
    this.broadcastMasterGain = null;
    this.broadcastLimiter = null;
    this.micPassthroughGain = null;
    this.compressor = null;
    this.analyser = null;
    this.micAnalyser = null;

    // Microphone Passthrough Stream
    this.realMicStream = null;
    this.realMicSourceNode = null;
    this.isMicPassthroughEnabled = false;

    // Device IDs
    this.localDeviceId = 'default';
    this.broadcastDeviceId = 'default';

    // Volumes (calibrated with headroom to prevent Windows/Discord saturation)
    this.headphonesVolume = 0.8;
    this.micVolume = 0.9;
    this.realMicVolume = 1.0;
    this.loudnessBoost = 1.3; // Extra punch
    this.isNormalized = true;
    this.isLooping = false;
    this.isApoMode = true; // Direct Hardware APO Injection
    this.isSoundpadMode = true; // Legacy alias
    this.playSessionId = 0; // Concurrency guard to eliminate double playback
    this.lastPlayTime = 0;
    this.lastPlaySoundId = null;

    // Callbacks
    this.onStateChange = null;
    this.onTimeUpdate = null;
    this.onEnded = null;
    this._aiSpeechCancelCb = null;

    this.rafId = null;
  }

  _clearAiSpeechCallback(invoke = true) {
    const cb = this._aiSpeechCancelCb;
    this._aiSpeechCancelCb = null;
    if (invoke && typeof cb === 'function') {
      try { cb(); } catch {}
    }
  }

  subscribeTime(listener) {
    if (typeof listener !== 'function') return () => {};
    this.timeListeners.add(listener);
    // Push current snapshot immediately
    if (this.duration > 0) {
      const curr = this.isPlaying && this.ctx
        ? (this.ctx.currentTime - this.startTime) % this.duration
        : this.pauseOffset;
      listener(curr, this.duration);
    } else {
      listener(0, 0);
    }
    return () => this.timeListeners.delete(listener);
  }

  _emitTimeUpdate(curr, dur) {
    if (this.onTimeUpdate) this.onTimeUpdate(curr, dur);
    if (this.timeListeners.size > 0) {
      for (const fn of this.timeListeners) {
        try { fn(curr, dur); } catch {}
      }
    }
  }

  _setPcmCache(key, uint8) {
    if (!key || !uint8 || uint8.byteLength > 8 * 1024 * 1024) return;
    if (this.pcmCache.has(key)) {
      const prev = this.pcmCache.get(key);
      this.pcmCacheBytes -= prev.byteLength;
      this.pcmCache.delete(key);
    }
    while (
      this.pcmCache.size >= this.maxPcmCacheEntries ||
      this.pcmCacheBytes + uint8.byteLength > this.maxPcmCacheBytes
    ) {
      const oldestKey = this.pcmCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.pcmCache.get(oldestKey);
      this.pcmCacheBytes -= oldest.byteLength;
      this.pcmCache.delete(oldestKey);
    }
    this.pcmCache.set(key, uint8);
    this.pcmCacheBytes += uint8.byteLength;
  }

  async get48kMonoPcm(buffer, volumeMultiplier = 1.0, loudnessBoost = 1.0, startOffset = 0, cacheKey = null) {
    try {
      const effectiveGain = Math.min(1.15, (volumeMultiplier || 1.0) * (loudnessBoost || 1.0));
      const fullKey = cacheKey
        ? `${cacheKey}|${effectiveGain.toFixed(2)}|${startOffset.toFixed(2)}`
        : null;
      if (fullKey && this.pcmCache.has(fullKey)) {
        const hit = this.pcmCache.get(fullKey);
        this.pcmCache.delete(fullKey);
        this.pcmCache.set(fullKey, hit);
        return hit;
      }

      const targetSampleRate = 48000;
      let float32;

      // Ultra-fast path: avoid spinning up an OfflineAudioContext when buffer is already 48 kHz!
      if (buffer.sampleRate === targetSampleRate) {
        const startFrame = Math.min(buffer.length, Math.max(0, Math.floor(startOffset * targetSampleRate)));
        const numFrames = Math.max(1, buffer.length - startFrame);
        float32 = new Float32Array(numFrames);
        const channels = buffer.numberOfChannels;
        if (channels === 1) {
          const ch0 = buffer.getChannelData(0);
          for (let i = 0; i < numFrames; i++) {
            let v = ch0[startFrame + i] * effectiveGain;
            if (v > 1.0) v = 1.0;
            else if (v < -1.0) v = -1.0;
            float32[i] = v;
          }
        } else {
          const chData = [];
          for (let c = 0; c < channels; c++) chData.push(buffer.getChannelData(c));
          const scale = effectiveGain / channels;
          for (let i = 0; i < numFrames; i++) {
            let sum = 0;
            const idx = startFrame + i;
            for (let c = 0; c < channels; c++) sum += chData[c][idx];
            let v = sum * scale;
            if (v > 1.0) v = 1.0;
            else if (v < -1.0) v = -1.0;
            float32[i] = v;
          }
        }
      } else {
        const duration = Math.max(0.01, buffer.duration - startOffset);
        const numFrames = Math.ceil(duration * targetSampleRate);
        const OfflineAudioContextClass = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const offlineCtx = new OfflineAudioContextClass(1, numFrames, targetSampleRate);

        const src = offlineCtx.createBufferSource();
        src.buffer = buffer;

        const gain = offlineCtx.createGain();
        gain.gain.setValueAtTime(effectiveGain, 0);

        src.connect(gain);
        gain.connect(offlineCtx.destination);

        src.start(0, startOffset);
        const rendered = await offlineCtx.startRendering();
        float32 = rendered.getChannelData(0);

        // Clamp samples cleanly to [-1.0, 1.0] to avoid DAC / Discord saturation
        for (let i = 0; i < float32.length; i++) {
          if (float32[i] > 1.0) float32[i] = 1.0;
          else if (float32[i] < -1.0) float32[i] = -1.0;
        }
      }

      const bytes = new Uint8Array(float32.buffer, float32.byteOffset, float32.byteLength);
      if (fullKey) this._setPcmCache(fullKey, bytes);
      return bytes;
    } catch (e) {
      console.warn("PCM conversion error:", e);
      return null;
    }
  }

  async init() {
    if (this.ctx) return;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioContextClass({ latencyHint: 'interactive' });

    // Local Headphones Master Gain
    this.headphonesGain = this.ctx.createGain();
    this.headphonesGain.gain.setValueAtTime(this.headphonesVolume, this.ctx.currentTime);

    // Dynamic Compressor for anti-saturation (Local headphones)
    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.setValueAtTime(-18, this.ctx.currentTime);
    this.compressor.knee.setValueAtTime(12, this.ctx.currentTime);
    this.compressor.ratio.setValueAtTime(6, this.ctx.currentTime);
    this.compressor.attack.setValueAtTime(0.003, this.ctx.currentTime);
    this.compressor.release.setValueAtTime(0.25, this.ctx.currentTime);

    // Analyser for real-time visualizer
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 128;
    this.analyser.smoothingTimeConstant = 0.8;

    // Connect Local Chain
    this.updateGraphRouting();

    // Only create secondary broadcast AudioContext when NOT in Direct APO mode (saves startup + audio thread overhead)
    if (!this.isApoMode) {
      this.ensureBroadcastCtx();
    }
  }

  ensureBroadcastCtx() {
    if (this.broadcastCtx) return this.broadcastCtx;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    try {
      this.broadcastCtx = new AudioContextClass({ latencyHint: 'interactive' });

      // Master Broadcast Gain Bus
      this.broadcastMasterGain = this.broadcastCtx.createGain();
      this.broadcastMasterGain.gain.setValueAtTime(1.0, this.broadcastCtx.currentTime);

      // Studio Brickwall Limiter: clamps any sum above -3.0 dBFS so distortion is physically impossible
      this.broadcastLimiter = this.broadcastCtx.createDynamicsCompressor();
      this.broadcastLimiter.threshold.setValueAtTime(-3.0, this.broadcastCtx.currentTime);
      this.broadcastLimiter.knee.setValueAtTime(3.0, this.broadcastCtx.currentTime);
      this.broadcastLimiter.ratio.setValueAtTime(16.0, this.broadcastCtx.currentTime);
      this.broadcastLimiter.attack.setValueAtTime(0.002, this.broadcastCtx.currentTime);
      this.broadcastLimiter.release.setValueAtTime(0.05, this.broadcastCtx.currentTime);

      // Soundboard sound injection gain node: full volume with headroom
      this.broadcastGain = this.broadcastCtx.createGain();
      this.broadcastGain.gain.setValueAtTime(this.micVolume * this.loudnessBoost, this.broadcastCtx.currentTime);
      this.broadcastGain.connect(this.broadcastMasterGain);
      this.broadcastMasterGain.connect(this.broadcastLimiter);

      // CRITICAL: NEVER connect broadcastLimiter to broadcastCtx.destination if broadcastDeviceId is 'default'!
      // This prevents audio from looping back into user headphones/speakers and causing double sounds or Larsen screech!
      if (this.broadcastDeviceId && this.broadcastDeviceId !== 'default') {
        this.broadcastLimiter.connect(this.broadcastCtx.destination);
        this.setOutputDevice('broadcast', this.broadcastDeviceId).catch(() => {});
      }
    } catch (e) {
      console.warn("Broadcast context:", e);
    }
    return this.broadcastCtx;
  }

  ensureBroadcastBridge() {
    // Purged VB-Cable passthrough - Fait par zioti
    // In Direct APO mode, microphone audio and morphed voice are injected directly into audiodg.exe!
    // We never route microphone audio into broadcastCtx or local speakers to eliminate any Larsen feedback screech.
  }

  updateGraphRouting() {
    if (!this.ctx) return;
    try {
      this.headphonesGain.disconnect();
      this.compressor.disconnect();
      this.analyser.disconnect();

      if (this.isNormalized) {
        this.headphonesGain.connect(this.compressor);
        this.compressor.connect(this.analyser);
      } else {
        this.headphonesGain.connect(this.analyser);
      }

      this.analyser.connect(this.ctx.destination);
    } catch (e) {
      console.warn("Routing update:", e);
    }
  }

  async setOutputDevice(type, deviceId) {
    if (type === 'local') {
      this.localDeviceId = deviceId;
      if (this.ctx && typeof this.ctx.setSinkId === 'function') {
        try {
          await this.ctx.setSinkId(deviceId);
        } catch (e) {
          console.warn("Error setting local sink ID:", e);
        }
      }
    } else if (type === 'broadcast') {
      this.broadcastDeviceId = deviceId;
      if (this.broadcastCtx && typeof this.broadcastCtx.setSinkId === 'function') {
        try {
          await this.broadcastCtx.setSinkId(deviceId);
        } catch (e) {
          console.warn("Error setting broadcastCtx sink ID:", e);
        }
      }
      this.ensureBroadcastBridge();
    }
  }

  // Acoustic speech level formula: High sensitivity calibrated for Windows USB/Headset mics (Fait par zioti)
  _calcAcousticLevel(peak, rms) {
    const amp = Math.max(peak, (rms || 0) * 1.8);
    // Background noise floor: 0.002 (-54 dBFS)
    if (amp < 0.002) return 0;
    // Map 0.002 to 0.35 smoothly to 0.0 .. 1.0 with perceptual power curve
    const normalized = Math.min(1.0, (amp - 0.002) / 0.33);
    return Math.min(1.0, Math.max(0, Math.pow(normalized, 0.75)));
  }

  async toggleMicPassthrough(enabled, inputDeviceId = null, inputDeviceLabel = '', forceRestart = false) {
    // Prevent concurrent mic toggle collisions (Windows WASAPI mutex)
    if (this._togglingMicPromise) {
      try { await this._togglingMicPromise; } catch (e) {}
    }
    this._togglingMicPromise = this._doToggleMicPassthrough(enabled, inputDeviceId, inputDeviceLabel, forceRestart);
    try {
      return await this._togglingMicPromise;
    } finally {
      this._togglingMicPromise = null;
    }
  }

  async _doToggleMicPassthrough(enabled, inputDeviceId = null, inputDeviceLabel = '', forceRestart = false) {
    if (!enabled || !inputDeviceId || inputDeviceId === 'none') {
      this.isMicPassthroughEnabled = false;
      this.stopRealMic();
      return;
    }

    // ANTI-FEEDBACK LOOP GUARD:
    // Never allow a virtual device (CABLE Output, Stereo Mix, Voicemeeter, Voicemod) to loop back into the broadcast bus!
    const lbl = (inputDeviceLabel || '').toLowerCase();
    const isVirtual = lbl.includes('cable') || lbl.includes('vb-audio') || lbl.includes('voicemeeter') || 
                      lbl.includes('virtual') || lbl.includes('stereo mix') || lbl.includes('mixage') || 
                      lbl.includes('what u hear') || lbl.includes('voicemod');
    if (isVirtual) {
      console.warn("Anti-Feedback Loop Guard: Blocked virtual loopback device from being fed into broadcast output:", inputDeviceLabel);
      this.isMicPassthroughEnabled = false;
      this.stopRealMic();
      return { blocked: true, reason: 'feedback_loop_prevention' };
    }

    this.isMicPassthroughEnabled = true;

    try {
      await this.init();
      if (this.ctx && this.ctx.state === 'suspended') {
        await this.ctx.resume();
      }
      if (this.broadcastCtx && this.broadcastCtx.state === 'suspended') {
        await this.broadcastCtx.resume();
      }

      // If already connected to this device and active, do not recreate stream (unless forceRestart is true)
      if (!forceRestart && this.realMicStream && this.realMicStream.active && 
          (this.realMicDeviceId === inputDeviceId || (!inputDeviceId && this.realMicDeviceId === 'default'))) {
        return;
      }

      // Stop previous mic stream cleanly
      this.stopRealMic();

      const hasSpecificId = inputDeviceId && inputDeviceId !== 'default' && inputDeviceId !== 'none';
      let stream = null;

      // Tier 1: Try exact binding with low-latency flags
      if (hasSpecificId) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              deviceId: { exact: inputDeviceId },
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false
            }
          });
        } catch (eExactRaw) {
          console.warn("Tier 1 mic capture (exact + raw) failed, trying Tier 2 (exact + standard):", eExactRaw?.message || eExactRaw);
          try {
            // Tier 2: Exact binding with standard flags (accepts Windows audio enhancements)
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                deviceId: { exact: inputDeviceId }
              }
            });
          } catch (eExactStd) {
            console.warn("Tier 2 mic capture (exact + std) failed, trying Tier 3 (ideal):", eExactStd?.message || eExactStd);
          }
        }
      }

      // Tier 3: Ideal binding if exact failed or default requested
      if (!stream) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              deviceId: hasSpecificId ? { ideal: inputDeviceId } : undefined
            }
          });
        } catch (eIdeal) {
          console.warn("Tier 3 mic capture (ideal) failed, falling back to Tier 4 (default audio):", eIdeal?.message || eIdeal);
          // Tier 4: Universal default capture
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      }

      if (!stream) {
        throw new Error("Impossible d'obtenir un flux microphone valide");
      }

      // Ensure all tracks are unmuted and enabled
      stream.getAudioTracks().forEach(track => {
        track.enabled = true;
      });

      this.realMicStream = stream;
      this.realMicDeviceId = inputDeviceId || 'default';

      // Create mic source and analyser in this.ctx
      this.realMicSourceNode = this.ctx.createMediaStreamSource(this.realMicStream);

      this.micAnalyser = this.ctx.createAnalyser();
      this.micAnalyser.fftSize = 128;
      this.micAnalyser.smoothingTimeConstant = 0.3;
      this.realMicSourceNode.connect(this.micAnalyser);

      // Connect to ctx.destination via near-silent gain node (0.00001 volume = -100 dBFS)
      // Non-zero gain is critical in Chromium: gain=0.0 causes Blink silence optimization to skip pulling upstream audio
      if (!this.micSilentPullGain) {
        this.micSilentPullGain = this.ctx.createGain();
        this.micSilentPullGain.gain.setValueAtTime(0.00001, this.ctx.currentTime);
        this.micSilentPullGain.connect(this.ctx.destination);
      }
      this.micAnalyser.connect(this.micSilentPullGain);

      // Connect Voice Changer Engine in this.ctx
      await voiceChangerEngine.init(this.ctx);
      voiceChangerEngine.connectMicSource(this.realMicSourceNode);

      // Connect local monitoring cleanly
      if (this.headphonesGain && voiceChangerEngine.monitoringGain) {
        try {
          voiceChangerEngine.monitoringGain.disconnect();
        } catch (e) {}
        voiceChangerEngine.monitoringGain.connect(this.headphonesGain);
      }

      // Forward morphed voice to broadcast bus (VB-Cable / Discord)
      this.ensureBroadcastBridge();
    } catch (err) {
      console.error("Failed to enable mic passthrough:", err);
      this.isMicPassthroughEnabled = false;
    }
  }

  stopRealMic() {
    if (this.realMicStream) {
      try { this.realMicStream.getTracks().forEach(t => t.stop()); } catch (e) {}
      this.realMicStream = null;
    }
    if (this.realMicSourceNode) {
      try { this.realMicSourceNode.disconnect(); } catch (e) {}
      this.realMicSourceNode = null;
    }
    if (this.micBroadcastBridgeStream) {
      try { this.micBroadcastBridgeStream.disconnect(); } catch (e) {}
      this.micBroadcastBridgeStream = null;
    }
    if (this.micBroadcastBridgeDest) {
      try { this.micBroadcastBridgeDest.disconnect(); } catch (e) {}
      this.micBroadcastBridgeDest = null;
    }
    this._lastMicLevel = 0;
    voiceChangerEngine.stopApoVoiceStream();
    voiceChangerEngine.cleanupCurrentGraph();
  }

  async playTestTone() {
    await this.init();
    if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume();
    if (this.broadcastCtx && this.broadcastCtx.state === 'suspended') await this.broadcastCtx.resume();

    const sr = 48000;
    const dur = 0.45;
    const frames = Math.floor(sr * dur);
    const floatArr = new Float32Array(frames);

    // Pleasant dual chime: 587 Hz (D5) -> 880 Hz (A5)
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      const freq = t < 0.22 ? 587.33 : 880.00;
      const env = Math.sin((i / frames) * Math.PI); // smooth bell envelope
      floatArr[i] = Math.sin(2 * Math.PI * freq * t) * 0.75 * env;
    }

    // 1. Play in user's headphones so they HEAR the test immediately
    if (this.ctx && this.headphonesGain) {
      try {
        const audioBuf = this.ctx.createBuffer(1, frames, sr);
        audioBuf.getChannelData(0).set(floatArr);
        const src = this.ctx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(this.headphonesGain);
        src.start(0);
      } catch (e) {
        console.warn("Test tone local error:", e);
      }
    }

    // 2. Play in broadcast channel (Discord / Vocal)
    if (this.isApoMode) {
      // Direct driver: send raw PCM Uint8Array directly to Windows APO driver (zero-copy IPC)
      if (window.electronAPI && typeof window.electronAPI.playApoPcm === 'function') {
        const bytes = new Uint8Array(floatArr.buffer, floatArr.byteOffset, floatArr.byteLength);
        window.electronAPI.playApoPcm({ pcmArray: bytes }).catch(() => {});
      }
    } else {
      // VB-Cable: send to broadcastCtx destination
      this.ensureBroadcastCtx();
      if (this.broadcastCtx && this.broadcastGain) {
        try {
          const bBuf = this.broadcastCtx.createBuffer(1, frames, sr);
          bBuf.getChannelData(0).set(floatArr);
          const bSrc = this.broadcastCtx.createBufferSource();
          bSrc.buffer = bBuf;
          bSrc.connect(this.broadcastGain);
          bSrc.start(0);
        } catch (e) {
          console.warn("Test tone broadcast error:", e);
        }
      }
    }
  }

  async recordVoiceEchoTest(durationSec = 3.0, onProgress = null) {
    await this.init();
    if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume();

    // Ensure mic is running
    if (!this.realMicStream || !this.realMicSourceNode) {
      await this.toggleMicPassthrough(true, this.realMicDeviceId || 'default', 'Microphone');
    }

    const sr = this.ctx.sampleRate || 48000;
    const totalSamples = Math.floor(sr * durationSec);
    const recordedBuffer = new Float32Array(totalSamples);
    let writeIdx = 0;

    const sourceToRecord = (voiceChangerEngine && voiceChangerEngine.outputNode) 
      ? voiceChangerEngine.outputNode 
      : this.realMicSourceNode;

    if (!sourceToRecord) return false;

    const recorderNode = this.ctx.createScriptProcessor(1024, 1, 1);
    recorderNode.onaudioprocess = (e) => {
      const inData = e.inputBuffer.getChannelData(0);
      for (let i = 0; i < inData.length && writeIdx < totalSamples; i++) {
        recordedBuffer[writeIdx++] = inData[i];
      }
      if (typeof onProgress === 'function') {
        onProgress(Math.min(1.0, writeIdx / totalSamples));
      }
    };

    sourceToRecord.connect(recorderNode);
    const nullGain = this.ctx.createGain();
    nullGain.gain.setValueAtTime(0, this.ctx.currentTime);
    recorderNode.connect(nullGain);
    nullGain.connect(this.ctx.destination);

    await new Promise((resolve) => setTimeout(resolve, durationSec * 1000 + 150));

    try {
      recorderNode.disconnect();
      nullGain.disconnect();
    } catch (e) {}

    // Immediate playback into user's headphones
    const validCount = Math.max(writeIdx, 1024);
    const audioBuf = this.ctx.createBuffer(1, validCount, sr);
    audioBuf.copyToChannel(recordedBuffer.subarray(0, validCount), 0);

    const playSource = this.ctx.createBufferSource();
    playSource.buffer = audioBuf;

    const playGain = this.ctx.createGain();
    playGain.gain.setValueAtTime(1.1, this.ctx.currentTime);

    playSource.connect(playGain);
    if (this.headphonesGain) {
      playGain.connect(this.headphonesGain);
    } else {
      playGain.connect(this.ctx.destination);
    }

    playSource.start(0);
    return true;
  }

  async loadAudioSingle(url) {
    if (!url || typeof url !== 'string') {
      throw new Error('URL audio manquante');
    }
    if (this.audioCache.has(url)) {
      const cached = this.audioCache.get(url);
      this.audioCache.delete(url);
      this.audioCache.set(url, cached);
      return cached;
    }

    await this.init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (this.broadcastCtx && this.broadcastCtx.state === 'suspended') await this.broadcastCtx.resume();

    let arrayBuffer = null;

    // 1. If running inside Electron, use Node-level fetch (reads local disk paths & bypasses CORS)
    if (window.electronAPI && typeof window.electronAPI.fetchAudio === 'function' && !url.startsWith('blob:')) {
      try {
        const res = await window.electronAPI.fetchAudio(url);
        if (res && res.success && res.data) {
          if (res.data instanceof ArrayBuffer) {
            arrayBuffer = res.data;
          } else if (ArrayBuffer.isView(res.data)) {
            arrayBuffer = res.data.buffer.slice(res.data.byteOffset, res.data.byteOffset + res.data.byteLength);
          } else if (Array.isArray(res.data)) {
            arrayBuffer = new Uint8Array(res.data).buffer;
          }
        }
      } catch (e) {
        console.warn("electronAPI.fetchAudio error, falling back to direct fetch:", e);
      }
    }

    // 2. Direct browser fetch (for blob:, data:, or browser-only mode)
    if (!arrayBuffer) {
      const isRawFsPath = /^[a-zA-Z]:[\\/]/.test(url) || url.startsWith('\\\\');
      if (isRawFsPath) {
        throw new Error(`Fichier local introuvable: ${url}`);
      }
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      arrayBuffer = await response.arrayBuffer();
    }

    const audioBuffer = await this.ctx.decodeAudioData(arrayBuffer);
    if (this.audioCache.size >= this.maxAudioCacheEntries) {
      const oldestKey = this.audioCache.keys().next().value;
      if (oldestKey !== undefined) this.audioCache.delete(oldestKey);
    }
    this.audioCache.set(url, audioBuffer);
    return audioBuffer;
  }

  async loadAudio(urlOrSound, fallbackUrl = null) {
    const candidates = [];
    if (urlOrSound && typeof urlOrSound === 'object') {
      if (urlOrSound.filePath) candidates.push(urlOrSound.filePath);
      if (urlOrSound.url) candidates.push(urlOrSound.url);
      if (urlOrSound.sourceUrl) candidates.push(urlOrSound.sourceUrl);
    } else {
      if (urlOrSound) candidates.push(urlOrSound);
      if (fallbackUrl) candidates.push(fallbackUrl);
    }

    const uniqueCandidates = Array.from(new Set(candidates.filter(Boolean)));
    if (uniqueCandidates.length === 0) {
      throw new Error('Aucune source audio disponible');
    }

    let lastErr = null;
    for (const candidate of uniqueCandidates) {
      try {
        return await this.loadAudioSingle(candidate);
      } catch (err) {
        lastErr = err;
        console.warn(`Audio load candidate failed (${candidate}):`, err?.message || err);
      }
    }
    throw lastErr || new Error('Impossible de charger le son');
  }

  duckMonitoringForSoundboard(duck) {
    if (voiceChangerEngine && voiceChangerEngine.monitoringGain && this.ctx) {
      const target = (duck || !voiceChangerEngine.isMonitoringEnabled) ? 0.0 : voiceChangerEngine.monitoringVolume;
      try {
        voiceChangerEngine.monitoringGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
      } catch (e) {}
    }
  }

  async playSound(sound, startOffset = 0) {
    return this.play(sound, startOffset);
  }

  async play(sound, startOffset = 0) {
    if (!sound) return false;
    const now = Date.now();
    if (this.lastPlayTime && (now - this.lastPlayTime < 100) && this.lastPlaySoundId === sound.id) {
      return false; // Debounce rapid multi-clicks
    }
    this.lastPlayTime = now;
    this.lastPlaySoundId = sound.id;

    const sessionId = ++this.playSessionId;
    await this.init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (this.broadcastCtx && this.broadcastCtx.state === 'suspended') await this.broadcastCtx.resume();

    // Stop local playback nodes and previous APO pipe
    this._clearAiSpeechCallback(true);
    this.currentSources.forEach(s => {
      try { s.stop(); } catch (e) {}
    });
    this.currentSources = [];
    cancelAnimationFrame(this.rafId);
    if (window.electronAPI && typeof window.electronAPI.stopApoPcm === 'function') {
      window.electronAPI.stopApoPcm().catch(() => {});
    }

    try {
      const buffer = await this.loadAudio(sound);
      if (sessionId !== this.playSessionId) {
        return false;
      }
      this.duration = buffer.duration;
      this.currentSoundId = sound.id;
      this.currentSources = [];

      const offset = Math.max(0, Math.min(startOffset, buffer.duration));
      const vol = sound.volumeMultiplier !== undefined ? sound.volumeMultiplier : 1.0;

      // Duck mic monitoring temporarily if APO injection is used to prevent acoustic double echo in headphones
      if (this.isApoMode) {
        this.duckMonitoringForSoundboard(true);
      }

      // 1. Play into Local Headphones
      const localSource = this.ctx.createBufferSource();
      localSource.buffer = buffer;
      localSource.loop = this.isLooping;

      const localGain = this.ctx.createGain();
      localGain.gain.setValueAtTime(vol, this.ctx.currentTime);
      localSource.connect(localGain);
      localGain.connect(this.headphonesGain);

      localSource.onended = () => {
        if (sessionId === this.playSessionId && this.currentSources.includes(localSource)) {
          this.isPlaying = false;
          this.isPaused = false;
          this.currentSoundId = null;
          this.duckMonitoringForSoundboard(false);
          cancelAnimationFrame(this.rafId);
          if (this.onEnded) this.onEnded(sound.id);
          if (this.onStateChange) this.onStateChange();
        }
      };

      localSource.start(0, offset);
      this.currentSources.push(localSource);

      // 2. Route according to injection mode (Strictly mutually exclusive - zero duplicate playback)
      if (this.isApoMode) {
        // Direct Hardware APO Injection: injects raw PCM Uint8Array directly into physical mic driver
        if (window.electronAPI && typeof window.electronAPI.playApoPcm === 'function') {
          this.get48kMonoPcm(buffer, vol, this.loudnessBoost, offset, sound.id || sound.filePath || sound.url).then((pcmArray) => {
            if (sessionId === this.playSessionId && pcmArray && this.isPlaying && this.currentSoundId === sound.id) {
              window.electronAPI.playApoPcm({ pcmArray });
            }
          }).catch((err) => {
            console.warn("Direct APO injection error:", err);
          });
        }
      } else {
        // Virtual Cable Mode: injects strictly into broadcastCtx (VB-Cable Input)
        this.ensureBroadcastCtx();
        if (this.broadcastCtx && this.broadcastGain) {
          const broadcastSource = this.broadcastCtx.createBufferSource();
          broadcastSource.buffer = buffer;
          broadcastSource.loop = this.isLooping;

          const bGain = this.broadcastCtx.createGain();
          bGain.gain.setValueAtTime(vol, this.broadcastCtx.currentTime);
          broadcastSource.connect(bGain);
          bGain.connect(this.broadcastGain);

          broadcastSource.start(0, offset);
          this.currentSources.push(broadcastSource);
        }
      }

      this.startTime = this.ctx.currentTime - offset;
      this.pauseOffset = 0;
      this.isPlaying = true;
      this.isPaused = false;

      this.startProgressTracker();
      if (this.onStateChange) this.onStateChange();
      return true;
    } catch (err) {
      console.error("Playback error:", err);
      return false;
    }
  }

  async playAudioBuffer(buffer, id = 'instant-remix', volumeMultiplier = 1.0, isLooping = false) {
    const sessionId = ++this.playSessionId;
    await this.init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (this.broadcastCtx && this.broadcastCtx.state === 'suspended') await this.broadcastCtx.resume();

    this._clearAiSpeechCallback(true);
    this.currentSources.forEach(s => {
      try { s.stop(); } catch (e) {}
    });
    this.currentSources = [];
    cancelAnimationFrame(this.rafId);
    if (window.electronAPI && typeof window.electronAPI.stopApoPcm === 'function') {
      window.electronAPI.stopApoPcm().catch(() => {});
    }

    try {
      if (sessionId !== this.playSessionId) return false;
      this.duration = buffer.duration;
      this.currentSoundId = id;
      this.currentSources = [];

      const vol = volumeMultiplier !== undefined ? volumeMultiplier : 1.0;

      // 1. Play into Local Headphones
      const localSource = this.ctx.createBufferSource();
      localSource.buffer = buffer;
      localSource.loop = isLooping;

      const localGain = this.ctx.createGain();
      localGain.gain.setValueAtTime(vol, this.ctx.currentTime);
      localSource.connect(localGain);
      localGain.connect(this.headphonesGain);

      localSource.onended = () => {
        if (sessionId === this.playSessionId && this.currentSources.includes(localSource)) {
          this.isPlaying = false;
          this.isPaused = false;
          this.currentSoundId = null;
          cancelAnimationFrame(this.rafId);
          if (this.onEnded) this.onEnded(id);
          if (this.onStateChange) this.onStateChange();
        }
      };

      localSource.start(0);
      this.currentSources.push(localSource);

      // 2. Play into Micro APO or Virtual Broadcast
      if (this.isApoMode) {
        if (window.electronAPI && typeof window.electronAPI.playApoPcm === 'function') {
          this.get48kMonoPcm(buffer, vol, this.loudnessBoost, 0).then((pcmArray) => {
            if (sessionId === this.playSessionId && pcmArray && this.isPlaying && this.currentSoundId === id) {
              window.electronAPI.playApoPcm({ pcmArray });
            }
          }).catch((err) => {
            console.warn("Direct APO remix injection error:", err);
          });
        }
      } else {
        this.ensureBroadcastCtx();
        if (this.broadcastCtx && this.broadcastGain) {
          const broadcastSource = this.broadcastCtx.createBufferSource();
          broadcastSource.buffer = buffer;
          broadcastSource.loop = isLooping;

          const bGain = this.broadcastCtx.createGain();
          bGain.gain.setValueAtTime(vol, this.broadcastCtx.currentTime);
          broadcastSource.connect(bGain);
          bGain.connect(this.broadcastGain);

          broadcastSource.start(0);
          this.currentSources.push(broadcastSource);
        }
      }

      this.startTime = this.ctx.currentTime;
      this.pauseOffset = 0;
      this.isPlaying = true;
      this.isPaused = false;

      this.startProgressTracker();
      if (this.onStateChange) this.onStateChange();
      return true;
    } catch (err) {
      console.error("playAudioBuffer error:", err);
      return false;
    }
  }

  async playAiSpeech(audioBytes, { volume = 1.0, monitorLocal = true, onFinish } = {}) {
    const sessionId = ++this.playSessionId;
    this._clearAiSpeechCallback(true);
    let finished = false;
    const finishOnce = () => {
      if (finished) return;
      finished = true;
      if (this._aiSpeechCancelCb === finishOnce) {
        this._aiSpeechCancelCb = null;
      }
      if (typeof onFinish === 'function') {
        try { onFinish(); } catch {}
      }
    };
    this._aiSpeechCancelCb = finishOnce;

    try {
      await this.init();
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      if (this.broadcastCtx && this.broadcastCtx.state === 'suspended') await this.broadcastCtx.resume();

      this.currentSources.forEach(s => {
        try { s.stop(); } catch (e) {}
      });
      this.currentSources = [];
      cancelAnimationFrame(this.rafId);
      if (window.electronAPI && typeof window.electronAPI.stopApoPcm === 'function') {
        window.electronAPI.stopApoPcm().catch(() => {});
      }

      if (sessionId !== this.playSessionId) {
        finishOnce();
        return false;
      }

      let rawBuf;
      if (audioBytes instanceof ArrayBuffer) {
        rawBuf = audioBytes.slice(0);
      } else if (ArrayBuffer.isView(audioBytes)) {
        rawBuf = audioBytes.buffer.slice(audioBytes.byteOffset, audioBytes.byteOffset + audioBytes.byteLength);
      } else {
        throw new Error('Format audio IA invalide');
      }

      const buffer = await this.ctx.decodeAudioData(rawBuf);
      if (sessionId !== this.playSessionId) {
        finishOnce();
        return false;
      }

      const aiId = `ai-speech-${Date.now()}`;
      this.duration = buffer.duration;
      this.currentSoundId = aiId;
      this.currentSources = [];
      const vol = Math.max(0, Math.min(2.0, Number(volume) || 1.0));

      if (this.isApoMode) {
        this.duckMonitoringForSoundboard(true);
      }

      const localSource = this.ctx.createBufferSource();
      localSource.buffer = buffer;
      localSource.loop = false;

      const localGain = this.ctx.createGain();
      localGain.gain.setValueAtTime(monitorLocal ? vol : 0, this.ctx.currentTime);
      localSource.connect(localGain);
      localGain.connect(this.headphonesGain);

      localSource.onended = () => {
        if (sessionId === this.playSessionId && this.currentSources.includes(localSource)) {
          this.isPlaying = false;
          this.isPaused = false;
          this.currentSoundId = null;
          this.currentSources = [];
          this.duckMonitoringForSoundboard(false);
          cancelAnimationFrame(this.rafId);
          if (this.onStateChange) this.onStateChange();
          this._emitTimeUpdate(0, 0);
        }
        finishOnce();
      };

      localSource.start(0);
      this.currentSources.push(localSource);

      if (this.isApoMode) {
        if (window.electronAPI && typeof window.electronAPI.playApoPcm === 'function') {
          this.get48kMonoPcm(buffer, vol, this.loudnessBoost, 0, null).then((pcmArray) => {
            if (sessionId === this.playSessionId && pcmArray && this.isPlaying && this.currentSoundId === aiId) {
              window.electronAPI.playApoPcm({ pcmArray });
            }
          }).catch((err) => {
            console.warn('Direct APO AI speech injection error:', err);
          });
        }
      } else {
        this.ensureBroadcastCtx();
        if (this.broadcastCtx && this.broadcastGain) {
          const broadcastSource = this.broadcastCtx.createBufferSource();
          broadcastSource.buffer = buffer;
          broadcastSource.loop = false;
          const bGain = this.broadcastCtx.createGain();
          bGain.gain.setValueAtTime(vol, this.broadcastCtx.currentTime);
          broadcastSource.connect(bGain);
          bGain.connect(this.broadcastGain);
          broadcastSource.start(0);
          this.currentSources.push(broadcastSource);
        }
      }

      this.startTime = this.ctx.currentTime;
      this.pauseOffset = 0;
      this.isPlaying = true;
      this.isPaused = false;
      this.startProgressTracker();
      if (this.onStateChange) this.onStateChange();
      return true;
    } catch (err) {
      console.error('playAiSpeech error:', err);
      this.duckMonitoringForSoundboard(false);
      finishOnce();
      return false;
    }
  }

  pause() {
    this.playSessionId++;
    this._clearAiSpeechCallback(true);
    if (!this.isPlaying || this.isPaused) return;

    this.pauseOffset = this.ctx.currentTime - this.startTime;
    this.currentSources.forEach(s => {
      try { s.stop(); } catch (e) {}
    });
    this.currentSources = [];

    // Stop APO hardware stream
    if (window.electronAPI && typeof window.electronAPI.stopApoPcm === 'function') {
      window.electronAPI.stopApoPcm().catch(() => {});
    }

    this.duckMonitoringForSoundboard(false);
    this.isPlaying = false;
    this.isPaused = true;
    cancelAnimationFrame(this.rafId);
    if (this.onStateChange) this.onStateChange();
  }

  resume(sound) {
    if (!this.isPaused) return;
    this.play(sound, this.pauseOffset);
  }

  stop(notify = true) {
    this.playSessionId++;
    this._clearAiSpeechCallback(true);
    this.currentSources.forEach(s => {
      try { s.stop(); } catch (e) {}
    });
    this.currentSources = [];

    // Stop APO hardware stream
    if (window.electronAPI && typeof window.electronAPI.stopApoPcm === 'function') {
      window.electronAPI.stopApoPcm().catch(() => {});
    }

    this.duckMonitoringForSoundboard(false);
    this.isPlaying = false;
    this.isPaused = false;
    const oldId = this.currentSoundId;
    this.currentSoundId = null;
    this.pauseOffset = 0;
    cancelAnimationFrame(this.rafId);

    if (notify && this.onEnded && oldId) this.onEnded(oldId);
    if (notify && this.onStateChange) this.onStateChange();
    this._emitTimeUpdate(0, 0);
  }

  seek(timePercent, sound) {
    if (!this.duration) return;
    const targetTime = timePercent * this.duration;
    if (this.isPlaying) {
      this.play(sound, targetTime);
    } else {
      this.pauseOffset = targetTime;
      this._emitTimeUpdate(targetTime, this.duration);
    }
  }

  startProgressTracker() {
    cancelAnimationFrame(this.rafId);
    const update = () => {
      if (this.isPlaying && this.ctx) {
        const current = (this.ctx.currentTime - this.startTime) % this.duration;
        this._emitTimeUpdate(current, this.duration);
        this.rafId = requestAnimationFrame(update);
      }
    };
    this.rafId = requestAnimationFrame(update);
  }

  setHeadphonesVolume(val) {
    this.headphonesVolume = Math.max(0, Math.min(1, val));
    if (this.headphonesGain && this.ctx) {
      this.headphonesGain.gain.setValueAtTime(this.headphonesVolume, this.ctx.currentTime);
    }
  }

  setMicVolume(val) {
    this.micVolume = Math.max(0, Math.min(2.0, val));
    if (this.broadcastGain && this.broadcastCtx) {
      // Scaled with boost factor so sounds punch through loud & clean in Discord
      const factor = 0.50 * this.loudnessBoost;
      this.broadcastGain.gain.setValueAtTime(this.micVolume * factor, this.broadcastCtx.currentTime);
    }
  }

  setLoudnessBoost(boost) {
    this.loudnessBoost = boost; // 1.0, 1.3, 1.7
    this.setMicVolume(this.micVolume);
  }

  setSoundpadMode(enabled) {
    this.isSoundpadMode = enabled;
    this.isApoMode = enabled;
  }

  setRealMicVolume(val) {
    this.realMicVolume = Math.max(0, Math.min(2.0, val));
    if (this.micPassthroughGain && this.broadcastCtx) {
      this.micPassthroughGain.gain.setValueAtTime(this.realMicVolume * 0.75, this.broadcastCtx.currentTime);
    }
  }

  getMicLevel() {
    // Ensure AudioContext is running if suspended
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }

    if (!this.micAnalyser) return 0;

    let peak = 0;
    let sumSquares = 0;
    let count = 0;

    if (typeof this.micAnalyser.getFloatTimeDomainData === 'function') {
      if (!this._micFloatData || this._micFloatData.length !== this.micAnalyser.fftSize) {
        this._micFloatData = new Float32Array(this.micAnalyser.fftSize);
      }
      const timeData = this._micFloatData;
      this.micAnalyser.getFloatTimeDomainData(timeData);
      count = timeData.length;
      for (let i = 0; i < count; i++) {
        const val = timeData[i];
        const abs = Math.abs(val);
        if (abs > peak) peak = abs;
        sumSquares += val * val;
      }
    } else {
      if (!this._micByteData || this._micByteData.length !== this.micAnalyser.fftSize) {
        this._micByteData = new Uint8Array(this.micAnalyser.fftSize);
      }
      const byteData = this._micByteData;
      this.micAnalyser.getByteTimeDomainData(byteData);
      count = byteData.length;
      for (let i = 0; i < count; i++) {
        const centered = (byteData[i] - 128) / 128.0;
        const abs = Math.abs(centered);
        if (abs > peak) peak = abs;
        sumSquares += centered * centered;
      }
    }

    const rms = count > 0 ? Math.sqrt(sumSquares / count) : 0;
    return this._calcAcousticLevel(peak, rms);
  }

  setNormalization(enabled) {
    this.isNormalized = enabled;
    this.updateGraphRouting();
  }

  setLoop(enabled) {
    this.isLooping = enabled;
    this.currentSources.forEach(s => { s.loop = enabled; });
  }

  getVisualizerData() {
    if (!this.analyser) return new Uint8Array(0);
    if (!this._vizData || this._vizData.length !== this.analyser.frequencyBinCount) {
      this._vizData = new Uint8Array(this.analyser.frequencyBinCount);
    }
    this.analyser.getByteFrequencyData(this._vizData);
    return this._vizData;
  }
}

export const soundEngine = new SoundEngine();
export default soundEngine;
