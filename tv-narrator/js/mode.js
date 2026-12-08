// Hybrid auto-switch. Auto prefers the synced script while it is locked and
// running, and falls back to the Live AI listener otherwise.

export function effectiveMode({ setting, scriptLoaded, locked, playing, ended, syncLost }) {
  if (setting === 'live') return { mode: 'live', reason: 'Live AI selected' };
  if (setting === 'sync') return { mode: 'sync', reason: 'Synced script selected' };
  if (!scriptLoaded) return { mode: 'live', reason: 'No script loaded' };
  if (ended) return { mode: 'live', reason: 'Script finished' };
  if (syncLost) return { mode: 'live', reason: 'Sync lost' };
  if (!locked || !playing) return { mode: 'live', reason: 'Script not running' };
  return { mode: 'sync', reason: 'Script locked' };
}
