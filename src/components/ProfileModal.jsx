import React, { useState, useEffect } from 'react';
import { Layers, X, Check, Trash2, Copy, Keyboard } from 'lucide-react';
import { PROFILE_ICONS, PROFILE_COLORS, formatHotkeyEvent } from '../utils/profileStorage';

export default function ProfileModal({
  isOpen,
  mode = 'create', // 'create' | 'edit'
  profile = null,
  canDelete = true,
  onClose,
  onSave,
  onDuplicate,
  onDelete,
}) {
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('🎮');
  const [color, setColor] = useState('indigo');
  const [hotkey, setHotkey] = useState('');
  const [isListeningHotkey, setIsListeningHotkey] = useState(false);
  const [cloneCurrent, setCloneCurrent] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setConfirmDelete(false);
    setIsListeningHotkey(false);
    if (mode === 'edit' && profile) {
      setName(profile.name || '');
      setIcon(profile.icon || '🎛️');
      setColor(profile.color || 'indigo');
      setHotkey(profile.hotkey || '');
      setCloneCurrent(false);
    } else {
      setName('');
      setIcon('🎮');
      setColor('cyan');
      setHotkey('');
      setCloneCurrent(false);
    }
  }, [isOpen, mode, profile]);

  useEffect(() => {
    if (!isOpen || !isListeningHotkey) return;

    const handleKeyDown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setIsListeningHotkey(false);
        return;
      }
      const combo = formatHotkeyEvent(e);
      if (!combo) return;
      setHotkey(combo);
      setIsListeningHotkey(false);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, isListeningHotkey]);

  if (!isOpen) return null;

  const handleSubmit = (e) => {
    e.preventDefault();
    const trimmed = name.trim() || (mode === 'edit' ? 'Page' : 'Nouvelle page');
    onSave({
      name: trimmed,
      icon,
      color,
      hotkey,
      cloneCurrent: mode === 'create' ? cloneCurrent : false,
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-2xl bg-[#0e121d] border border-white/[0.1] p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-150"
      >
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-indigo-600/20 text-indigo-400 border border-indigo-500/30">
              <Layers className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">
                {mode === 'edit' ? 'Configurer la Page / Profil' : 'Nouvelle Page / Profil'}
              </h3>
              <p className="text-xs text-slate-400">
                Organisez vos sons et raccourcis par jeu ou contexte
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Name */}
        <div className="mb-4">
          <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
            Nom de la page
          </label>
          <input
            type="text"
            autoFocus
            maxLength={28}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Ex: GTA RP, Valorant, Stream, Troll..."
            className="w-full bg-black/40 border border-white/[0.1] rounded-xl px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
          />
        </div>

        {/* Icon Picker */}
        <div className="mb-4">
          <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
            Icône
          </label>
          <div className="grid grid-cols-6 gap-1.5">
            {PROFILE_ICONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => setIcon(emoji)}
                className={`py-1.5 rounded-lg text-base border transition-all cursor-pointer ${
                  icon === emoji
                    ? 'bg-indigo-600/30 border-indigo-400 scale-105'
                    : 'bg-black/30 border-white/[0.06] hover:bg-white/[0.06]'
                }`}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>

        {/* Color Picker */}
        <div className="mb-4">
          <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
            Couleur d&apos;accentuation
          </label>
          <div className="flex items-center gap-2 flex-wrap">
            {Object.entries(PROFILE_COLORS).map(([key, cfg]) => (
              <button
                key={key}
                type="button"
                onClick={() => setColor(key)}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs border transition-all cursor-pointer ${
                  color === key
                    ? 'border-white/60 bg-white/[0.08] text-white font-semibold'
                    : 'border-white/[0.06] bg-black/30 text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className={`w-2.5 h-2.5 rounded-full ${cfg.swatch}`} />
                <span>{cfg.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Quick-switch Hotkey */}
        <div className="mb-4">
          <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
            Raccourci d&apos;accès rapide (optionnel)
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsListeningHotkey((v) => !v)}
              className={`flex-1 px-3 py-2 rounded-xl border text-xs font-mono flex items-center justify-between transition-all cursor-pointer ${
                isListeningHotkey
                  ? 'border-cyan-400 bg-cyan-950/30 text-cyan-300 animate-pulse'
                  : 'border-white/[0.1] bg-black/40 text-slate-300 hover:border-white/[0.2]'
              }`}
            >
              <span className="flex items-center gap-2">
                <Keyboard className="w-3.5 h-3.5 text-indigo-400" />
                {isListeningHotkey
                  ? 'Tapez une combinaison...'
                  : hotkey || 'Aucun raccourci'}
              </span>
              <span className="text-[10px] text-slate-500">
                {isListeningHotkey ? 'Échap = annuler' : 'Cliquer'}
              </span>
            </button>
            {hotkey && (
              <button
                type="button"
                onClick={() => {
                  setHotkey('');
                  setIsListeningHotkey(false);
                }}
                className="px-2.5 py-2 rounded-xl bg-white/[0.04] hover:bg-rose-500/20 border border-white/[0.08] text-slate-400 hover:text-rose-300 text-xs cursor-pointer transition-colors"
                title="Effacer le raccourci"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Clone option on Create */}
        {mode === 'create' && (
          <label className="flex items-center gap-2.5 p-2.5 rounded-xl bg-white/[0.03] border border-white/[0.06] mb-5 cursor-pointer hover:bg-white/[0.05] transition-colors">
            <input
              type="checkbox"
              checked={cloneCurrent}
              onChange={(e) => setCloneCurrent(e.target.checked)}
              className="rounded border-slate-600 bg-black/50 text-indigo-500 focus:ring-indigo-500"
            />
            <span className="text-xs text-slate-300">
              Dupliquer les sons et catégories de la page actuelle
            </span>
          </label>
        )}

        {/* Footer actions */}
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
          {mode === 'edit' && profile ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onDuplicate(profile.id);
                  onClose();
                }}
                className="px-2.5 py-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                title="Dupliquer cette page"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Dupliquer</span>
              </button>
              {canDelete && (
                <button
                  type="button"
                  onClick={() => {
                    if (!confirmDelete && (profile.sounds?.length || 0) > 0) {
                      setConfirmDelete(true);
                      return;
                    }
                    onDelete(profile.id);
                    onClose();
                  }}
                  className={`px-2.5 py-2 rounded-xl border text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                    confirmDelete
                      ? 'bg-rose-600 border-rose-500 text-white'
                      : 'bg-white/[0.04] border-white/[0.08] text-slate-400 hover:text-rose-400 hover:border-rose-500/40'
                  }`}
                  title="Supprimer cette page"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{confirmDelete ? 'Confirmer ?' : 'Supprimer'}</span>
                </button>
              )}
            </div>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer transition-colors"
            >
              Annuler
            </button>
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 text-white text-xs font-bold shadow-lg shadow-indigo-600/30 flex items-center gap-1.5 cursor-pointer transition-all"
            >
              <Check className="w-3.5 h-3.5" />
              <span>{mode === 'edit' ? 'Enregistrer' : 'Créer'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
