import { DEFAULT_SERVER_URL, isPublicServer } from '../net/protocol';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Gauge,
  Info,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Trash2,
  UserRound,
  Volume2,
  X,
  Download,
  ShieldCheck,
  Link2,
} from 'lucide-react';
import { t } from '../i18n';
import { digitsOnly, formatDateTime, formatId, isValidId } from '../lib/format';
import { platform } from '../platform';
import { controller } from '../session/controller';
import { forgetPeer } from '../session/trust';
import { notify, setApp, toast, useApp } from '../store/app';
import type { AccessSettings, ApprovalMode, PasswordUse, Permissions, QualityPreset, Settings, Track } from '../net/protocol';
import type { AccountDevice, UserInfo } from '../net/api';
import { UpdateBar } from '../components/UpdateBar';
import { checkForUpdate } from '../session/updater';
import { refreshUsageNotice } from '../session/usageNotice';
import { Avatar, BrandMark, Field, Segmented, Switch } from '../components/ui';

type SectionId = 'general' | 'quality' | 'audio' | 'security' | 'devices' | 'account' | 'updates' | 'about';

const SECTIONS: { id: SectionId; icon: ReactNode }[] = [
  { id: 'general', icon: <SlidersHorizontal /> },
  { id: 'quality', icon: <Gauge /> },
  { id: 'audio', icon: <Volume2 /> },
  { id: 'security', icon: <Shield /> },
  { id: 'devices', icon: <ShieldCheck /> },
  { id: 'account', icon: <UserRound /> },
  { id: 'updates', icon: <Download /> },
  { id: 'about', icon: <Info /> },
];

function Row({ title, hint, children, stack }: { title: ReactNode; hint?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={`set-row${stack ? ' stack' : ''}`}>
      <div className="set-row-text">
        <div className="set-row-title">{title}</div>
        {hint && <div className="set-row-hint">{hint}</div>}
      </div>
      <div className="set-row-control">{children}</div>
    </div>
  );
}

function Section({ id, title, children }: { id: SectionId; title: string; children: ReactNode }) {
  return (
    <section className="card set-section" id={`set-${id}`} data-section={id}>
      <h2 className="set-section-title">{title}</h2>
      {children}
    </section>
  );
}

export function SettingsScreen() {
  const settings = useApp((s) => s.settings);
  const [active, setActive] = useState<SectionId>('general');
  const scrollRef = useRef<HTMLDivElement>(null);
  const update = (patch: Partial<Settings>) => void controller.updateSettings(patch);

  /** Durante a rolagem suave disparada pelo menu, o realce fica na seção clicada. */
  const lockUntil = useRef(0);

  useEffect(() => {
    const root = scrollRef.current?.closest('.content');
    if (!root) return;
    // O observer só entrega as seções que mudaram; guardamos o estado de todas.
    const visible = new Map<Element, boolean>();
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) visible.set(e.target, e.isIntersecting);
        if (Date.now() < lockUntil.current) return;
        const top = [...visible]
          .filter(([, v]) => v)
          .map(([el]) => el as HTMLElement)
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
        if (top) setActive(top.dataset.section as SectionId);
      },
      { root, rootMargin: '0px 0px -65% 0px' },
    );
    scrollRef.current?.querySelectorAll('[data-section]').forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, []);

  const go = (id: SectionId) => {
    setActive(id);
    lockUntil.current = Date.now() + 900;
    document.getElementById(`set-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="page settings" ref={scrollRef}>
      <nav className="set-nav" aria-label={t.settings.title}>
        {SECTIONS.map((s) => (
          <button key={s.id} className={`set-nav-item${active === s.id ? ' active' : ''}`} onClick={() => go(s.id)}>
            {s.icon}
            <span>{t.settings.sections[s.id]}</span>
          </button>
        ))}
      </nav>
      <div className="set-body">
        <GeneralSection settings={settings} update={update} />
        <Section id="quality" title={t.settings.sections.quality}>
          <Row title={t.settings.qualityPreset} hint={t.session.presetHints[settings.quality]} stack>
            <Segmented<QualityPreset>
              block
              value={settings.quality}
              onChange={(quality) => update({ quality })}
              options={(['auto', 'quality', 'balanced', 'speed'] as const).map((p) => ({ value: p, label: t.session.presets[p] }))}
            />
          </Row>
          <Row title={t.settings.fps}>
            <Segmented<number>
              value={settings.fps}
              onChange={(fps) => update({ fps })}
              options={[15, 30, 60].map((n) => ({ value: n, label: t.settings.fpsValue(n) }))}
            />
          </Row>
        </Section>
        <Section id="audio" title={t.settings.sections.audio}>
          <Row title={t.settings.audioEnabled} hint={t.settings.audioNote}>
            <Switch checked={false} disabled onChange={() => {}} label={t.settings.audioEnabled} />
          </Row>
        </Section>
        <SecuritySection settings={settings} update={update} />
        <DevicesSection settings={settings} update={update} />
        <AccountSection />
        <UpdatesSection settings={settings} update={update} />
        <Section id="about" title={t.settings.sections.about}>
          <div className="about">
            <BrandMark size={64} />
            <div>
              <div className="about-name">{t.app.name}</div>
              <div className="subtle">{t.app.tagline}</div>
            </div>
          </div>
          <Row title={t.settings.version}>
            <span className="tabular muted">{controller.version}</span>
          </Row>
          <Row title={t.settings.platform}>
            <span className="muted">
              {platform.kind === 'tauri' ? 'Desktop' : 'Web'} · {controller.osName || '—'}
            </span>
          </Row>
          <p className="about-text">{t.settings.aboutText}</p>
          <p className="about-text">{t.settings.privacy}</p>
        </Section>
      </div>
    </div>
  );
}

function GeneralSection({ settings, update }: { settings: Settings; update: (p: Partial<Settings>) => void }) {
  const [name, setName] = useState(settings.deviceName);
  const [server, setServer] = useState(settings.serverUrl);
  const [autostart, setAutostart] = useState(settings.launchOnStartup);
  const [searching, setSearching] = useState(false);
  useEffect(() => setServer(settings.serverUrl), [settings.serverUrl]);
  useEffect(() => {
    if (platform.canHost) platform.getAutostart().then(setAutostart).catch(() => {});
  }, []);
  const serverValid = useMemo(() => {
    try {
      const u = new URL(server);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, [server]);

  return (
    <Section id="general" title={t.settings.sections.general}>
      <Row title={t.settings.deviceName} hint={t.settings.deviceNameHint}>
        <input
          className="input"
          style={{ width: 240 }}
          value={name}
          placeholder={controller.deviceName}
          onChange={(e) => setName(e.target.value.slice(0, 64))}
          onBlur={() => name !== settings.deviceName && update({ deviceName: name.trim() })}
          data-testid="setting-device-name"
        />
      </Row>
      <Row title={t.settings.serverUrl} hint={t.settings.serverUrlHint} stack>
        <div className="inline-form">
          <input
            className={`input${serverValid ? '' : ' invalid'}`}
            value={server}
            onChange={(e) => setServer(e.target.value)}
            spellCheck={false}
            data-testid="setting-server-url"
          />
          <button
            className="btn btn-secondary"
            disabled={!serverValid || server === settings.serverUrl}
            onClick={() => {
              update({ serverUrl: server.trim().replace(/\/+$/, '') });
              toast('success', t.settings.saved);
            }}
            data-testid="setting-server-apply"
          >
            {t.settings.apply}
          </button>
          {isPublicServer(DEFAULT_SERVER_URL) && settings.serverUrl !== DEFAULT_SERVER_URL && (
            <button
              className="btn btn-secondary"
              onClick={() => {
                setServer(DEFAULT_SERVER_URL);
                update({ serverUrl: DEFAULT_SERVER_URL });
                toast('success', t.settings.saved, DEFAULT_SERVER_URL);
              }}
              data-testid="setting-server-public"
            >
              {t.settings.usePublicServer}
            </button>
          )}
          {platform.canHost && (
            <button
              className="btn btn-secondary"
              disabled={searching}
              onClick={async () => {
                setSearching(true);
                const found = await controller.discover();
                setSearching(false);
                if (!found.length) return toast('warning', t.settings.discoverNone);
                const chosen = found[0].publicUrl || found[0].url;
                setServer(chosen);
                update({ serverUrl: chosen });
                toast('success', t.status.serverFound, chosen);
              }}
              data-testid="setting-server-discover"
            >
              {searching ? t.settings.discovering : t.settings.discover}
            </button>
          )}
        </div>
      </Row>
      <Row title={t.settings.theme}>
        <Segmented<Settings['theme']>
          value={settings.theme}
          onChange={(theme) => update({ theme })}
          options={(['system', 'light', 'dark'] as const).map((v) => ({ value: v, label: t.settings.themes[v] }))}
          testId="setting-theme"
        />
      </Row>
      <Row title={t.settings.launchOnStartup} hint={platform.canHost ? t.settings.launchOnStartupHint : t.settings.desktopOnly}>
        <Switch
          checked={autostart}
          disabled={!platform.canHost}
          label={t.settings.launchOnStartup}
          onChange={async (v) => {
            try {
              await platform.setAutostart(v);
              setAutostart(v);
              update({ launchOnStartup: v });
            } catch (e) {
              notify('error', t.errors.generic, String(e));
            }
          }}
        />
      </Row>
      <Row title={t.settings.forceRelay} hint={t.settings.forceRelayHint}>
        <Switch
          checked={settings.forceRelay}
          label={t.settings.forceRelay}
          onChange={(forceRelay) => {
            update({ forceRelay });
            toast('success', t.settings.saved);
          }}
          testId="setting-force-relay"
        />
      </Row>
    </Section>
  );
}

function strength(pw: string): number {
  if (!pw) return 0;
  let s = 0;
  if (pw.length >= 8) s++;
  if (pw.length >= 12) s++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  return Math.min(4, Math.max(pw.length >= 8 ? 1 : 0, s - 1));
}

function SecuritySection({ settings, update }: { settings: Settings; update: (p: Partial<Settings>) => void }) {
  const a = settings.access;
  const canHost = platform.canHost;
  const setAccess = (p: Partial<AccessSettings>) => update({ access: { ...a, ...p } });
  const setPerm = (k: keyof Permissions, v: boolean) => update({ defaultPermissions: { ...settings.defaultPermissions, [k]: v } });
  const passwordsOn = a.approvalMode !== 'click';

  return (
    <Section id="security" title={t.settings.sections.security}>
      <Row
        title={
          <span className="row-title-icon">
            <ShieldCheck /> {t.settings.approval}
          </span>
        }
        hint={!canHost ? t.settings.desktopOnly : t.settings.approvalModeHints[a.approvalMode]}
        stack
      >
        <Segmented<ApprovalMode>
          block
          value={a.approvalMode}
          onChange={(approvalMode) => canHost && setAccess({ approvalMode })}
          testId="setting-approval-mode"
          options={(['both', 'password', 'click'] as const).map((v) => ({
            value: v,
            label: t.settings.approvalModes[v],
            title: t.settings.approvalModeHints[v],
          }))}
        />
      </Row>
      {canHost && passwordsOn && (
        <>
          <Row title={t.settings.passwordUse} stack>
            <Segmented<PasswordUse>
              block
              value={a.passwordUse}
              onChange={(passwordUse) => setAccess({ passwordUse })}
              testId="setting-password-use"
              options={(['both', 'temporary', 'permanent'] as const).map((v) => ({ value: v, label: t.settings.passwordUses[v] }))}
            />
          </Row>
          {a.passwordUse !== 'permanent' && (
            <>
              <Row title={t.settings.tempLength}>
                <Segmented<number>
                  value={a.tempLength}
                  onChange={(tempLength) => setAccess({ tempLength })}
                  testId="setting-temp-length"
                  options={[6, 8, 10, 12].map((n) => ({ value: n, label: String(n), title: t.settings.tempLengthValue(n) }))}
                />
              </Row>
              <Row title={t.settings.tempRotate} hint={t.settings.tempRotateHint}>
                <Switch checked={a.tempRotate} onChange={(tempRotate) => setAccess({ tempRotate })} label={t.settings.tempRotate} testId="setting-temp-rotate" />
              </Row>
            </>
          )}
          {a.passwordUse !== 'temporary' && <PermanentPassword settings={settings} />}
        </>
      )}
      <div className="set-divider" />
      <div className="set-group-label">{t.settings.defaultPerms}</div>
      <Row title={t.settings.permInput}>
        <Switch checked={settings.defaultPermissions.input} onChange={(v) => setPerm('input', v)} label={t.settings.permInput} />
      </Row>
      <Row title={t.settings.permFiles}>
        <Switch checked={settings.defaultPermissions.files} onChange={(v) => setPerm('files', v)} label={t.settings.permFiles} />
      </Row>
      <Row title={t.settings.permChat}>
        <Switch checked={settings.defaultPermissions.chat} onChange={(v) => setPerm('chat', v)} label={t.settings.permChat} />
      </Row>
      <TrackingRow />
      <div className="set-divider" />
      <Row title={t.settings.trustedKeys} hint={t.settings.trustedKeysHint} stack>
        <TrustedKeys settings={settings} />
      </Row>
    </Section>
  );
}

/** Senha permanente: o núcleo Rust guarda só o hash Argon2id (secrets.json); o texto nunca é persistido. */
function TrackingRow() {
  const tracking = useApp((s) => s.tracking);
  const sites = useApp((s) => s.trackingSites);
  if (tracking == null) return null;
  const change = async (what: Track['what'], on: boolean) => {
    await platform.usage!.track({ what, on }).catch((e) => toast('error', String(e)));
    await refreshUsageNotice();
  };
  return (
    <>
      <div className="set-divider" />
      <Row title={t.usage.setting} hint={`${t.usage.what} ${t.usage.whoSees}`}>
        <Switch checked={tracking} onChange={(on) => void change('usage', on)} label={t.usage.setting} testId="setting-tracking" />
      </Row>
      {tracking && (
        <Row title={t.sites.setting} hint={t.sites.what}>
          <Switch checked={sites} onChange={(on) => void change('sites', on)} label={t.sites.setting} testId="setting-sites" />
        </Row>
      )}
    </>
  );
}

function PermanentPassword({ settings }: { settings: Settings }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const has = settings.access.hasPermanentPassword;
  const s = strength(pw);
  const err =
    pw && pw.length < 8
      ? t.settings.passwordTooShort
      : pw && pw.trim() !== pw
        ? t.settings.passwordSpaces
        : pw2 && pw !== pw2
          ? t.settings.passwordMismatch
          : null;
  const refresh = async () => {
    const fresh = await platform.loadSettings();
    setApp((st) => ({ settings: { ...st.settings, access: { ...st.settings.access, hasPermanentPassword: fresh.access.hasPermanentPassword } } }));
  };
  const savePw = async () => {
    if (err || pw.length < 8 || pw !== pw2) return;
    setBusy(true);
    try {
      await platform.setPermanentPassword(pw);
      await refresh();
      setPw('');
      setPw2('');
      setEditing(false);
      toast('success', t.settings.passwordSaved);
    } catch (e) {
      notify('error', t.errors.generic, String(e));
    } finally {
      setBusy(false);
    }
  };
  const removePw = async () => {
    setBusy(true);
    try {
      await platform.clearPermanentPassword();
      await refresh();
      toast('info', t.settings.passwordRemoved);
    } catch (e) {
      notify('error', t.errors.generic, String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      title={
        <span className="row-title-icon">
          <KeyRound /> {t.settings.permanentPassword}
        </span>
      }
      hint={t.settings.permanentPasswordHint}
      stack
    >
      <div className="pw-box">
        <div className="pw-status">
          <span className={`badge ${has ? 'success' : ''}`} data-testid="permanent-password-status">
            {has ? t.settings.passwordSet : t.settings.passwordNotSet}
          </span>
          <span style={{ flex: 1 }} />
          {!editing && (
            <button className="btn btn-secondary btn-sm" onClick={() => setEditing(true)} data-testid="permanent-password-edit">
              {has ? t.settings.changePassword : t.settings.setPassword}
            </button>
          )}
          {!editing && has && (
            <button className="btn btn-danger-soft btn-sm" onClick={removePw} disabled={busy}>
              {t.settings.removePassword}
            </button>
          )}
        </div>
        {editing && (
          <div className="pw-form">
            <Field label={t.settings.newPassword}>
              <input
                className="input"
                type="password"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                autoComplete="new-password"
                data-testid="permanent-password-new"
              />
            </Field>
            <div className={`strength s${s}`}>
              {[0, 1, 2, 3].map((i) => (
                <span key={i} className={i < s ? 'on' : ''} />
              ))}
              <em>{pw ? t.settings.strength[s] : ''}</em>
            </div>
            <Field label={t.settings.confirmPassword} error={err}>
              <input
                className="input"
                type="password"
                value={pw2}
                onChange={(e) => setPw2(e.target.value)}
                autoComplete="new-password"
                data-testid="permanent-password-confirm"
              />
            </Field>
            <div className="pw-actions">
              <button className="btn btn-ghost" onClick={() => (setEditing(false), setPw(''), setPw2(''))}>
                {t.common.cancel}
              </button>
              <button
                className="btn btn-primary"
                onClick={savePw}
                disabled={busy || !!err || pw.length < 8 || pw !== pw2}
                data-testid="permanent-password-save"
              >
                {t.common.save}
              </button>
            </div>
          </div>
        )}
      </div>
    </Row>
  );
}

function TrustedKeys({ settings }: { settings: Settings }) {
  const entries = Object.entries(settings.trustedKeys);
  if (entries.length === 0) return <div className="subtle small">{t.settings.noTrusted}</div>;
  return (
    <div className="key-list">
      {entries.map(([id, k]) => (
        <div className="key-item" key={id}>
          <Avatar seed={id} />
          <div className="key-info">
            <div className="recent-name">{k.name || formatId(id)}</div>
            <div className="recent-meta">
              <span className="tabular">{formatId(id)}</span> · <span className="mono">{k.fingerprint}</span>
            </div>
            {k.firstSeen && <div className="recent-meta">{formatDateTime(k.firstSeen)}</div>}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => void forgetPeer(id)}>
            {t.settings.forget}
          </button>
        </div>
      ))}
    </div>
  );
}

function DevicesSection({ settings, update }: { settings: Settings; update: (p: Partial<Settings>) => void }) {
  const [id, setId] = useState('');
  const ids = settings.access.allowedDeviceIds;
  const valid = isValidId(id);
  const add = () => {
    const d = digitsOnly(id);
    if (!valid || ids.includes(d)) return;
    update({ access: { ...settings.access, allowedDeviceIds: [...ids, d] } });
    setId('');
  };
  return (
    <Section id="devices" title={t.settings.sections.devices}>
      <Row title={t.settings.allowedIds} hint={t.settings.allowedIdsHint} stack>
        <div className="inline-form">
          <input
            className="input tabular"
            placeholder="000 000 000"
            value={formatId(id)}
            onChange={(e) => setId(digitsOnly(e.target.value).slice(0, 9))}
            onKeyDown={(e) => e.key === 'Enter' && add()}
            disabled={!platform.canHost}
          />
          <button className="btn btn-secondary" onClick={add} disabled={!valid || !platform.canHost}>
            <Plus /> {t.settings.addId}
          </button>
        </div>
        {ids.length > 0 && (
          <div className="chips">
            {ids.map((d) => (
              <span className="chip tabular" key={d}>
                {formatId(d)}
                <button
                  aria-label={`Remover ${d}`}
                  onClick={() => update({ access: { ...settings.access, allowedDeviceIds: ids.filter((x) => x !== d) } })}
                >
                  <X />
                </button>
              </span>
            ))}
          </div>
        )}
      </Row>
    </Section>
  );
}

const USER_TOKEN_KEY = 'breakdesk.userToken.v1';

function AccountSection() {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<AccountDevice[] | null>(null);
  const deviceId = useApp((s) => s.deviceId);

  const refreshDevices = async () => {
    try {
      setDevices((await controller.api.accountDevices()).devices);
    } catch {
      setDevices([]);
    }
  };

  useEffect(() => {
    const tok = localStorage.getItem(USER_TOKEN_KEY);
    if (!tok) return;
    controller.api.userToken = tok;
    controller.api
      .me()
      .then((r) => {
        setUser(r.user);
        void refreshDevices();
      })
      .catch(() => {
        localStorage.removeItem(USER_TOKEN_KEY);
        controller.api.userToken = null;
      });
  }, []);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r =
        mode === 'login'
          ? await controller.api.login(email.trim(), password)
          : await controller.api.registerUser(email.trim(), password, displayName.trim() || email.split('@')[0]);
      localStorage.setItem(USER_TOKEN_KEY, r.token);
      setUser(r.user);
      setPassword('');
      void refreshDevices();
    } catch (e) {
      const msg = (e as Error).message;
      setError((e as { status?: number }).status === 429 ? t.errors.RATE_LIMITED : msg || t.errors.generic);
    } finally {
      setBusy(false);
    }
  };

  const logout = () => {
    localStorage.removeItem(USER_TOKEN_KEY);
    controller.api.userToken = null;
    setUser(null);
    setDevices(null);
  };

  const linked = devices?.some((d) => d.deviceId === deviceId);

  return (
    <Section id="account" title={t.settings.sections.account}>
      {!user ? (
        <>
          <p className="set-row-hint" style={{ marginBottom: 14 }}>
            {t.settings.accountHint}
          </p>
          <div className="account-form">
            {mode === 'register' && (
              <Field label={t.settings.displayName}>
                <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </Field>
            )}
            <Field label={t.settings.email}>
              <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
            </Field>
            <Field label={t.settings.password} error={error}>
              <input
                className="input"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                onKeyDown={(e) => e.key === 'Enter' && void submit()}
              />
            </Field>
            <div className="pw-actions">
              <button className="btn btn-ghost" onClick={() => setMode(mode === 'login' ? 'register' : 'login')}>
                {mode === 'login' ? t.settings.noAccount : t.settings.haveAccount}
              </button>
              <button className="btn btn-primary" onClick={() => void submit()} disabled={busy || !email || password.length < (mode === 'register' ? 10 : 1)}>
                {mode === 'login' ? t.settings.login : t.settings.register}
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="account-user">
            <span className="avatar" style={{ background: 'var(--brand-grad)' }}>
              {(user.displayName || user.email).slice(0, 1).toUpperCase()}
            </span>
            <div style={{ flex: 1 }}>
              <div className="recent-name">{user.displayName}</div>
              <div className="recent-meta">{user.email}</div>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={logout}>
              <LogOut /> {t.settings.logout}
            </button>
          </div>
          <Row title={t.settings.linkDevice} hint={linked ? t.settings.linked : undefined}>
            <button
              className="btn btn-secondary btn-sm"
              disabled={!!linked || !deviceId}
              onClick={async () => {
                try {
                  await controller.api.linkDevice();
                  toast('success', t.settings.linked);
                  void refreshDevices();
                } catch (e) {
                  notify('error', t.errors.generic, (e as Error).message);
                }
              }}
            >
              <Link2 /> {linked ? t.settings.linked : t.settings.linkDevice}
            </button>
          </Row>
          <div className="set-group-label">{t.settings.myDevices}</div>
          <div className="key-list">
            {(devices ?? []).map((d) => (
              <div className="key-item" key={d.deviceId}>
                <Avatar seed={d.deviceId} os={d.os} />
                <div className="key-info">
                  <div className="recent-name">
                    {d.name} {d.deviceId === deviceId && <span className="badge brand">{t.common.you}</span>}
                  </div>
                  <div className="recent-meta tabular">
                    {formatId(d.deviceId)} · {d.online ? t.status.online : t.status.offline}
                  </div>
                </div>
                <button
                  className="icon-btn sm"
                  title={t.settings.unlink}
                  aria-label={t.settings.unlink}
                  onClick={async () => {
                    await controller.api.unlinkDevice(d.deviceId).catch(() => {});
                    void refreshDevices();
                  }}
                >
                  <Trash2 />
                </button>
              </div>
            ))}
            {devices && devices.length === 0 && <div className="subtle small">—</div>}
          </div>
        </>
      )}
    </Section>
  );
}

function UpdatesSection({ settings, update }: { settings: Settings; update: (p: Partial<Settings>) => void }) {
  const [checking, setChecking] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const pending = useApp((x) => x.update);
  const check = async () => {
    if (platform.kind === 'web') return setMsg(t.settings.desktopOnly);
    setChecking(true);
    setMsg(null);
    try {
      if (!(await checkForUpdate())) setMsg(t.settings.upToDate);
    } catch {
      setMsg(t.settings.updaterUnavailable);
    }
    setChecking(false);
  };
  return (
    <Section id="updates" title={t.settings.sections.updates}>
      <Row title={t.settings.autoUpdate} hint={t.settings.autoUpdateHint}>
        <Switch checked={settings.autoUpdate} onChange={(autoUpdate) => update({ autoUpdate })} label={t.settings.autoUpdate} />
      </Row>
      <Row title={t.settings.checkUpdates} hint={(pending ? null : msg) ?? undefined}>
        <button className="btn btn-secondary btn-sm" onClick={() => void check()} disabled={checking || !!pending} data-testid="check-updates">
          <RefreshCw className={checking ? 'spin' : ''} /> {t.settings.checkUpdates}
        </button>
      </Row>
      <UpdateBar />
    </Section>
  );
}

