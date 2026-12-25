/**
 * FreePad IA en Appel — Catalogue des fournisseurs IA, STT, TTS & utilitaires audio
 * Fait par zioti
 */

export const LLM_PROVIDERS = [
  {
    id: 'gemini',
    name: 'Google Gemini',
    shortName: 'Gemini',
    badge: 'Gratuit dispo • Audio direct',
    defaultModel: 'gemini-2.5-flash',
    models: [
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (Ultra-rapide)' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Recommandé)' },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' }
    ],
    supportsDirectAudio: true,
    needsApiKey: true,
    keyPlaceholder: 'AIza...',
    keyUrl: 'https://aistudio.google.com/apikey',
    priceIn: 0.30,
    priceOut: 2.50,
    color: 'cyan'
  },
  {
    id: 'openai',
    name: 'OpenAI (GPT)',
    shortName: 'GPT',
    badge: 'Très éco & fiable',
    defaultModel: 'gpt-4o-mini',
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o Mini (Recommandé)' },
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini' },
      { id: 'gpt-4.1-nano', label: 'GPT-4.1 Nano (Ultra-éco)' }
    ],
    supportsDirectAudio: false,
    needsApiKey: true,
    keyPlaceholder: 'sk-...',
    keyUrl: 'https://platform.openai.com/api-keys',
    priceIn: 0.15,
    priceOut: 0.60,
    color: 'emerald'
  },
  {
    id: 'claude',
    name: 'Anthropic Claude',
    shortName: 'Claude',
    badge: 'Très naturel',
    defaultModel: 'claude-haiku-4-5',
    models: [
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 (Rapide & éco)' },
      { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku' }
    ],
    supportsDirectAudio: false,
    needsApiKey: true,
    keyPlaceholder: 'sk-ant-...',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    priceIn: 0.80,
    priceOut: 4.00,
    color: 'amber'
  },
  {
    id: 'grok',
    name: 'xAI Grok',
    shortName: 'Grok',
    badge: 'Direct & drôle',
    defaultModel: 'grok-4.6',
    models: [
      { id: 'grok-4.6', label: 'Grok 4.6' },
      { id: 'grok-4.7', label: 'Grok 4.7' }
    ],
    supportsDirectAudio: false,
    needsApiKey: true,
    keyPlaceholder: 'xai-...',
    keyUrl: 'https://console.x.ai/',
    priceIn: 2.00,
    priceOut: 6.00,
    color: 'slate'
  },
  {
    id: 'groq',
    name: 'Groq (Ultra-rapide)',
    shortName: 'Groq',
    badge: 'Latence ~200ms',
    defaultModel: 'openai/gpt-oss-20b',
    models: [
      { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B (Gratuit & ultra-rapide)' },
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B (Gratuit & malin)' },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant' },
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile' }
    ],
    supportsDirectAudio: false,
    needsApiKey: true,
    keyPlaceholder: 'gsk_...',
    keyUrl: 'https://console.groq.com/keys',
    priceIn: 0.08,
    priceOut: 0.30,
    color: 'orange'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    shortName: 'OpenRouter',
    badge: 'Tous les modèles',
    defaultModel: 'google/gemini-2.5-flash',
    models: [
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      { id: 'openai/gpt-4o-mini', label: 'GPT-4o Mini' },
      { id: 'anthropic/claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B' }
    ],
    supportsDirectAudio: false,
    needsApiKey: true,
    keyPlaceholder: 'sk-or-...',
    keyUrl: 'https://openrouter.ai/keys',
    priceIn: 0.25,
    priceOut: 1.00,
    color: 'indigo'
  },
  {
    id: 'custom',
    name: 'Perso / Ollama (Local)',
    shortName: 'Perso',
    badge: 'Compatible OpenAI',
    defaultModel: 'llama3.2',
    models: [
      { id: 'llama3.2', label: 'llama3.2 (Ollama)' },
      { id: 'qwen2.5:7b', label: 'qwen2.5:7b (Ollama)' },
      { id: 'mistral', label: 'mistral (Ollama)' }
    ],
    supportsDirectAudio: false,
    needsApiKey: false,
    keyPlaceholder: 'Optionnel pour Ollama local',
    keyUrl: '',
    priceIn: 0,
    priceOut: 0,
    color: 'purple'
  }
];

export const STT_PROVIDERS = [
  {
    id: 'gemini_direct',
    name: 'Gemini Audio Direct',
    badge: '0 clé en plus',
    description: 'Envoie l\'audio directement à Gemini (1 seul appel API, ultra-rapide).',
    needsOwnKey: false,
    pricePerHourAudio: 0,
    defaultModel: ''
  },
  {
    id: 'groq',
    name: 'Groq Whisper Turbo',
    badge: 'Recommandé (~0,04$/h)',
    description: 'Transcription quasi instantanée et ultra-économique.',
    needsOwnKey: true,
    keyPlaceholder: 'gsk_...',
    keyUrl: 'https://console.groq.com/keys',
    pricePerHourAudio: 0.04,
    defaultModel: 'whisper-large-v3-turbo'
  },
  {
    id: 'openai',
    name: 'OpenAI Whisper',
    badge: 'Réutilise clé GPT',
    description: 'Fiable en français (~0,36$/h d\'audio). Réutilise ta clé OpenAI si vide.',
    needsOwnKey: true,
    keyPlaceholder: 'sk-... (optionnel si OpenAI choisi)',
    keyUrl: 'https://platform.openai.com/api-keys',
    pricePerHourAudio: 0.36,
    defaultModel: 'whisper-1'
  },
  {
    id: 'deepgram',
    name: 'Deepgram Nova-3',
    badge: 'Ultra-précis',
    description: 'Excellente compréhension des appels rapides (~0,26$/h d\'audio).',
    needsOwnKey: true,
    keyPlaceholder: 'Clé API Deepgram',
    keyUrl: 'https://console.deepgram.com/',
    pricePerHourAudio: 0.26,
    defaultModel: 'nova-3'
  },
  {
    id: 'custom',
    name: 'Endpoint STT Perso',
    badge: 'Local / Self-host',
    description: 'Serveur compatible OpenAI /audio/transcriptions (Faster-Whisper, etc.).',
    needsOwnKey: false,
    keyPlaceholder: 'Clé optionnelle',
    keyUrl: '',
    pricePerHourAudio: 0,
    defaultModel: 'whisper-1'
  }
];

export const ELEVENLABS_MODELS = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5 — Ultra-rapide (-50% coût)', pricePer1kChars: 0.04 },
  { id: 'eleven_turbo_v2_5', label: 'Turbo v2.5 — Rapide & expressif', pricePer1kChars: 0.04 },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2 — Qualité studio max', pricePer1kChars: 0.08 }
];

export const DEFAULT_PERSONA_PRESETS = [
  { id: 'gamer', label: 'Pote gamer', text: 'pote gamer détendu, un peu drôle, tutoiement naturel' },
  { id: 'chill', label: 'Chill / naturel', text: 'ami calme, sympa et spontané, tutoiement' },
  { id: 'sarcastique', label: 'Taquin', text: 'pote un peu taquin mais sympa, réparties rapides' },
  { id: 'assistant', label: 'Assistant rapide', text: 'assistant concis, utile et naturel à l\'oral' }
];

export const DEFAULT_AI_CALL_CONFIG = {
  configVersion: 3,
  provider: 'gemini',
  apiKeys: {
    gemini: '',
    openai: '',
    claude: '',
    grok: '',
    groq: '',
    openrouter: '',
    custom: ''
  },
  models: {
    gemini: 'gemini-2.5-flash-lite',
    openai: 'gpt-4o-mini',
    claude: 'claude-haiku-4-5',
    grok: 'grok-4.6',
    groq: 'openai/gpt-oss-20b',
    openrouter: 'google/gemini-2.5-flash',
    custom: 'llama3.2'
  },
  customBaseUrl: 'http://localhost:11434/v1',

  // STT
  sttProvider: 'gemini_direct',
  sttApiKeys: {
    groq: '',
    openai: '',
    deepgram: '',
    custom: ''
  },
  sttCustomBaseUrl: 'http://localhost:8000/v1',
  sttModel: '',
  sttLanguage: 'fr',

  // Behavior & Token Saving (ultra-snappy defaults)
  aiName: 'Alex',
  persona: 'pote gamer détendu, un peu drôle, tutoiement naturel',
  maxTokens: 45,
  temperature: 0.7,
  historyLimit: 4,
  triggerMode: 'continuous', // 'continuous' | 'wakeword'
  wakeWords: 'ia, alex, hey alex',
  cooldownSeconds: 0,

  // Voice / TTS
  ttsEngine: 'neural', // 'neural' | 'elevenlabs'
  neuralVoiceId: 'fr-remy',
  elevenLabsVoiceId: '',
  elevenLabsModel: 'eleven_flash_v2_5',
  elevenStability: 0.5,
  elevenSimilarity: 0.75,
  aiVolume: 1.0,
  monitorLocal: true,

  // Audio Capture & VAD (sensitive for Discord + instant turnaround)
  listenOthers: true,
  listenMic: true,
  micDeviceId: '',
  vadThreshold: 0.010,
  silenceDurationMs: 480,
  minSpeechMs: 320,
  maxSpeechMs: 10000,
  echoCooldownMs: 500,

  // Hotkey
  hotkey: 'F9'
};

export function getProviderMeta(providerId) {
  return LLM_PROVIDERS.find((p) => p.id === providerId) || LLM_PROVIDERS[0];
}

export function getSttMeta(sttId) {
  return STT_PROVIDERS.find((p) => p.id === sttId) || STT_PROVIDERS[0];
}

export function buildCompactSystemPrompt({ aiName, persona, listenMic, listenOthers }) {
  const name = (aiName || 'Alex').trim();
  const style = (persona || 'pote détendu et naturel').trim();
  const who = listenMic && listenOthers
    ? 'tout le monde dans l\'appel'
    : listenMic
      ? 'ton interlocuteur'
      : 'les gens de l\'appel';
  return `Tu es ${name}, en appel vocal avec ${who}. Style: ${style}. ` +
    `Règles strictes: UNE SEULE phrase très courte (max 10 mots), jamais de répétition, oral français naturel, zéro markdown, zéro emoji. Réponds du tac au tac.`;
}

export function cleanTextForSpeech(text) {
  if (!text) return '';
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*[^*\n]{1,40}\*/g, ' ')
    .replace(/[_~`#>*]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    .replace(/([.!?…])([A-ZÀ-ÖØ-Þ])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function estimateCostUsd(stats, config) {
  if (!stats) return 0;
  const prov = getProviderMeta(config?.provider);
  const llmCost =
    ((stats.inputTokens || 0) / 1_000_000) * (prov.priceIn || 0) +
    ((stats.outputTokens || 0) / 1_000_000) * (prov.priceOut || 0);

  const sttMeta = getSttMeta(config?.sttProvider);
  const sttCost = ((stats.sttSeconds || 0) / 3600) * (sttMeta.pricePerHourAudio || 0);

  let ttsCost = 0;
  if (config?.ttsEngine === 'elevenlabs') {
    const elModel = ELEVENLABS_MODELS.find((m) => m.id === config?.elevenLabsModel) || ELEVENLABS_MODELS[0];
    ttsCost = ((stats.ttsChars || 0) / 1000) * elModel.pricePer1kChars;
  }

  return llmCost + sttCost + ttsCost;
}

/**
 * Downsample Float32 PCM to 16kHz mono Int16 RIFF/WAVE Uint8Array (fast, 6x smaller than 48kHz stereo).
 * Applies gentle auto-gain when signal is quiet (typical for Discord voices) so STT stays crystal clear.
 */
export function encodeWav16kMono(floatSamples, inputSampleRate = 16000) {
  const targetRate = 16000;
  let mono = floatSamples;
  if (inputSampleRate > targetRate) {
    const ratio = inputSampleRate / targetRate;
    const outLength = Math.max(1, Math.floor(floatSamples.length / ratio));
    const down = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(floatSamples.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += floatSamples[j];
        count++;
      }
      down[i] = count > 0 ? sum / count : floatSamples[start] || 0;
    }
    mono = down;
  }

  // Gentle auto-gain for quiet Discord speech (cap at 6x boost to avoid amplifying noise floor)
  let peak = 0;
  for (let i = 0; i < mono.length; i++) {
    const a = Math.abs(mono[i]);
    if (a > peak) peak = a;
  }
  const gain = peak > 0.008 && peak < 0.45 ? Math.min(6.0, 0.85 / peak) : 1.0;

  const dataByteLength = mono.length * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < mono.length; i++) {
    let s = mono[i] * gain;
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}
