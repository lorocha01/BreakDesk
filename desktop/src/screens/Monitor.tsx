import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, Loader2, Maximize2, Plus, RotateCw, WifiOff, X } from 'lucide-react';
import { t } from '../i18n';
import { digitsOnly, formatClock, formatId, isValidId } from '../lib/format';
import { controller } from '../session/controller';
import { setApp, useApp, type ViewerState, type WallSlot } from '../store/app';
import { Avatar, QualityBars, Segmented, useNow } from '../components/ui';
import { AuthOverlay } from './SessionView';
import { ReportView } from './Report';
import { UsageView } from './Usage';

const { wall } = controller;

export function MonitorScreen() {
  const slots = useApp((s) => s.wall);
  const online = useApp((s) => s.conn === 'online');
  const tab = useApp((s) => s.monitorTab);
  const used = slots.filter((s) => s !== null);
  const live = used.filter((s) => s.view?.status === 'streaming').length;
  const stopped = used.some((s) => s.status === 'idle' || s.status === 'waiting');
  return (
    <div className="wall">
      <div className="wall-head">
        <Segmented
          value={tab}
          onChange={(monitorTab) => setApp({ monitorTab })}
          testId="monitor-tab"
          options={[
            { value: 'screens', label: t.monitor.screens },
            { value: 'usage', label: t.monitor.usage },
            { value: 'report', label: t.monitor.report },
          ]}
        />
        <span className="wall-count tabular" data-testid="wall-count">
          {used.length ? t.monitor.count(live, used.length) : t.monitor.none}
        </span>
        {stopped && (
          <button className="btn btn-secondary btn-sm" onClick={() => wall.connectAll()} disabled={!online} data-testid="wall-connect-all">
            {t.monitor.connectAll}
          </button>
        )}
      </div>
      {tab === 'usage' ? (
        <UsageView />
      ) : tab === 'report' ? (
        <ReportView />
      ) : (
        <div className="wall-grid">
          {slots.map((slot, i) => (slot ? <Tile key={i} index={i} slot={slot} /> : <EmptyTile key={i} index={i} />))}
        </div>
      )}
    </div>
  );
}

function Tile({ index, slot }: { index: number; slot: WallSlot }) {
  const view = slot.view;
  const streaming = view?.status === 'streaming';
  const name = view?.hostName || slot.name || formatId(slot.deviceId);
  return (
    <section className={`tile${streaming ? ' live' : ''}`} aria-label={name} data-testid={`tile-${index}`} data-state={view?.status ?? slot.status}>
      <header className="tile-head">
        <span className={`tile-dot ${streaming ? 'on' : slot.status}`} aria-hidden />
        <strong className="tile-name">{name}</strong>
        <span className="tile-os">{slot.os}</span>
        {streaming && <LiveInfo view={view} />}
        {streaming && (
          <button className="icon-btn sm" onClick={() => wall.expand(index)} title={t.monitor.expand} aria-label={`${t.monitor.expand}: ${name}`}>
            <Maximize2 />
          </button>
        )}
        <button className="icon-btn sm" onClick={() => wall.remove(index)} title={t.monitor.remove} aria-label={`${t.monitor.remove}: ${name}`} data-testid={`tile-remove-${index}`}>
          <X />
        </button>
      </header>
      <div className="tile-screen">{view ? <TileScreen index={index} view={view} name={name} /> : <TileIdle index={index} slot={slot} />}</div>
    </section>
  );
}

function LiveInfo({ view }: { view: ViewerState }) {
  const now = useNow();
  const rtt = view.stats.rttMs ?? view.stats.pingMs;
  return (
    <span className="tile-info tabular">
      <QualityBars level={view.stats.level} title={rtt != null ? `${rtt} ms` : undefined} />
      {formatClock((now - view.startedAt) / 1000)}
    </span>
  );
}

function TileScreen({ index, view, name }: { index: number; view: ViewerState; name: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [hasFrame, setHasFrame] = useState(false);

  useEffect(() => {
    const v = video.current!;
    if (v.srcObject !== view.stream) {
      v.srcObject = view.stream;
      setHasFrame(false);
    }
    if (view.stream) void v.play().catch(() => {});
  }, [view.stream]);

  // O outro computador manda a imagem já no tamanho do quadro.
  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      wall.setViewport(index, el.clientWidth * dpr, el.clientHeight * dpr);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [index, view.sessionId]);

  const streaming = view.status === 'streaming';
  return (
    <div ref={ref} className="tile-video">
      <video ref={video} className={`remote-video${hasFrame ? ' ready' : ''}`} autoPlay playsInline muted disablePictureInPicture onLoadedData={() => setHasFrame(true)} data-testid={`tile-video-${index}`} />
      {streaming ? (
        <button className="tile-open" onClick={() => wall.expand(index)} aria-label={`${t.monitor.expand}: ${name}`} data-testid={`tile-open-${index}`}>
          {!hasFrame && <Loader2 className="spin" />}
          <span className="tile-open-label">{t.monitor.expand}</span>
        </button>
      ) : view.status === 'auth' ? (
        <AuthOverlay viewer={view} authenticate={(pw) => wall.authenticate(index, pw)} compact />
      ) : (
        <TileMessage icon={view.status === 'reconnecting' ? <WifiOff /> : <Loader2 className="spin" />} title={view.status === 'reconnecting' ? t.session.reconnecting : t.session.connecting} />
      )}
      {streaming && view.peerOffline && (
        <div className="stage-banner">
          <WifiOff size={14} /> {t.session.peerOffline}
        </div>
      )}
      {streaming && view.loginScreen && <div className="stage-banner neutral">{t.session.loginScreen}</div>}
    </div>
  );
}

function TileMessage({ icon, title, hint, children }: { icon: ReactNode; title: string; hint?: string | null; children?: ReactNode }) {
  return (
    <div className="tile-msg">
      <span className="tile-msg-icon">{icon}</span>
      <strong>{title}</strong>
      {hint && <p>{hint}</p>}
      {children}
    </div>
  );
}

function TileIdle({ index, slot }: { index: number; slot: WallSlot }) {
  const online = useApp((s) => s.conn === 'online');
  const id = formatId(slot.deviceId);
  if (slot.status === 'sending' || slot.status === 'pending')
    return (
      <TileMessage icon={<Loader2 className="spin" />} title={t.outgoing.waiting} hint={t.monitor.waitingAccept}>
        <button className="btn btn-ghost btn-sm" onClick={() => wall.disconnect(index)}>
          {t.common.cancel}
        </button>
      </TileMessage>
    );
  if (slot.status === 'waiting')
    return (
      <TileMessage icon={<Loader2 className="spin" />} title={slot.error ?? t.session.reconnecting} hint={t.monitor.retrying}>
        <button className="btn btn-ghost btn-sm" onClick={() => wall.disconnect(index)}>
          {t.monitor.stop}
        </button>
      </TileMessage>
    );
  const failed = slot.status === 'error';
  return (
    <TileMessage icon={failed ? <WifiOff /> : <Avatar seed={slot.deviceId} os={slot.os} />} title={failed ? (slot.error ?? t.outgoing.failed) : t.monitor.disconnected} hint={`ID ${id}`}>
      <button className="btn btn-primary btn-sm" onClick={() => wall.connect(index)} disabled={!online} data-testid={`tile-connect-${index}`}>
        {failed && <RotateCw />}
        {failed ? t.outgoing.tryAgain : t.home.connect}
      </button>
    </TileMessage>
  );
}

function EmptyTile({ index }: { index: number }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  const ownId = useApp((s) => s.deviceId);
  const online = useApp((s) => s.conn === 'online');
  const slots = useApp((s) => s.wall);
  const recents = useApp((s) => s.recents);
  const onWall = (deviceId: string) => slots.some((s) => s?.deviceId === deviceId);
  const known = recents.filter((r) => !onWall(r.deviceId) && r.deviceId !== ownId).slice(0, 3);
  const error = id === ownId ? t.errors.SELF : onWall(id) ? t.monitor.already : touched && !isValidId(id) ? t.home.invalidId : null;

  if (!open)
    return (
      <button className="tile tile-empty" onClick={() => setOpen(true)} data-testid={`tile-add-${index}`}>
        <Plus />
        {t.monitor.add}
      </button>
    );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (isValidId(id) && id !== ownId && !onWall(id)) wall.add(index, id, password);
  };
  return (
    <form className="tile tile-form" onSubmit={submit} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)} noValidate>
      <header className="tile-head">
        <strong className="tile-name">{t.monitor.add}</strong>
        <button type="button" className="icon-btn sm" onClick={() => setOpen(false)} aria-label={t.common.close}>
          <X />
        </button>
      </header>
      <div className="tile-fields">
        <input
          className={`input${error ? ' invalid' : ''}`}
          inputMode="numeric"
          autoComplete="off"
          autoFocus
          placeholder={t.home.remotePlaceholder}
          aria-label={t.home.remoteTitle}
          value={formatId(id)}
          onChange={(e) => setId(digitsOnly(e.target.value).slice(0, 9))}
          data-testid={`tile-id-${index}`}
        />
        <div className="input-group">
          <KeyRound />
          <input
            className="input"
            type="password"
            autoComplete="off"
            placeholder={t.monitor.passwordOptional}
            aria-label={t.monitor.passwordOptional}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            data-testid={`tile-password-${index}`}
          />
        </div>
        {error ? (
          <div className="field-error">{error}</div>
        ) : known.length > 0 && !id ? (
          <div className="tile-known">
            {known.map((r) => (
              <button type="button" key={r.deviceId} onClick={() => setId(r.deviceId)} title={formatId(r.deviceId)}>
                {r.alias || r.name || formatId(r.deviceId)}
              </button>
            ))}
          </div>
        ) : (
          <div className="field-hint">{t.monitor.passwordHint}</div>
        )}
        <button className="btn btn-gradient" type="submit" disabled={!online} data-testid={`tile-submit-${index}`}>
          {t.monitor.start}
        </button>
      </div>
    </form>
  );
}
