import React, { useState, memo } from 'react';
import { Plus, ChevronLeft, ChevronRight, Pencil, Layers, Copy, ArrowRight } from 'lucide-react';
import { PROFILE_COLORS, isExternalFileDrag } from '../utils/profileStorage';

function ProfileBar({
  profiles,
  activeProfileId,
  onSelectProfile,
  onCreateProfile,
  onEditProfile,
  onReorderProfiles,
  onDropSoundToProfile,
  onDropFilesToProfile,
  activeDrag,
  onDragStartProfile,
  onDragEnd,
}) {
  const [hoverTarget, setHoverTarget] = useState(null); // { id, mode: 'before'|'after'|'drop-sound'|'drop-files', copy: boolean }

  const activeIndex = profiles.findIndex((p) => p.id === activeProfileId);

  const goPrev = () => {
    if (profiles.length <= 1) return;
    const prevIdx = (activeIndex - 1 + profiles.length) % profiles.length;
    onSelectProfile(profiles[prevIdx].id);
  };

  const goNext = () => {
    if (profiles.length <= 1) return;
    const nextIdx = (activeIndex + 1) % profiles.length;
    onSelectProfile(profiles[nextIdx].id);
  };

  return (
    <div className="px-4 py-1.5 bg-[#0a0d16] border-b border-white/[0.06] flex items-center justify-between gap-2 shrink-0">
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        {/* Pages label + quick prev/next */}
        <div className="flex items-center gap-1 shrink-0 mr-1">
          <div className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
            <Layers className="w-3 h-3 text-indigo-400" />
            <span className="hidden sm:inline">Pages</span>
          </div>
          {profiles.length > 1 && (
            <div className="flex items-center bg-white/[0.03] border border-white/[0.06] rounded-md p-0.5 ml-1">
              <button
                onClick={goPrev}
                className="p-0.5 text-slate-400 hover:text-white rounded hover:bg-white/[0.06] transition-colors cursor-pointer"
                title="Page précédente (Alt + ←)"
              >
                <ChevronLeft className="w-3 h-3" />
              </button>
              <button
                onClick={goNext}
                className="p-0.5 text-slate-400 hover:text-white rounded hover:bg-white/[0.06] transition-colors cursor-pointer"
                title="Page suivante (Alt + →)"
              >
                <ChevronRight className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>

        {/* Profile / Page Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 min-w-0">
          {profiles.map((profile) => {
            const isActive = profile.id === activeProfileId;
            const palette = PROFILE_COLORS[profile.color] || PROFILE_COLORS.indigo;
            const isHovered = hoverTarget?.id === profile.id;
            const isSoundDropTarget = isHovered && hoverTarget?.mode === 'drop-sound';
            const isFileDropTarget = isHovered && hoverTarget?.mode === 'drop-files';
            const isInsertBefore = isHovered && hoverTarget?.mode === 'before';
            const isInsertAfter = isHovered && hoverTarget?.mode === 'after';
            const isDraggingThis = activeDrag?.type === 'profile' && activeDrag.id === profile.id;

            return (
              <div
                key={profile.id}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('application/x-freepad-profile', profile.id);
                  onDragStartProfile(profile.id);
                }}
                onDragEnd={() => {
                  setHoverTarget(null);
                  onDragEnd();
                }}
                onDragOver={(e) => {
                  if (activeDrag?.type === 'sound') {
                    // Allow dropping sound onto another profile (or copy onto any profile with Ctrl)
                    const isCopy = e.ctrlKey || e.altKey;
                    if (profile.id !== activeProfileId || isCopy) {
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = isCopy ? 'copy' : 'move';
                      setHoverTarget((prev) =>
                        prev?.id === profile.id && prev?.mode === 'drop-sound' && prev?.copy === isCopy
                          ? prev
                          : { id: profile.id, mode: 'drop-sound', copy: isCopy }
                      );
                    }
                    return;
                  }

                  if (activeDrag?.type === 'profile' && activeDrag.id !== profile.id) {
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const mode = e.clientX - rect.left < rect.width / 2 ? 'before' : 'after';
                    setHoverTarget((prev) =>
                      prev?.id === profile.id && prev?.mode === mode
                        ? prev
                        : { id: profile.id, mode, copy: false }
                    );
                    return;
                  }

                  if (isExternalFileDrag(e.dataTransfer)) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'copy';
                    setHoverTarget((prev) =>
                      prev?.id === profile.id && prev?.mode === 'drop-files'
                        ? prev
                        : { id: profile.id, mode: 'drop-files', copy: true }
                    );
                  }
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget)) {
                    setHoverTarget((prev) => (prev?.id === profile.id ? null : prev));
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const currentHover = hoverTarget;
                  setHoverTarget(null);

                  if (activeDrag?.type === 'sound') {
                    const isCopy = e.ctrlKey || e.altKey;
                    if (profile.id !== activeProfileId || isCopy) {
                      onDropSoundToProfile(activeDrag.id, profile.id, isCopy);
                    }
                    onDragEnd();
                    return;
                  }

                  if (activeDrag?.type === 'profile' && activeDrag.id !== profile.id) {
                    const pos = currentHover?.id === profile.id ? currentHover.mode : 'before';
                    onReorderProfiles(activeDrag.id, profile.id, pos === 'after' ? 'after' : 'before');
                    onDragEnd();
                    return;
                  }

                  if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                    onDropFilesToProfile(e.dataTransfer.files, profile.id);
                  }
                }}
                onClick={() => onSelectProfile(profile.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onEditProfile(profile);
                }}
                className={`group relative flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap border transition-all cursor-pointer select-none ${
                  isDraggingThis ? 'opacity-40 scale-95' : ''
                } ${
                  isSoundDropTarget || isFileDropTarget
                    ? `${palette.ring} ring-2 scale-[1.03]`
                    : isActive
                    ? palette.active
                    : 'bg-white/[0.03] hover:bg-white/[0.06] border-white/[0.06] text-slate-400 hover:text-slate-200'
                }`}
                title={`${profile.name} (${profile.sounds.length} son${profile.sounds.length > 1 ? 's' : ''}) — Clic droit ou crayon pour modifier`}
              >
                {/* Insertion indicator when reordering profiles */}
                {isInsertBefore && (
                  <span className="absolute -left-1 top-1 bottom-1 w-0.5 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee]" />
                )}
                {isInsertAfter && (
                  <span className="absolute -right-1 top-1 bottom-1 w-0.5 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee]" />
                )}

                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${palette.dot}`} />
                <span className="text-xs leading-none">{profile.icon}</span>
                <span>{profile.name}</span>

                {profile.hotkey && (
                  <span className="font-mono text-[9px] px-1 py-0.2 rounded bg-black/50 border border-white/10 text-slate-300">
                    {profile.hotkey}
                  </span>
                )}

                <span className={`text-[10px] px-1.5 rounded-full font-mono ${
                  isActive ? palette.badge : 'bg-black/40 text-slate-500'
                }`}>
                  {profile.sounds.length}
                </span>

                {/* Drop indicator pill */}
                {isSoundDropTarget && (
                  <span className="ml-0.5 inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-cyan-500 text-slate-950 text-[9px] font-bold">
                    {hoverTarget.copy ? <Copy className="w-2.5 h-2.5" /> : <ArrowRight className="w-2.5 h-2.5" />}
                    {hoverTarget.copy ? 'Copier' : 'Déplacer'}
                  </span>
                )}
                {isFileDropTarget && (
                  <span className="ml-0.5 inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-emerald-400 text-slate-950 text-[9px] font-bold">
                    + Importer
                  </span>
                )}

                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onEditProfile(profile);
                  }}
                  className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-white p-0.5 rounded hover:bg-white/10 transition-all cursor-pointer ml-0.5"
                  title="Configurer cette page"
                >
                  <Pencil className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })}

          {/* Create New Profile / Page Button */}
          <button
            onClick={onCreateProfile}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap bg-white/[0.03] hover:bg-indigo-600/20 border border-dashed border-white/[0.12] hover:border-indigo-400/60 text-slate-400 hover:text-indigo-300 transition-all cursor-pointer shrink-0"
            title="Créer une nouvelle page / profil de soundboard"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Nouvelle page</span>
          </button>
        </div>
      </div>

      {/* Contextual Drag Hint when dragging a sound */}
      {activeDrag?.type === 'sound' && (
        <div className="hidden lg:flex items-center gap-1.5 text-[10px] font-medium text-cyan-300 bg-cyan-500/10 border border-cyan-500/25 px-2.5 py-0.5 rounded-full shrink-0 animate-in fade-in">
          <span>Glissez sur un pad, une catégorie ou une page (Ctrl = copier)</span>
        </div>
      )}
    </div>
  );
}

export default memo(ProfileBar);
