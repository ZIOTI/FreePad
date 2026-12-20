import React, { useState, memo } from 'react';
import { Play, Pause, Keyboard, Trash2, Scissors, Download, Plus, GripVertical } from 'lucide-react';
import SoundLogo from './SoundLogo';
import { hasSoundImage } from '../utils/soundImage';

function SoundPadGrid({
  sounds,
  currentPlayingId,
  isPlaying,
  onPlay,
  onStop,
  onEditHotkey,
  onDeleteSound,
  onTrimSound,
  onExportSound,
  onAddSoundClick,
  activeDrag,
  onDragStartSound,
  onDragEnd,
  onReorderSound,
}) {
  const [dropIndicator, setDropIndicator] = useState(null); // { id, position: 'before' | 'after' }

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2.5">
      {sounds.map((sound) => {
        const isThisPlaying = currentPlayingId === sound.id && isPlaying;
        const isDraggingThis = activeDrag?.type === 'sound' && activeDrag.id === sound.id;
        const isInsertBefore = dropIndicator?.id === sound.id && dropIndicator.position === 'before';
        const isInsertAfter = dropIndicator?.id === sound.id && dropIndicator.position === 'after';

        return (
          <div
            key={sound.id}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'copyMove';
              e.dataTransfer.setData('application/x-freepad-sound', sound.id);
              onDragStartSound?.(sound.id);
            }}
            onDragEnd={() => {
              setDropIndicator(null);
              onDragEnd?.();
            }}
            onDragOver={(e) => {
              if (activeDrag?.type !== 'sound' || activeDrag.id === sound.id) return;
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'move';
              const rect = e.currentTarget.getBoundingClientRect();
              const position = e.clientX - rect.left < rect.width / 2 ? 'before' : 'after';
              setDropIndicator((prev) =>
                prev?.id === sound.id && prev?.position === position ? prev : { id: sound.id, position }
              );
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) {
                setDropIndicator((prev) => (prev?.id === sound.id ? null : prev));
              }
            }}
            onDrop={(e) => {
              if (activeDrag?.type !== 'sound') return;
              e.preventDefault();
              e.stopPropagation();
              const pos = dropIndicator?.id === sound.id ? dropIndicator.position : 'before';
              setDropIndicator(null);
              if (activeDrag.id !== sound.id) {
                onReorderSound?.(activeDrag.id, sound.id, pos);
              }
              onDragEnd?.();
            }}
            onClick={() => {
              if (isThisPlaying) {
                onStop();
              } else {
                onPlay(sound);
              }
            }}
            className={`group relative flex flex-col justify-between p-3 rounded-xl cursor-pointer transition-all duration-150 select-none overflow-visible min-h-[108px] ${
              isDraggingThis ? 'opacity-40 scale-95 ring-1 ring-cyan-400/50' : ''
            } ${
              isInsertBefore || isInsertAfter
                ? 'bg-[#1a2033] border border-cyan-400/70 shadow-lg shadow-cyan-500/15'
                : isThisPlaying
                ? 'bg-gradient-to-b from-indigo-950/70 to-[#0e111a] border border-indigo-500/80 shadow-lg shadow-indigo-600/20 ring-1 ring-indigo-500/30'
                : 'bg-[#121622]/90 hover:bg-[#181d2c] border border-white/[0.07] hover:border-white/[0.18]'
            }`}
          >
            {/* Insertion Indicators */}
            {isInsertBefore && (
              <span className="absolute -left-1.5 top-2 bottom-2 w-1 rounded-full bg-cyan-400 shadow-[0_0_10px_#22d3ee] z-30 pointer-events-none" />
            )}
            {isInsertAfter && (
              <span className="absolute -right-1.5 top-2 bottom-2 w-1 rounded-full bg-cyan-400 shadow-[0_0_10px_#22d3ee] z-30 pointer-events-none" />
            )}

            {/* Top row: Drag handle + Hotkey keycap & action icons */}
            <div className="flex items-center justify-between gap-1 w-full z-10">
              <div className="flex items-center gap-1">
                <span
                  className="text-slate-600 group-hover:text-slate-400 opacity-0 group-hover:opacity-100 transition-opacity cursor-grab active:cursor-grabbing -ml-1"
                  title="Glisser pour réorganiser, classer ou déplacer vers une autre page"
                >
                  <GripVertical className="w-3.5 h-3.5" />
                </span>
                {(sound.isClip || sound.category === 'Mes Clips') && (
                  <span className="font-mono text-[9px] font-bold px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/30 text-rose-300 flex items-center gap-0.5">
                    <Scissors className="w-2.5 h-2.5" /> CLIP
                  </span>
                )}
                {sound.hotkey ? (
                  <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-black/60 border border-white/10 text-slate-300 shadow-xs">
                    {sound.hotkey}
                  </span>
                ) : (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onEditHotkey(sound);
                    }}
                    className="text-slate-500 hover:text-indigo-400 opacity-0 group-hover:opacity-100 transition-opacity p-0.5"
                    title="Assigner un raccourci clavier"
                  >
                    <Keyboard className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Quick Actions (Hover revealed, clean & quiet) */}
              <div className="flex items-center gap-0.5">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onExportSound) onExportSound(sound);
                  }}
                  className={`p-1 transition-all rounded hover:bg-emerald-500/20 ${
                    sound.isClip || sound.category === 'Mes Clips'
                      ? 'text-emerald-400 opacity-90 group-hover:opacity-100'
                      : 'text-slate-500 hover:text-emerald-400 opacity-0 group-hover:opacity-100'
                  }`}
                  title="Télécharger ce clip / son sur ton PC"
                >
                  <Download className="w-3 h-3" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onTrimSound) onTrimSound(sound);
                  }}
                  className="text-slate-500 hover:text-cyan-400 opacity-0 group-hover:opacity-100 transition-opacity p-1 rounded hover:bg-cyan-500/20"
                  title="Découper / Rogner ce son"
                >
                  <Scissors className="w-3 h-3" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteSound(sound.id);
                  }}
                  className="text-slate-500 hover:text-rose-400 opacity-0 group-hover:opacity-100 transition-opacity p-1 rounded hover:bg-rose-500/20"
                  title="Supprimer ce son"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            </div>

            {/* Center: Logo / Play status & Title */}
            <div className="flex flex-col items-center justify-center text-center my-1.5 z-10">
              {hasSoundImage(sound) ? (
                <div
                  className={`relative w-14 h-14 rounded-xl overflow-hidden mb-1.5 shrink-0 bg-slate-950/90 transition-all duration-150 group-hover:scale-105 ${
                    isThisPlaying
                      ? 'ring-2 ring-indigo-400 shadow-lg shadow-indigo-500/40'
                      : 'ring-1 ring-white/10 shadow-md shadow-black/40 group-hover:ring-indigo-400/60'
                  }`}
                >
                  <SoundLogo
                    sound={sound}
                    alt={sound.title}
                    className="w-full h-full object-cover"
                    fallback={
                      <div className="w-full h-full flex items-center justify-center bg-white/[0.04] text-slate-400">
                        {isThisPlaying ? (
                          <Pause className="w-5 h-5 fill-current text-indigo-400" />
                        ) : (
                          <Play className="w-5 h-5 fill-current ml-0.5" />
                        )}
                      </div>
                    }
                  />
                  <div
                    className={`absolute inset-0 flex items-center justify-center transition-opacity ${
                      isThisPlaying
                        ? 'opacity-100 bg-indigo-950/55'
                        : 'opacity-0 group-hover:opacity-100 bg-black/45'
                    }`}
                  >
                    <div
                      className={`w-7 h-7 rounded-full flex items-center justify-center ${
                        isThisPlaying
                          ? 'bg-indigo-500 text-white shadow-md shadow-indigo-500/50 animate-pulse'
                          : 'bg-white/90 text-slate-950 shadow-sm'
                      }`}
                    >
                      {isThisPlaying ? (
                        <Pause className="w-3.5 h-3.5 fill-current" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  className={`w-7 h-7 rounded-lg flex items-center justify-center mb-1 transition-transform group-hover:scale-105 ${
                    isThisPlaying
                      ? 'bg-indigo-500 text-white shadow-md shadow-indigo-500/40 animate-pulse'
                      : 'bg-white/[0.04] text-slate-400 border border-white/[0.08] group-hover:text-white group-hover:border-indigo-500/40'
                  }`}
                >
                  {isThisPlaying ? (
                    <Pause className="w-3.5 h-3.5 fill-current" />
                  ) : (
                    <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                  )}
                </div>
              )}
              <span className={`text-xs font-medium line-clamp-2 leading-snug px-1 ${
                isThisPlaying ? 'text-white font-semibold' : 'text-slate-300 group-hover:text-white'
              }`}>
                {sound.title}
              </span>
            </div>

            {/* Bottom: Category tag & Duration */}
            <div className="flex items-center justify-between text-[10px] text-slate-500 font-mono w-full z-10 pt-1 border-t border-white/[0.04]">
              <span className="truncate max-w-[75px] text-slate-400">{sound.category || 'Général'}</span>
              <span className={isThisPlaying ? 'text-indigo-400 font-bold' : 'text-slate-400'}>
                {sound.duration || '0:00'}
              </span>
            </div>

            {/* Subtle active glow overlay */}
            {isThisPlaying && (
              <div className="absolute inset-0 rounded-xl bg-gradient-to-t from-indigo-500/10 to-transparent pointer-events-none" />
            )}
          </div>
        );
      })}

      {/* Add Sound Card Slot */}
      <div
        onClick={onAddSoundClick}
        className="flex flex-col items-center justify-center p-3 rounded-xl border border-dashed border-white/10 hover:border-indigo-500/50 hover:bg-white/[0.02] text-slate-500 hover:text-indigo-300 cursor-pointer transition-all min-h-[108px] group"
        title="Ajouter un son depuis votre PC (MP3, WAV, M4A, OGG, FLAC)"
      >
        <div className="w-7 h-7 rounded-lg bg-white/[0.03] border border-white/[0.08] group-hover:border-indigo-500/40 flex items-center justify-center mb-1 transition-transform group-hover:scale-105">
          <Plus className="w-3.5 h-3.5" />
        </div>
        <span className="text-[11px] font-medium">Ajouter un son</span>
      </div>
    </div>
  );
}

export default memo(SoundPadGrid);
