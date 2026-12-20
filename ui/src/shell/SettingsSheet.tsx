import { useEffect, useRef } from 'react';
import type { AppSettings } from '../store';
import { Icon, Scroll, Toggle } from './controls';

interface Props {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  autostart: boolean;
  autostartError: string | null;
  onToggleAutostart: () => void;
  gpus: string[];
  onReset: () => void;
  version: string;
}

export function SettingsSheet(p: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (p.open) closeRef.current?.focus({ preventScroll: true }); }, [p.open]);
  const rule = (key: 'pauseHidden' | 'pauseFullscreen' | 'pauseBattery' | 'pauseSessionLocked', title: string, sub: string) => (
    <div className="set-row">
      <div className="t"><b>{title}</b><span>{sub}</span></div>
      <Toggle label={title} checked={!!p.settings[key]} onChange={v => p.onSetting(key, v)} />
    </div>
  );
  return (
    <>
      <div className={`scrim${p.open ? ' open' : ''}`} onClick={p.onClose} />
      <aside className={`sheet pal-sec${p.open ? ' open' : ''}`} aria-label="Settings" aria-hidden={!p.open} inert={!p.open}>
        <div className="row between">
          <h2>Settings</h2>
          <button ref={closeRef} type="button" className="x" aria-label="Close settings" onClick={p.onClose}><Icon name="x" /></button>
        </div>
        <Scroll style={{ flex: 1 }}>
          <div className="set-group">
            <h3>Startup</h3>
            <div className="set-row">
              <div className="t">
                <b>Launch at startup</b><span>Start quietly in the tray when you sign in to Windows.</span>
                {p.autostartError && <span style={{ fontWeight: 600, opacity: 1 }}>{p.autostartError}</span>}
              </div>
              <Toggle label="Launch at startup" checked={p.autostart} onChange={() => p.onToggleAutostart()} />
            </div>
            <div className="set-row">
              <div className="t"><b>Renderer GPU</b><span>The graphics adapter native effects run on. Changing it restarts the renderer.</span></div>
              <select className="field" aria-label="Renderer GPU" value={p.settings.preferredGPU} onChange={e => p.onSetting('preferredGPU', e.target.value)}>
                <option value="Automatic">Automatic</option>
                {p.gpus.filter(g => g !== 'Automatic').map(g => <option key={g} value={g}>{g}</option>)}
              </select>
            </div>
          </div>
          <div className="set-group" style={{ marginTop: 14 }}>
            <h3>Pause when</h3>
            {rule('pauseHidden', 'A window covers the desktop', 'A maximized window hides the wallpaper.')}
            {rule('pauseFullscreen', 'A full-screen app is open', 'Games and full-screen video.')}
            {rule('pauseBattery', 'On battery', 'Unplugged, or Battery Saver is on.')}
            {rule('pauseSessionLocked', 'Windows is locked', 'After Win + L.')}
          </div>
          <div className="set-group" style={{ marginTop: 14 }}>
            <h3>Recovery</h3>
            <div className="set-row">
              <div className="t"><b>Restore defaults</b><span>Resets the pause rules and restarts the renderer.</span></div>
              <button type="button" className="btn-line sm" onClick={p.onReset}>Reset</button>
            </div>
          </div>
        </Scroll>
        <div className="ver">Graffiti wall {p.version}</div>
      </aside>
    </>
  );
}
