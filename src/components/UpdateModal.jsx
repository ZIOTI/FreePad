import React, { useState, useEffect, useMemo } from 'react';
import {
  Sparkles,
  Download,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  ArrowUpRight,
  ShieldAlert,
  ExternalLink,
  Power,
  Radio
} from 'lucide-react';

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h[1-6]|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseNotesLines(raw) {
  const cleaned = stripHtmlTags(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^---+$/.test(line));

  return cleaned.slice(0, 18).map((line) => {
    const isHeading = /^#{1,4}\s+/.test(line);
    const isBullet = /^[-*•]\s+/.test(line);
    const text = line
      .replace(/^#{1,4}\s+/, '')
      .replace(/^[-*•]\s+/, '')
      .replace(/\*\*(.*?)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    return { isHeading, isBullet, text };
  }).filter((item) => item.text);
}

export default function UpdateModal({ updateState }) {
  const [countdownSec, setCountdownSec] = useState(null);

  const status = updateState?.status || 'up-to-date';
  const isChecking = status === 'checking';
  const isMandatoryVisible = Boolean(
    updateState?.mandatory &&
    (status === 'available' || status === 'downloading' || status === 'downloaded' || status === 'error')
  );

  // Prevent Escape / accidental keyboard interaction while the mandatory lock is visible
  useEffect(() => {
    if (!isChecking && !isMandatoryVisible) return;
    const blockKeys = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', blockKeys, true);
    return () => window.removeEventListener('keydown', blockKeys, true);
  }, [isChecking, isMandatoryVisible]);

  // Countdown before auto quitAndInstall
  useEffect(() => {
    if (status !== 'downloaded' || !updateState?.installAt) {
      setCountdownSec(null);
      return;
    }
    const updateRemaining = () => {
      const ms = Math.max(0, updateState.installAt - Date.now());
      setCountdownSec(Math.ceil(ms / 1000));
    };
    updateRemaining();
    const timer = setInterval(updateRemaining, 250);
    return () => clearInterval(timer);
  }, [status, updateState?.installAt]);

  const parsedNotes = useMemo(
    () => parseNotesLines(updateState?.releaseNotes || updateState?.releaseName || ''),
    [updateState?.releaseNotes, updateState?.releaseName]
  );

  if (!isChecking && !isMandatoryVisible) return null;

  // Lightweight zero-delay startup check splash
  if (isChecking) {
    return (
      <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-[#080a10] select-none">
        <div className="flex flex-col items-center gap-4 text-center px-6">
          <div className="w-12 h-12 rounded-2xl bg-indigo-600/20 border border-indigo-500/40 flex items-center justify-center text-indigo-400 shadow-lg shadow-indigo-950/50">
            <Radio className="w-6 h-6 animate-pulse" />
          </div>
          <div>
            <h2 className="text-base font-bold text-white tracking-tight">FreePad</h2>
            <p className="text-xs text-slate-400 mt-1 flex items-center justify-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 text-cyan-400 animate-spin" />
              <span>Vérification instantanée des mises à jour...</span>
            </p>
          </div>
        </div>
      </div>
    );
  }

  const prog = updateState?.progress || {};
  const percent = Math.max(0, Math.min(100, Math.round(prog.percent || 0)));
  const downloadSpeed = prog.bytesPerSecond
    ? `${(prog.bytesPerSecond / (1024 * 1024)).toFixed(1)} Mo/s`
    : '';
  const transferred = prog.transferred && prog.total
    ? `${(prog.transferred / (1024 * 1024)).toFixed(1)} / ${(prog.total / (1024 * 1024)).toFixed(1)} Mo`
    : '';

  const newVersion = updateState?.version || '...';
  const currentVersion = updateState?.currentVersion || '...';
  const downloadUrl = updateState?.downloadUrl || 'https://github.com/ZIOTI/FreePad/releases/latest';

  const handleRetry = () => {
    window.electronAPI?.startDownloadUpdate?.();
  };

  const handleQuitAndInstall = () => {
    window.electronAPI?.quitAndInstallUpdate?.();
  };

  const handleOpenManualDownload = () => {
    window.electronAPI?.openExternalUrl?.(downloadUrl);
  };

  const handleQuitApp = () => {
    window.electronAPI?.quitApp?.();
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-[#05070d]/98 backdrop-blur-md select-none">
      <div className="relative w-full max-w-lg p-6 bg-[#0d111b] border border-cyan-500/40 rounded-2xl shadow-2xl shadow-cyan-950/50 text-slate-100 overflow-hidden">
        {/* Glow accents */}
        <div className="absolute -top-12 -right-12 w-40 h-40 bg-cyan-500/15 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-12 -left-12 w-40 h-40 bg-indigo-500/15 rounded-full blur-3xl pointer-events-none" />

        {/* Mandatory Header */}
        <div className="relative flex items-start gap-3.5 mb-4">
          <div className="p-2.5 rounded-xl bg-gradient-to-br from-cyan-500 to-indigo-600 text-white shadow-lg shadow-cyan-500/25 shrink-0">
            {status === 'error' ? (
              <ShieldAlert className="w-6 h-6" />
            ) : (
              <Sparkles className="w-6 h-6 animate-pulse" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 mb-1.5 rounded-full bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[10px] font-bold uppercase tracking-wider">
              <ShieldAlert className="w-3 h-3" />
              <span>Mise à jour obligatoire</span>
            </div>
            <h3 className="text-lg font-bold text-white leading-tight flex flex-wrap items-center gap-2">
              <span>FreePad v{newVersion} est disponible</span>
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              Version actuelle : <span className="font-mono text-slate-300">v{currentVersion}</span>
              {' '}→{' '}
              <span className="font-mono text-cyan-400 font-semibold">v{newVersion}</span>
            </p>
            <p className="text-[11px] text-slate-400 mt-1">
              Vous devez installer cette mise à jour pour continuer à utiliser FreePad.
            </p>
          </div>
        </div>

        {/* Release Notes (Safe React text rendering) */}
        <div className="relative my-4 p-3.5 bg-slate-950/70 rounded-xl border border-white/[0.08] max-h-40 overflow-y-auto">
          <p className="text-xs font-semibold text-slate-200 mb-2 flex items-center gap-1.5">
            <ArrowUpRight className="w-3.5 h-3.5 text-cyan-400" />
            <span>Nouveautés dans cette version :</span>
          </p>
          {parsedNotes.length > 0 ? (
            <div className="space-y-1 text-xs text-slate-400 leading-relaxed">
              {parsedNotes.map((item, i) => (
                item.isHeading ? (
                  <p key={i} className="text-slate-200 font-semibold pt-1 first:pt-0">
                    {item.text}
                  </p>
                ) : item.isBullet ? (
                  <p key={i} className="pl-2.5 relative before:content-['•'] before:absolute before:left-0 before:text-cyan-400">
                    {item.text}
                  </p>
                ) : (
                  <p key={i}>{item.text}</p>
                )
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-400">
              Améliorations de vitesse, correctifs audio et nouvelles fonctionnalités officielles.
            </p>
          )}
        </div>

        {/* Status Blocks */}
        {(status === 'available' || status === 'downloading') && (
          <div className="relative my-4 space-y-2">
            <div className="flex justify-between text-xs text-slate-300">
              <span className="flex items-center gap-2 text-cyan-400 font-semibold">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                {status === 'available'
                  ? 'Préparation du téléchargement automatique...'
                  : 'Téléchargement automatique en cours...'}
              </span>
              <span className="font-mono font-bold text-white">{percent}%</span>
            </div>
            <div className="w-full h-2.5 bg-slate-800/90 rounded-full overflow-hidden border border-slate-700/80">
              <div
                className="h-full bg-gradient-to-r from-cyan-500 via-indigo-500 to-cyan-400 transition-all duration-150"
                style={{ width: `${Math.max(status === 'downloading' ? 3 : 0, percent)}%` }}
              />
            </div>
            <div className="flex justify-between text-[11px] text-slate-500 font-mono min-h-[16px]">
              <span>{transferred || 'Connexion à GitHub Releases...'}</span>
              <span>{downloadSpeed}</span>
            </div>
          </div>
        )}

        {status === 'downloaded' && (
          <div className="relative my-4 p-3.5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl flex items-center gap-3 text-emerald-300 text-xs">
            <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-400" />
            <div>
              <p className="font-semibold text-emerald-200">Téléchargement terminé !</p>
              <p className="text-emerald-300/90 mt-0.5">
                {countdownSec !== null && countdownSec > 0
                  ? `Redémarrage et installation automatique dans ${countdownSec} s...`
                  : "Lancement de l'installation en cours..."}
              </p>
            </div>
          </div>
        )}

        {status === 'error' && (
          <div className="relative my-4 p-3.5 bg-rose-500/10 border border-rose-500/30 rounded-xl flex items-start gap-2.5 text-rose-300 text-xs">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
            <div className="min-w-0">
              <p className="font-semibold text-rose-200">Échec du téléchargement automatique</p>
              <p className="text-rose-300/80 mt-0.5 break-words">
                {updateState?.error || 'Impossible de télécharger la mise à jour.'}
              </p>
            </div>
          </div>
        )}

        {/* Footer Actions — NO close / bypass / "Plus tard" button */}
        <div className="relative mt-5 flex flex-wrap items-center justify-end gap-2">
          {(status === 'available' || status === 'downloading') && (
            <div className="w-full flex items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400 italic truncate">
                Redémarrage auto dès la fin.
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={handleQuitApp}
                  className="px-3 py-1.5 text-[11px] font-medium text-slate-400 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer"
                  title="Fermer FreePad sans installer la mise à jour"
                >
                  <Power className="w-3.5 h-3.5" />
                  <span>Quitter</span>
                </button>
                <button
                  onClick={handleOpenManualDownload}
                  className="px-3 py-1.5 text-[11px] font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Lien direct</span>
                </button>
              </div>
            </div>
          )}

          {status === 'downloaded' && (
            <button
              onClick={handleQuitAndInstall}
              className="flex items-center gap-2 px-5 py-2.5 text-xs font-bold text-white bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 rounded-xl shadow-lg shadow-emerald-500/25 transition-all cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Installer et redémarrer maintenant</span>
            </button>
          )}

          {status === 'error' && (
            <>
              <button
                onClick={handleQuitApp}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-400 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 rounded-xl transition-colors cursor-pointer"
              >
                <Power className="w-3.5 h-3.5" />
                <span>Quitter</span>
              </button>
              <button
                onClick={handleOpenManualDownload}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-cyan-200 bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 rounded-xl transition-colors cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Télécharger l'installeur</span>
              </button>
              <button
                onClick={handleRetry}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 rounded-xl shadow-lg shadow-cyan-500/20 transition-all cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Réessayer</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
