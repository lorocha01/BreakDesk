import { ArrowUpCircle } from 'lucide-react';
import { t } from '../i18n';
import { useApp } from '../store/app';
import { installUpdate } from '../session/updater';

/** Barra no topo quando há versão nova. Durante o download, mostra o andamento na borda. */
export function UpdateBar() {
  const u = useApp((s) => s.update);
  if (!u) return null;
  const loading = u.phase === 'downloading';
  return (
    <div className={`update-bar ${u.phase}`} role="status" data-testid="update-bar" data-phase={u.phase}>
      <ArrowUpCircle />
      <div>
        <strong>{loading ? t.update.downloading(u.version) : u.phase === 'ready' ? t.update.ready(u.version) : t.update.installing}</strong>
        <span>{loading ? `${Math.round(u.progress * 100)}%` : u.phase === 'ready' ? u.notes?.split('\n')[0] || t.update.readyHint : t.update.installingHint}</span>
      </div>
      {u.phase === 'ready' && (
        <button className="btn btn-primary btn-sm" onClick={() => void installUpdate()} data-testid="update-install">
          {t.update.action}
        </button>
      )}
      <span className="update-progress" style={{ transform: `scaleX(${u.progress})` }} aria-hidden />
    </div>
  );
}
