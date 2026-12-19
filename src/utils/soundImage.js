export function toLocalFileUrl(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^(https?:|data:|blob:|file:)/i.test(trimmed)) return trimmed;

  // Convert Windows absolute paths (e.g. C:\Users\...) to properly encoded file:/// URLs
  const normalized = trimmed.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = normalized
      .slice(2)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}${rest}`;
  }
  return trimmed;
}

export function getSoundImageCandidates(sound) {
  if (!sound || typeof sound !== 'object') return [];
  const raw = [sound.imagePath, sound.image, sound.imageSourceUrl];
  const seen = new Set();
  const candidates = [];

  for (const item of raw) {
    const url = toLocalFileUrl(item);
    if (url && !seen.has(url)) {
      seen.add(url);
      candidates.push(url);
    }
  }
  return candidates;
}

export function hasSoundImage(sound) {
  return getSoundImageCandidates(sound).length > 0;
}

export function isVoicemodSound(sound) {
  if (!sound || typeof sound !== 'object') return false;
  if (typeof sound.id === 'string' && sound.id.startsWith('voicemod-')) return true;
  if (typeof sound.category === 'string' && sound.category.toLowerCase() === 'voicemod') return true;
  if (typeof sound.sourceUrl === 'string' && sound.sourceUrl.includes('voicemod.net')) return true;
  if (sound.voicemodId) return true;
  return false;
}
