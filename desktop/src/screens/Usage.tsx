import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { t } from '../i18n';
import { DayProductivity, KindSelect, setRules } from '../components/Productivity';
import { addDays, daysBetween, longDay, weekday } from '../lib/days';
import { formatId, hoursMinutes } from '../lib/format';
import { blockedBy } from '../lib/sites';
import { kindOf, kindOfSite, productive, split, type Kind } from '../lib/productivity';
import type { DayUsage, Track } from '../net/protocol';
import { platform } from '../platform';
import { controller } from '../session/controller';
import { ask, problem, type Source } from '../session/usageSource';
import type { UsageAnswer } from '../session/viewer';
import { useApp } from '../store/app';
import { BlockButton, BlockedCard, useBlocking, type Blocking } from './Blocked';

const REFRESH_MS = 60_000;
/** O registro guarda 90 dias. */
const KEEP_DAYS = 90;
const TOP = 8;

const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export function UsageView() {
  const slots = useApp((s) => s.wall);
  const used = slots.flatMap((s, i) => (s ? [{ slot: s, i }] : []));
  const [picked, setPicked] = useState<Source | null>(null);
  const live = (i: number) => slots[i]?.view?.status === 'streaming';
  const source: Source | null =
    picked === 'here' || (picked != null && slots[picked]) ? picked : (used.find((u) => live(u.i))?.i ?? used[0]?.i ?? (platform.usage ? 'here' : null));

  if (source == null) return <div className="usage-empty card">{t.usage.noComputers}</div>;
  const slot = source === 'here' ? null : slots[source]!;
  return (
    <div className="usage">
      <div className="usage-pcs" role="group" aria-label={t.usage.computers}>
        {used.map(({ slot: s, i }) => (
          <button key={i} aria-pressed={source === i} onClick={() => setPicked(i)} data-testid={`usage-pc-${i}`}>
            <span className={`tile-dot ${live(i) ? 'on' : s.status}`} aria-hidden />
            {s.name || formatId(s.deviceId)}
          </button>
        ))}
        {platform.usage && (
          <button aria-pressed={source === 'here'} onClick={() => setPicked('here')} data-testid="usage-pc-here">
            {t.usage.here}
          </button>
        )}
      </div>
      {source !== 'here' && !live(source) ? (
        <div className="usage-empty card">
          <strong>{t.usage.offline}</strong>
          <p>{t.usage.offlineHint}</p>
          {(slot!.status === 'idle' || slot!.status === 'error' || slot!.status === 'waiting') && (
            <button className="btn btn-primary btn-sm" onClick={() => controller.wall.connect(source)}>
              {t.home.connect}
            </button>
          )}
        </div>
      ) : (
        <Computer key={`${source}:${slot?.sessionId ?? ''}`} source={source} pc={slot?.deviceId ?? 'here'} name={slot ? slot.name || formatId(slot.deviceId) : t.usage.here} />
      )}
    </div>
  );
}

function Computer({ source, pc, name }: { source: Source; pc: string; name: string }) {
  const rules = useApp((s) => s.rules);
  const [answer, setAnswer] = useState<UsageAnswer | null>(null);
  const [until, setUntil] = useState<string | undefined>();
  const [day, setDay] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const blocking = useBlocking(source);

  const load = useCallback(
    async (end?: string, track?: Track) => {
      const mine = ++turn.current;
      setBusy(true);
      const a = await ask(source, end, track);
      if (mine !== turn.current) return;
      setBusy(false);
      // Uma falha passageira não apaga o que já está na tela.
      setAnswer((old) => (problem(a) && old && !problem(old) ? old : a));
    },
    [source],
  );

  useEffect(() => {
    void load(until);
    const timer = setInterval(() => until == null && void load(), REFRESH_MS);
    return () => {
      turn.current++;
      clearInterval(timer);
    };
  }, [load, until]);

  if (!answer)
    return (
      <div className="usage-empty card">
        <Loader2 className="spin" />
      </div>
    );
  if (problem(answer))
    return (
      <div className="usage-empty card" data-testid="usage-problem">
        <strong>{t.usage.problems[answer].title}</strong>
        <p>{t.usage.problems[answer].hint}</p>
      </div>
    );

  const { days, today, tracking, sites } = answer;
  const current = days.find((d) => d.day === day) ?? days[days.length - 1]!;
  const hasData = days.some((d) => d.active + d.idle > 0);
  const parts = split([current], rules);
  const last = days[days.length - 1]!.day;
  const move = (n: number) => {
    const end = addDays(last, n);
    setDay(null);
    setUntil(daysBetween(end, today) <= 0 ? undefined : end);
  };

  if (!tracking && !hasData && until == null)
    return (
      <div className="usage-body">
        <div className="usage-empty card">
          <strong>{t.usage.off}</strong>
          <p>{t.usage.what}</p>
          <p>{t.usage.telling}</p>
          <button className="btn btn-primary" onClick={() => void load(undefined, { what: 'usage', on: true })} disabled={busy} data-testid="usage-turn-on">
            {t.usage.turnOn}
          </button>
        </div>
        <BlockedCard blocking={blocking} />
      </div>
    );

  return (
    <div className={`usage-body${busy ? ' busy' : ''}`} data-testid="usage-body">
      <section className="card usage-day">
        <Week days={days} selected={current.day} today={today} onSelect={setDay} onMove={move} />
        <DaySummary day={current} percent={productive(parts)} now={current.day === today && tracking} isToday={current.day === today} />
        {current.active > 0 && <DayProductivity split={parts} pc={pc} name={name} />}
        <Hours day={current} />
      </section>
      <div className="usage-side">
        <Programs key={`p${current.day}`} day={current} />
        <SitesCard key={`s${current.day}`} blocking={blocking} day={current} on={sites} tracking={tracking} busy={busy} onTurn={(on) => void load(until, { what: 'sites', on })} />
        <BlockedCard blocking={blocking} />
      </div>
      <footer className="usage-foot">
        <span>{!tracking ? t.usage.stopped : sites ? t.sites.whatShort : t.usage.whatShort}</span>
        <button className="btn btn-ghost btn-sm" onClick={() => void load(until, { what: 'usage', on: !tracking })} disabled={busy} data-testid="usage-toggle">
          {tracking ? t.usage.turnOff : t.usage.turnOn}
        </button>
      </footer>
    </div>
  );
}

function Week({ days, selected, today, onSelect, onMove }: { days: DayUsage[]; selected: string; today: string; onSelect: (d: string) => void; onMove: (n: number) => void }) {
  const max = Math.max(3600, ...days.map((d) => d.active));
  const last = days[days.length - 1]!.day;
  return (
    <div className="usage-week">
      <button className="icon-btn sm" onClick={() => onMove(-7)} disabled={daysBetween(days[0]!.day, today) >= KEEP_DAYS} aria-label={t.usage.earlier} title={t.usage.earlier} data-testid="usage-earlier">
        <ChevronLeft />
      </button>
      {days.map((d) => (
        <button key={d.day} className="usage-weekday" aria-pressed={d.day === selected} onClick={() => onSelect(d.day)} aria-label={`${longDay(d.day)}: ${hoursMinutes(d.active)}`} title={hoursMinutes(d.active)} data-testid={`usage-day-${d.day}`}>
          <span className="usage-weekbar" style={{ '--v': d.active / max } as CSSProperties} />
          <span>{d.day === today ? t.usage.today : weekday(d.day)}</span>
          <span className="tabular">{Number(d.day.slice(8))}</span>
        </button>
      ))}
      <button className="icon-btn sm" onClick={() => onMove(7)} disabled={last >= today} aria-label={t.usage.later} title={t.usage.later}>
        <ChevronRight />
      </button>
    </div>
  );
}

function DaySummary({ day, percent, now, isToday }: { day: DayUsage; percent: number | null; now: boolean; isToday: boolean }) {
  const first = day.on[0];
  const last = day.on[day.on.length - 1];
  return (
    <div className="usage-summary">
      <div className="usage-date">{longDay(day.day)}</div>
      <div className="usage-heroes">
        <div>
          <div className="usage-label">{t.usage.active}</div>
          <div className="usage-hero" data-testid="usage-active">
            {hoursMinutes(day.active)}
          </div>
        </div>
        {percent != null && (
          <div>
            <div className="usage-label">{t.productivity.productive}</div>
            <div className="usage-hero" data-testid="usage-productive">
              {percent}%
            </div>
          </div>
        )}
      </div>
      <dl>
        <div>
          <dt>{t.usage.idle}</dt>
          <dd>{hoursMinutes(day.idle)}</dd>
        </div>
        <div>
          <dt>{t.usage.turnedOn}</dt>
          <dd data-testid="usage-on">{first ? clock(first[0]) : '—'}</dd>
        </div>
        <div>
          <dt>{now && last ? t.usage.now : isToday ? t.usage.lastSeen : t.usage.turnedOff}</dt>
          <dd data-testid="usage-off">{now && last ? t.usage.onNow : last ? clock(last[1]) : '—'}</dd>
        </div>
      </dl>
      {day.on.length > 1 && (
        <p className="usage-periods">
          {t.usage.periods} {day.on.map(([a, b], i) => `${clock(a)}–${now && i === day.on.length - 1 ? t.usage.nowShort : clock(b)}`).join(', ')}
        </p>
      )}
    </div>
  );
}

/** Minutos em uso em cada hora. Mostra o expediente comum, ou mais se houve uso fora dele. */
function Hours({ day }: { day: DayUsage }) {
  const [from, to] = useMemo(() => {
    const busy = day.hours.flatMap((s, h) => (s > 0 ? [h] : []));
    return [Math.min(7, ...busy), Math.max(18, ...busy)];
  }, [day]);
  const hours = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  return (
    <figure className="usage-hours">
      <figcaption>{t.usage.perHour}</figcaption>
      <div className="usage-plot">
        <div className="usage-axis tabular" aria-hidden>
          <span>60</span>
          <span>30</span>
          <span>0</span>
        </div>
        <div className="usage-cols">
          {hours.map((h) => {
            const secs = Math.min(3600, day.hours[h] ?? 0);
            return (
              <div key={h} className="usage-col" tabIndex={0} role="img" aria-label={`${t.usage.hour(h)}: ${hoursMinutes(secs)}`}>
                <span className="usage-bar" style={{ height: `${(secs / 3600) * 100}%` }} />
                <span className="usage-tip" aria-hidden>
                  <strong>{hoursMinutes(secs)}</strong> {t.usage.hour(h)}
                </span>
              </div>
            );
          })}
        </div>
        <div className="usage-ticks tabular" aria-hidden>
          {hours.map((h) => (
            <span key={h}>{hours.length <= 12 || h % 2 === 0 ? h : ''}</span>
          ))}
        </div>
      </div>
    </figure>
  );
}

interface Item {
  key: string;
  name: string;
  secs: number;
  kind: Kind;
  /** Ausente: a soma dos menores, que não tem um tipo. */
  onKind?: (k: Kind) => void;
  extra?: ReactNode;
}

function Programs({ day }: { day: DayUsage }) {
  const rules = useApp((s) => s.rules);
  const items = day.apps.map((a) => ({
    key: a.exe,
    name: a.exe ? a.name : t.usage.others,
    secs: a.secs,
    kind: kindOf(a.exe, rules),
    onKind: a.exe ? (k: Kind) => setRules({ kinds: { ...rules.kinds, [a.exe]: k } }) : undefined,
  }));
  return (
    <section className="card usage-apps">
      <h2>{t.usage.programs}</h2>
      {items.length > 0 ? <p className="usage-hint">{t.productivity.hint}</p> : <p className="usage-none">{t.usage.nothing}</p>}
      <Ranking items={items} row="usage-app" select="kind" />
    </section>
  );
}

/** `on` ausente: a versão daquele computador ainda não registra sites. */
function SitesCard({ blocking, day, on, tracking, busy, onTurn }: { blocking: Blocking; day: DayUsage; on?: boolean; tracking: boolean; busy: boolean; onTurn: (on: boolean) => void }) {
  const rules = useApp((s) => s.rules);
  const blocked = Array.isArray(blocking.answer) ? blocking.answer : null;
  const items = (day.sites ?? []).map((p) => ({
    key: p.site,
    name: p.site || t.sites.others,
    secs: p.secs,
    kind: kindOfSite(p.site, rules),
    onKind: p.site ? (k: Kind) => setRules({ sites: { ...rules.sites, [p.site]: k } }) : undefined,
    extra: blocked && (p.site ? <BlockButton site={p.site} by={blockedBy(p.site, blocked)} blocking={blocking} /> : <span />),
  }));
  if (!tracking && !items.length) return null;
  return (
    <section className="card usage-apps" data-testid="usage-sites">
      <h2>{t.sites.title}</h2>
      {items.length > 0 ? (
        <p className="usage-hint">{t.sites.hint}</p>
      ) : (
        <p className="usage-none">{on == null ? t.sites.old : on ? t.sites.nothing : t.sites.what}</p>
      )}
      <Ranking items={items} row="usage-site" select="site-kind" />
      {tracking && on != null && (
        <button className={`btn btn-sm ${on ? 'btn-ghost' : 'btn-secondary'}`} onClick={() => onTurn(!on)} disabled={busy} data-testid="sites-toggle">
          {on ? t.sites.turnOff : t.sites.turnOn}
        </button>
      )}
    </section>
  );
}

function Ranking({ items, row, select }: { items: Item[]; row: string; select: string }) {
  const [all, setAll] = useState(false);
  const max = Math.max(1, ...items.map((i) => i.secs));
  return (
    <>
      <ol>
        {(all ? items : items.slice(0, TOP)).map((i) => (
          <li key={i.key} className={i.extra ? 'with-extra' : undefined} title={i.key} data-testid={row}>
            <span className="usage-app-name">{i.name}</span>
            {i.onKind && <KindSelect name={i.name} kind={i.kind} onChange={i.onKind} testId={`${select}-${i.key}`} />}
            <span className="usage-app-time tabular">{hoursMinutes(i.secs)}</span>
            {i.extra}
            <span className={`usage-app-bar kind-${i.kind}`} style={{ '--v': i.secs / max } as CSSProperties} />
          </li>
        ))}
      </ol>
      {items.length > TOP && (
        <button className="btn btn-ghost btn-sm" onClick={() => setAll(!all)}>
          {all ? t.usage.fewer : t.usage.more(items.length - TOP)}
        </button>
      )}
    </>
  );
}
