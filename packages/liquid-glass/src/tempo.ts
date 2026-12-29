export type GlassTempo = "default" | "quick";

export const QUICK = {
  stretch: { open: 2.12, close: 1.12 },
  morph: { open: 3.4, close: 2.08 },
  menu: { open: 0.4, close: 0.27 },
};

let tempoNow: GlassTempo = "default";
const tempoListeners = new Set<() => void>();

export const glassTempo = () => tempoNow;

export function setGlassTempo(tempo: GlassTempo) {
  tempoNow = tempo;
  if (typeof document !== "undefined") {
    if (tempo === "quick") document.documentElement.dataset.glassTempo = "quick";
    else delete document.documentElement.dataset.glassTempo;
  }
  for (const listener of tempoListeners) listener();
}

export function onGlassTempo(listener: () => void) {
  tempoListeners.add(listener);
  return () => {
    tempoListeners.delete(listener);
  };
}

export const tempoOf = (own?: GlassTempo) => own ?? tempoNow;

export const TEMPO_CSS = `[data-glass-tempo=quick]{--glass-swap-time:.25s;--glass-swap-ease:cubic-bezier(0.23,1,0.32,1);--glass-letter-time:.25s;--glass-letter-ease:cubic-bezier(0.23,1,0.32,1)}
[data-glass-tempo=default]{--glass-swap-time:.38s;--glass-swap-ease:cubic-bezier(.2,.8,.2,1);--glass-letter-time:.4s;--glass-letter-ease:ease-out}`;
