export const INITIAL_SOUNDS = [
  {
    id: 'sample-1',
    title: 'Ba Dum Tss',
    url: 'https://cdn.freesound.org/previews/171/171104_2394245-lq.mp3',
    duration: '0:03',
    hotkey: 'Num 1',
    category: 'Humour',
    addedOn: '2026-10-18',
    volumeMultiplier: 1.0,
  },
  {
    id: 'sample-2',
    title: 'Airhorn MLG',
    url: 'https://cdn.freesound.org/previews/274/274183_4939433-lq.mp3',
    duration: '0:02',
    hotkey: 'Num 2',
    category: 'Mèmes',
    addedOn: '2026-10-18',
    volumeMultiplier: 1.0,
  },
  {
    id: 'sample-3',
    title: 'Dramatic Cue',
    url: 'https://cdn.freesound.org/previews/320/320181_5260872-lq.mp3',
    duration: '0:04',
    hotkey: 'Num 3',
    category: 'Effets',
    addedOn: '2026-10-18',
    volumeMultiplier: 1.0,
  },
  {
    id: 'sample-4',
    title: 'Bruh Meme Sound',
    url: 'https://www.myinstants.com/media/sounds/movie_1.mp3',
    duration: '0:02',
    hotkey: 'Num 4',
    category: 'Mèmes',
    addedOn: '2026-10-18',
    volumeMultiplier: 1.0,
  }
];

export const DEFAULT_CATEGORIES = [
  'Tous les sons',
  'Humour',
  'Mèmes',
  'Effets',
  'Jeux',
  'Anime',
  'Mes sons',
];

export const PROFILE_ICONS = [
  '🎛️', '🎮', '😂', '🔥', '🎙️', '🎵',
  '⚡', '💀', '👑', '🎬', '🚀', '🔊'
];

export const PROFILE_COLORS = {
  indigo: {
    label: 'Indigo',
    dot: 'bg-indigo-400',
    active: 'bg-indigo-600/25 border-indigo-400/70 text-white shadow-sm shadow-indigo-500/20',
    badge: 'bg-indigo-500/20 text-indigo-300',
    ring: 'ring-indigo-400 border-indigo-400 bg-indigo-500/20',
    swatch: 'bg-indigo-500',
  },
  cyan: {
    label: 'Cyan',
    dot: 'bg-cyan-400',
    active: 'bg-cyan-600/25 border-cyan-400/70 text-white shadow-sm shadow-cyan-500/20',
    badge: 'bg-cyan-500/20 text-cyan-300',
    ring: 'ring-cyan-400 border-cyan-400 bg-cyan-500/20',
    swatch: 'bg-cyan-500',
  },
  emerald: {
    label: 'Émeraude',
    dot: 'bg-emerald-400',
    active: 'bg-emerald-600/25 border-emerald-400/70 text-white shadow-sm shadow-emerald-500/20',
    badge: 'bg-emerald-500/20 text-emerald-300',
    ring: 'ring-emerald-400 border-emerald-400 bg-emerald-500/20',
    swatch: 'bg-emerald-500',
  },
  rose: {
    label: 'Rose',
    dot: 'bg-rose-400',
    active: 'bg-rose-600/25 border-rose-400/70 text-white shadow-sm shadow-rose-500/20',
    badge: 'bg-rose-500/20 text-rose-300',
    ring: 'ring-rose-400 border-rose-400 bg-rose-500/20',
    swatch: 'bg-rose-500',
  },
  amber: {
    label: 'Ambre',
    dot: 'bg-amber-400',
    active: 'bg-amber-600/25 border-amber-400/70 text-white shadow-sm shadow-amber-500/20',
    badge: 'bg-amber-500/20 text-amber-300',
    ring: 'ring-amber-400 border-amber-400 bg-amber-500/20',
    swatch: 'bg-amber-500',
  },
  violet: {
    label: 'Violet',
    dot: 'bg-violet-400',
    active: 'bg-violet-600/25 border-violet-400/70 text-white shadow-sm shadow-violet-500/20',
    badge: 'bg-violet-500/20 text-violet-300',
    ring: 'ring-violet-400 border-violet-400 bg-violet-500/20',
    swatch: 'bg-violet-500',
  },
};

export function normalizeCategories(cats) {
  const list = Array.isArray(cats) ? cats.filter(Boolean) : [];
  const unique = Array.from(new Set(['Tous les sons', ...list]));
  return unique;
}

export function loadInitialProfiles() {
  try {
    const savedProfiles = localStorage.getItem('freepad_profiles');
    if (savedProfiles) {
      const parsed = JSON.parse(savedProfiles);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((p, idx) => ({
          id: p.id || `profile-${idx + 1}`,
          name: p.name || `Page ${idx + 1}`,
          icon: p.icon || '🎛️',
          color: PROFILE_COLORS[p.color] ? p.color : 'indigo',
          hotkey: p.hotkey || '',
          sounds: Array.isArray(p.sounds) ? p.sounds : [],
          categories: normalizeCategories(p.categories || DEFAULT_CATEGORIES),
        }));
      }
    }
  } catch (e) {
    console.warn('Failed to parse freepad_profiles:', e);
  }

  // Migrate legacy single-board localStorage data
  let legacySounds = INITIAL_SOUNDS;
  let legacyCategories = DEFAULT_CATEGORIES;
  try {
    const savedSounds = localStorage.getItem('freepad_sounds');
    if (savedSounds) {
      const parsed = JSON.parse(savedSounds);
      if (Array.isArray(parsed)) legacySounds = parsed;
    }
  } catch { /* ignore */ }
  try {
    const savedCats = localStorage.getItem('freepad_categories');
    if (savedCats) {
      const parsed = JSON.parse(savedCats);
      if (Array.isArray(parsed) && parsed.length > 0) legacyCategories = parsed;
    }
  } catch { /* ignore */ }

  return [
    {
      id: 'profile-default',
      name: 'Principal',
      icon: '🎛️',
      color: 'indigo',
      hotkey: '',
      sounds: legacySounds,
      categories: normalizeCategories(legacyCategories),
    },
  ];
}

export function loadInitialActiveProfileId(profiles) {
  const savedId = localStorage.getItem('freepad_active_profile_id');
  if (savedId && profiles.some((p) => p.id === savedId)) {
    return savedId;
  }
  return profiles[0]?.id || 'profile-default';
}

/**
 * Reorder an item by ID relative to a target ID.
 * Works accurately even when the list is displayed through a filter.
 */
export function moveItemById(list, draggedId, targetId, position = 'before', getId = (x) => x.id) {
  if (!draggedId || !targetId || draggedId === targetId) return list;
  const fromIndex = list.findIndex((item) => getId(item) === draggedId);
  if (fromIndex === -1) return list;

  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);

  const targetIndex = next.findIndex((item) => getId(item) === targetId);
  if (targetIndex === -1) return list;

  const insertIndex = position === 'after' ? targetIndex + 1 : targetIndex;
  next.splice(insertIndex, 0, moved);
  return next;
}

/**
 * Format a KeyboardEvent into FreePad's standard hotkey string (matches HotkeyModal).
 */
export function formatHotkeyEvent(e) {
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
    return null;
  }

  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Win');

  let keyName = e.key.toUpperCase();
  if (e.code.startsWith('Numpad')) {
    keyName = `Num ${e.code.replace('Numpad', '')}`;
  } else if (e.code.startsWith('Digit')) {
    keyName = e.code.replace('Digit', '');
  } else if (e.code.startsWith('Key')) {
    keyName = e.code.replace('Key', '');
  } else if (e.key === ' ') {
    keyName = 'Espace';
  }

  parts.push(keyName);
  return parts.join(' + ');
}

export function isExternalFileDrag(dataTransfer) {
  if (!dataTransfer || !dataTransfer.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

/**
 * Strip heavy base64 data:audio/... URLs whenever a persistent filePath is already stored on disk,
 * and filter out dead blob: URLs only if needed? No, keep metadata intact while avoiding 5MB localStorage overflow.
 */
export function compactProfilesForStorage(profiles) {
  if (!Array.isArray(profiles)) return [];
  return profiles.map((p) => ({
    ...p,
    sounds: Array.isArray(p.sounds)
      ? p.sounds.map((s) => {
          if (s.filePath && typeof s.url === 'string' && s.url.startsWith('data:')) {
            return { ...s, url: s.filePath };
          }
          return s;
        })
      : [],
  }));
}

export function safePersistToLocalStorage(profiles, activeProfileId, alreadyCompacted = false) {
  try {
    const compacted = alreadyCompacted ? profiles : compactProfilesForStorage(profiles);
    localStorage.setItem('freepad_profiles', JSON.stringify(compacted));
    const current = compacted.find((p) => p.id === activeProfileId) || compacted[0];
    if (current) {
      localStorage.setItem('freepad_sounds', JSON.stringify(current.sounds));
      localStorage.setItem('freepad_categories', JSON.stringify(current.categories));
    }
  } catch (err) {
    // Ignore QuotaExceededError — full library is persisted to %APPDATA%/FreePad/library.json via Electron IPC
    console.warn('localStorage quota notice:', err?.message || err);
  }
}
