import { useCallback, useEffect, useRef, useState } from 'react';
import { Ban, X } from 'lucide-react';
import { t } from '../i18n';
import { formatId } from '../lib/format';
import { toBlock } from '../lib/sites';
import type { BlockChange } from '../net/protocol';
import { platform } from '../platform';
import { controller } from '../session/controller';
import type { BlockedAnswer } from '../session/viewer';
import type { Source } from '../session/usageSource';
import { toast, useApp } from '../store/app';

export interface Blocking {
  answer: BlockedAnswer | null;
  /** null: aqui a lista não muda (este computador, versão antiga, sem resposta). */
  change: ((what: 'block' | 'allow', site: string) => Promise<void>) | null;
  busy: boolean;
  /** Quantos computadores estão conectados, e se a mudança vale em todos. */
  connected: number;
  everywhere: boolean;
  setEverywhere: (on: boolean) => void;
}

export function useBlocking(source: Source): Blocking {
  const slots = useApp((s) => s.wall);
  const live = slots.flatMap((s, i) => (s?.view?.status === 'streaming' ? [{ i, name: s.name || formatId(s.deviceId) }] : []));
  const [answer, setAnswer] = useState<BlockedAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [everywhere, setEverywhere] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const list = source === 'here' ? platform.usage!.blocked().catch(() => 'unavailable' as const) : controller.wall.blockedSites(source);
    void list.then((a) => alive.current && setAnswer(a));
    return () => {
      alive.current = false;
    };
  }, [source]);

  const change = useCallback(
    async (what: 'block' | 'allow', site: string) => {
      if (source === 'here') return;
      setBusy(true);
      const change: BlockChange = { [what]: [site] };
      const targets = everywhere && live.length > 1 ? live : live.filter((l) => l.i === source);
      const answers = await Promise.all(targets.map(async (l) => ({ ...l, a: await controller.wall.blockedSites(l.i, change) })));
      const failed = answers.flatMap(({ name, a }) => (typeof a === 'string' ? [`${name} (${t.blocked.reasons[a]})`] : []));
      const done = answers.length - failed.length;
      if (done > 0) toast('success', what === 'block' ? t.blocked.blockedNow(site) : t.blocked.allowedNow(site), t.blocked.where(done));
      if (failed.length) toast('error', t.blocked.failed(failed.join(', ')));
      if (!alive.current) return;
      setBusy(false);
      const mine = answers.find((l) => l.i === source)?.a;
      // Uma falha passageira não apaga a lista que já está na tela.
      if (Array.isArray(mine)) setAnswer(mine);
    },
    [source, everywhere, live],
  );

  return { answer, change: source !== 'here' && Array.isArray(answer) ? change : null, busy, connected: live.length, everywhere, setEverywhere };
}

export function BlockedCard({ blocking }: { blocking: Blocking }) {
  const { answer, change, busy, connected, everywhere, setEverywhere } = blocking;
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  // Sem a senha permanente, a tela inteira já diz o que fazer.
  if (answer == null || answer === 'password' || answer === 'offline') return null;
  const submit = async () => {
    const site = toBlock(text);
    setInvalid(!site);
    if (!site || !change) return;
    await change('block', site);
    setText('');
  };
  return (
    <section className="card usage-apps blocked" data-testid="blocked-sites">
      <h2>{t.blocked.title}</h2>
      {typeof answer === 'string' ? (
        <p className="usage-none">{answer === 'old' ? t.blocked.old : t.blocked.unavailable}</p>
      ) : (
        <>
          <p className="usage-hint">{t.blocked.hint}</p>
          {change ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <div className="blocked-add">
                <input
                  className="input"
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                    setInvalid(false);
                  }}
                  placeholder={t.blocked.placeholder}
                  aria-label={t.blocked.address}
                  aria-invalid={invalid}
                  spellCheck={false}
                  autoCapitalize="none"
                  data-testid="blocked-input"
                />
                <button className="btn btn-secondary" disabled={busy || !text.trim()} data-testid="blocked-add">
                  {t.blocked.block}
                </button>
              </div>
              {invalid && (
                <p className="blocked-invalid" role="alert">
                  {t.blocked.invalid}
                </p>
              )}
              {connected > 1 && (
                <label className="idle-toggle">
                  <input type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} data-testid="blocked-everywhere" />
                  {t.blocked.everywhere(connected)}
                </label>
              )}
            </form>
          ) : (
            <p className="usage-none">{t.blocked.here}</p>
          )}
          {answer.length > 0 ? (
            <ul>
              {answer.map((site) => (
                <li key={site} data-testid="blocked-site">
                  <span className="usage-app-name" title={site}>
                    {site}
                  </span>
                  {change && (
                    <button className="btn btn-ghost btn-sm" onClick={() => void change('allow', site)} disabled={busy} aria-label={t.blocked.allowSite(site)} data-testid={`blocked-allow-${site}`}>
                      <X />
                      {t.blocked.allow}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="usage-none">{t.blocked.none}</p>
          )}
        </>
      )}
    </section>
  );
}

/** Na lista de sites acessados. */
export function BlockButton({ site, by, blocking }: { site: string; by?: string; blocking: Blocking }) {
  if (by)
    return (
      <span className="block-site on" role="img" aria-label={t.blocked.isBlocked(site)} title={t.blocked.isBlocked(by)} data-testid={`is-blocked-${site}`}>
        <Ban />
      </span>
    );
  const target = toBlock(site);
  if (!blocking.change || !target) return <span />;
  return (
    <button className="block-site" onClick={() => void blocking.change!('block', target)} disabled={blocking.busy} aria-label={t.blocked.blockSite(site)} title={t.blocked.blockSite(site)} data-testid={`block-${site}`}>
      <Ban />
    </button>
  );
}
