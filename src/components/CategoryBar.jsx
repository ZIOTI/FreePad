import React, { useState, useMemo, memo } from 'react';
import { Plus, X, Check } from 'lucide-react';
import { isExternalFileDrag } from '../utils/profileStorage';

function CategoryBar({
  categories,
  sounds,
  activeCategory,
  onSelectCategory,
  onAddCategory,
  onDeleteCategory,
  onReorderCategories,
  onDropSoundToCategory,
  onDropFilesToCategory,
  activeDrag,
  onDragStartCategory,
  onDragEnd,
}) {
  const [hoverTarget, setHoverTarget] = useState(null); // { cat, mode: 'before'|'after'|'drop-sound'|'drop-files' }
  const [isAdding, setIsAdding] = useState(false);
  const [newCatName, setNewCatName] = useState('');

  const categoryCounts = useMemo(() => {
    const counts = Object.create(null);
    for (let i = 0; i < sounds.length; i++) {
      const c = sounds[i].category;
      if (c) counts[c] = (counts[c] || 0) + 1;
    }
    return counts;
  }, [sounds]);

  const submitNewCategory = (e) => {
    e?.preventDefault();
    const trimmed = newCatName.trim();
    if (trimmed) {
      onAddCategory(trimmed);
    }
    setNewCatName('');
    setIsAdding(false);
  };

  return (
    <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 max-w-full">
      {categories.map((cat) => {
        const isAll = cat === 'Tous les sons';
        const isLockedDefault = isAll || cat === 'Mes sons';
        const count = isAll ? sounds.length : (categoryCounts[cat] || 0);
        const isActive = activeCategory === cat;
        const isHovered = hoverTarget?.cat === cat;
        const isSoundDrop = isHovered && hoverTarget?.mode === 'drop-sound';
        const isFileDrop = isHovered && hoverTarget?.mode === 'drop-files';
        const isInsertBefore = isHovered && hoverTarget?.mode === 'before';
        const isInsertAfter = isHovered && hoverTarget?.mode === 'after';
        const isDraggingThis = activeDrag?.type === 'category' && activeDrag.name === cat;

        return (
          <div
            key={cat}
            draggable={!isAll}
            onDragStart={(e) => {
              if (isAll) {
                e.preventDefault();
                return;
              }
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('application/x-freepad-category', cat);
              onDragStartCategory(cat);
            }}
            onDragEnd={() => {
              setHoverTarget(null);
              onDragEnd();
            }}
            onDragOver={(e) => {
              if (activeDrag?.type === 'sound' && !isAll) {
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                setHoverTarget((prev) =>
                  prev?.cat === cat && prev?.mode === 'drop-sound' ? prev : { cat, mode: 'drop-sound' }
                );
                return;
              }

              if (activeDrag?.type === 'category' && !isAll && activeDrag.name !== cat) {
                e.preventDefault();
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                const mode = e.clientX - rect.left < rect.width / 2 ? 'before' : 'after';
                setHoverTarget((prev) =>
                  prev?.cat === cat && prev?.mode === mode ? prev : { cat, mode }
                );
                return;
              }

              if (isExternalFileDrag(e.dataTransfer) && !isAll) {
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'copy';
                setHoverTarget((prev) =>
                  prev?.cat === cat && prev?.mode === 'drop-files' ? prev : { cat, mode: 'drop-files' }
                );
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) {
                setHoverTarget((prev) => (prev?.cat === cat ? null : prev));
              }
            }}
            onDrop={(e) => {
              if (isAll) return;
              e.preventDefault();
              e.stopPropagation();
              const currentHover = hoverTarget;
              setHoverTarget(null);

              if (activeDrag?.type === 'sound') {
                onDropSoundToCategory(activeDrag.id, cat);
                onDragEnd();
                return;
              }

              if (activeDrag?.type === 'category' && activeDrag.name !== cat) {
                const pos = currentHover?.cat === cat ? currentHover.mode : 'before';
                onReorderCategories(activeDrag.name, cat, pos === 'after' ? 'after' : 'before');
                onDragEnd();
                return;
              }

              if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                onDropFilesToCategory(e.dataTransfer.files, cat);
              }
            }}
            onClick={() => onSelectCategory(cat)}
            className={`group relative px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap transition-all flex items-center gap-1.5 cursor-pointer select-none ${
              isDraggingThis ? 'opacity-40 scale-95' : ''
            } ${
              isSoundDrop || isFileDrop
                ? 'bg-cyan-500/20 border border-cyan-400 text-cyan-200 ring-2 ring-cyan-400/50 scale-[1.03]'
                : isActive
                ? 'bg-indigo-600 text-white shadow-xs border border-indigo-500'
                : activeDrag?.type === 'sound' && !isAll
                ? 'bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 border border-dashed border-cyan-500/35'
                : 'bg-white/[0.03] hover:bg-white/[0.06] text-slate-400 hover:text-slate-200 border border-white/[0.04]'
            }`}
          >
            {isInsertBefore && (
              <span className="absolute -left-1 top-1 bottom-1 w-0.5 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee]" />
            )}
            {isInsertAfter && (
              <span className="absolute -right-1 top-1 bottom-1 w-0.5 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee]" />
            )}

            <span>{cat}</span>
            <span
              className={`text-[10px] px-1.5 rounded-full ${
                isActive ? 'bg-indigo-800 text-indigo-200' : 'bg-black/40 text-slate-500'
              }`}
            >
              {count}
            </span>

            {!isLockedDefault && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteCategory(cat);
                }}
                className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-rose-300 -mr-1 p-0.5 rounded hover:bg-black/30 transition-all cursor-pointer"
                title={`Supprimer la catégorie "${cat}"`}
              >
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </div>
        );
      })}

      {/* Quick Add Category */}
      {isAdding ? (
        <form onSubmit={submitNewCategory} className="flex items-center gap-1 shrink-0">
          <input
            type="text"
            autoFocus
            maxLength={24}
            value={newCatName}
            onChange={(e) => setNewCatName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setIsAdding(false);
                setNewCatName('');
              }
            }}
            onBlur={() => {
              if (!newCatName.trim()) setIsAdding(false);
            }}
            placeholder="Catégorie..."
            className="w-28 bg-black/60 border border-indigo-500/60 rounded-lg px-2 py-0.5 text-xs text-white placeholder-slate-500 focus:outline-none"
          />
          <button
            type="submit"
            className="p-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer"
            title="Valider"
          >
            <Check className="w-3 h-3" />
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setIsAdding(true)}
          className="px-2 py-1 rounded-lg bg-white/[0.03] hover:bg-white/[0.08] border border-dashed border-white/[0.1] hover:border-indigo-400/50 text-slate-400 hover:text-indigo-300 text-xs flex items-center gap-1 transition-all cursor-pointer shrink-0"
          title="Ajouter une catégorie"
        >
          <Plus className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

export default memo(CategoryBar);
