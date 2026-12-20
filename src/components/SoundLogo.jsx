import React, { useState, useEffect, useMemo, memo } from 'react';
import { getSoundImageCandidates } from '../utils/soundImage';

function SoundLogo({
  sound,
  src,
  alt = '',
  className = 'w-full h-full object-cover',
  fallback = null,
}) {
  const candidates = useMemo(() => {
    if (sound) return getSoundImageCandidates(sound);
    return src ? [src] : [];
  }, [sound?.imagePath, sound?.image, sound?.imageSourceUrl, src]);

  const candidatesKey = candidates.join('|');
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    setIdx(0);
  }, [candidatesKey]);

  if (!candidates.length || idx >= candidates.length) {
    return fallback;
  }

  return (
    <img
      src={candidates[idx]}
      alt={alt || sound?.title || ''}
      className={className}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setIdx((prev) => prev + 1)}
    />
  );
}

export default memo(SoundLogo);
