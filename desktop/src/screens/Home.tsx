import { useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Fingerprint,
  KeyRound,
  Monitor,
  MoreHorizontal,
  Pencil,
  ShieldCheck,
  Star,
  Trash2,
  UserCheck,
  Info,
  Clock,
  Eye,
  EyeOff,
  RefreshCw,
} from 'lucide-react';
import { t } from '../i18n';
import { formatId, formatRelative, isValidId, digitsOnly } from '../lib/format';
import { platform } from '../platform';
import { controller } from '../session/controller';
import { removeRecent, setApp, toast, updateRecent, useApp, type RecentDevice } from '../store/app';
import { Avatar, EmptyState, Skeleton, usePopover } from '../components/ui';
import { LinkStage } from '../components/LinkStage';
import { RollingDigits } from '../components/RollingDigits';
import { HostingCard } from './HostingCard';

export function Home() {
  const host = useApp((s) => s.host);
  const conn = useApp((s) => s.conn);
  const latency = useApp((s) => s.latency);
  const [target, setTarget] = useState('');
  return (
    <div className="page home">
      <section className="deck">
        <LinkStage
          conn={conn}
          digits={target.length}
          beat={latency}
          from={controller.deviceName}
          to={target ? <span className="tabular">{formatId(target)}</span> : t.home.otherComputer}
        />
        <div className="deck-cols">
          <IdCard />
          <ConnectCard value={target} setValue={setTarget} />
        </div>
      </section>
      {host && <HostingCard />}
      <RecentCard />
    </div>
  );
}

function IdCard() {
  const deviceId = useApp((s) => s.deviceId);
  const identity = useApp((s) => s.identity);
  const access = useApp((s) => s.settings.access);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!deviceId) return;
    await platform.copyText(deviceId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <div className="id-card" role="group" aria-labelledby="id-card-title">
      <div className="id-card-top">
        <h2 className="card-title" id="id-card-title">
          {t.home.thisComputer}
        </h2>
        {platform.canHost ? (
          <span className="badge success" title={t.settings.approvalModeHints[access.approvalMode]}>
            <ShieldCheck /> {t.home.approvalBadge[access.approvalMode]}
          </span>
        ) : (
          <span className="badge brand">{t.home.webBadge}</span>
        )}
      </div>
      <div className="id-label">{t.home.yourId}</div>
      <div className="id-row">
        {deviceId ? (
          <span className="id-value tabular" data-testid="own-id" data-id={deviceId}>
            <RollingDigits value={formatId(deviceId)} />
          </span>
        ) : (
          <span className="id-value placeholder" data-testid="own-id-pending">
            <Skeleton w={260} h={40} r={10} />
          </span>
        )}
        <button
          className={`btn btn-secondary copy-btn${copied ? ' copied' : ''}`}
          onClick={copy}
          disabled={!deviceId}
          data-testid="copy-id"
          aria-label={t.home.copy}
        >
          {copied ? <Check /> : <Copy />}
          {copied ? t.home.copied : t.home.copy}
        </button>
      </div>
      {platform.canHost && <TempPasswordRow />}
      <p className="id-hint">{platform.canHost ? t.home.idHint : t.home.hostingNotSupported}</p>
      <div className="id-meta">
        <span title={t.home.fingerprint}>
          <Fingerprint />
          <span className="mono" data-testid="own-fingerprint">
            {identity?.fingerprint ?? '····:····:····:····'}
          </span>
        </span>
      </div>
    </div>
  );
}

/** Senha temporária: gerada no núcleo Rust (CSPRNG), mantida só em memória e nunca enviada ao servidor. */
function TempPasswordRow() {
  const password = useApp((s) => s.tempPassword);
  const access = useApp((s) => s.settings.access);
  const [visible, setVisible] = useState(true);
  const [copied, setCopied] = useState(false);
  const [spin, setSpin] = useState(false);

  if (access.approvalMode === 'click') {
    return (
      <div className="pw-row pw-row-note" data-testid="temp-password-off">
        <UserCheck />
        <span>{t.home.approvalClickOnly}</span>
      </div>
    );
  }
  if (!password) {
    return (
      <div className="pw-row pw-row-note" data-testid="temp-password-off">
        <KeyRound />
        <span>{access.passwordUse === 'permanent' ? t.home.permanentOnly : t.home.tempDisabled}</span>
      </div>
    );
  }
  const copy = async () => {
    await platform.copyText(password);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  const renew = async () => {
    setSpin(true);
    try {
      setApp({ tempPassword: await platform.renewTempPassword() });
      toast('success', t.home.passwordRenewed);
    } finally {
      setTimeout(() => setSpin(false), 500);
    }
  };
  return (
    <div className="pw-block">
      <div className="id-label">{t.home.tempPassword}</div>
      <div className="pw-row">
        <span
          className={`pw-value mono${visible ? '' : ' masked'}`}
          data-testid="temp-password"
          data-password={password}
          aria-label={t.home.tempPassword}
        >
          {[...(visible ? password : '•'.repeat(password.length))].map((c, i) => (
            <span key={`${password}${visible}${i}`} className="pw-char" style={{ animationDelay: `${i * 28}ms` }}>
              {c}
            </span>
          ))}
        </span>
        <div className="pw-actions">
          <button
            className="icon-btn"
            onClick={() => setVisible((v) => !v)}
            title={visible ? t.home.hidePassword : t.home.showPassword}
            aria-label={visible ? t.home.hidePassword : t.home.showPassword}
          >
            {visible ? <EyeOff /> : <Eye />}
          </button>
          <button className="icon-btn" onClick={renew} title={t.home.renewPassword} aria-label={t.home.renewPassword} data-testid="renew-password">
            <RefreshCw className={spin ? 'spin-once' : ''} />
          </button>
          <button
            className={`btn btn-secondary copy-btn${copied ? ' copied' : ''}`}
            onClick={copy}
            data-testid="copy-password"
            aria-label={t.home.copyPassword}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? t.home.copied : t.home.copyPassword}
          </button>
        </div>
      </div>
      {access.tempRotate && <div className="field-hint">{t.home.tempRotateHint}</div>}
    </div>
  );
}

function ConnectCard({ value, setValue }: { value: string; setValue: (v: string) => void }) {
  const [touched, setTouched] = useState(false);
  const conn = useApp((s) => s.conn);
  const busy = useApp((s) => !!s.outgoing || !!s.viewer);
  const ownId = useApp((s) => s.deviceId);
  const inputRef = useRef<HTMLInputElement>(null);
  const valid = isValidId(value);
  const isSelf = valid && digitsOnly(value) === ownId;
  const error = touched && value.length > 0 && !valid ? t.home.invalidId : isSelf ? t.errors.SELF : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!valid || isSelf) {
      inputRef.current?.focus();
      return;
    }
    controller.connect(value);
  };

  return (
    <div className="connect-card" role="group" aria-labelledby="connect-title">
      <div className="card-head" style={{ marginBottom: 6 }}>
        <div>
          <h2 className="card-title" id="connect-title">
            {t.home.remoteTitle}
          </h2>
          <p className="card-sub">{t.home.remoteHint}</p>
        </div>
      </div>
      <form onSubmit={submit} className="connect-form" noValidate>
        <div className="input-group big-input">
          <Monitor />
          <input
            ref={inputRef}
            className={`input${error ? ' invalid' : ''}`}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            placeholder={t.home.remotePlaceholder}
            value={formatId(value)}
            onChange={(e) => setValue(digitsOnly(e.target.value).slice(0, 9))}
            onBlur={() => setTouched(true)}
            aria-invalid={!!error}
            aria-label={t.home.remoteTitle}
            data-testid="remote-id-input"
          />
        </div>
        <div className="field-error-slot">{error && <div className="field-error">{error}</div>}</div>
        <p className="field-hint connect-hint">
          <KeyRound size={13} />
          {t.home.connectHint}
        </p>
        <button
          type="submit"
          className={`btn btn-gradient btn-lg btn-block connect-btn${valid && !isSelf ? ' armed' : ''}`}
          disabled={busy || conn !== 'online'}
          data-testid="connect-button"
        >
          {t.home.connect}
          <ArrowRight />
        </button>
        {conn !== 'online' && (
          <p className="field-hint center">
            <Info size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
            {t.errors.notConnected}
          </p>
        )}
      </form>
    </div>
  );
}

function RecentCard() {
  const recents = useApp((s) => s.recents);
  const sorted = useMemo(
    () => [...recents].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || b.lastAt - a.lastAt),
    [recents],
  );
  return (
    <section className="card card-pad recent-card" aria-labelledby="recent-title">
      <div className="card-head">
        <div>
          <h2 className="card-title" id="recent-title">
            {t.home.recent}
          </h2>
        </div>
        {sorted.length > 0 && <span className="subtle tabular">{sorted.length}</span>}
      </div>
      {sorted.length === 0 ? (
        <EmptyState icon={<Clock />} title={t.home.recentEmpty} hint={t.home.recentEmptyHint} />
      ) : (
        <div className="recent-grid" data-testid="recent-list">
          {sorted.map((r) => (
            <RecentTile key={r.deviceId} r={r} />
          ))}
        </div>
      )}
    </section>
  );
}

function RecentTile({ r }: { r: RecentDevice }) {
  const { open, setOpen, ref } = usePopover();
  const busy = useApp((s) => !!s.outgoing || !!s.viewer || s.conn !== 'online');
  const name = r.alias || r.name || formatId(r.deviceId);
  const rename = () => {
    setOpen(false);
    const alias = window.prompt(t.home.rename, r.alias || r.name || '');
    if (alias != null) updateRecent(r.deviceId, { alias: alias.trim() || undefined });
  };
  return (
    <div className="recent-tile" data-testid={`recent-${r.deviceId}`}>
      <Avatar seed={r.deviceId} os={r.os} />
      <div className="recent-info">
        <div className="recent-name">
          {name}
          {r.favorite && <Star className="fav-star" />}
        </div>
        <div className="recent-meta tabular">
          {formatId(r.deviceId)} · {formatRelative(r.lastAt)}
        </div>
      </div>
      <div className="recent-actions pop-anchor" ref={ref}>
        <button className="icon-btn sm" aria-label="Mais opções" onClick={() => setOpen(!open)}>
          <MoreHorizontal />
        </button>
        <button
          className="connect-mini"
          disabled={busy}
          onClick={() => controller.connect(r.deviceId)}
          title={t.home.connect}
          aria-label={`${t.home.connect} ${name}`}
        >
          <ArrowRight />
        </button>
        {open && (
          <div className="popover" style={{ right: 0, top: 36 }}>
            <button className="menu-item" onClick={rename}>
              <Pencil /> {t.home.rename}
            </button>
            <button
              className="menu-item"
              onClick={() => {
                updateRecent(r.deviceId, { favorite: !r.favorite });
                setOpen(false);
              }}
            >
              <Star /> {r.favorite ? t.home.unfavorite : t.home.favorite}
            </button>
            <button
              className="menu-item"
              onClick={() => {
                void platform.copyText(r.deviceId);
                toast('success', t.home.copied);
                setOpen(false);
              }}
            >
              <Copy /> {t.common.copy} ID
            </button>
            <div className="menu-sep" />
            <button
              className="menu-item"
              onClick={() => {
                removeRecent(r.deviceId);
                setOpen(false);
              }}
            >
              <Trash2 /> {t.home.remove}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
