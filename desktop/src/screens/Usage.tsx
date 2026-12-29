import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { t } from '../i18n';
import { formatId } from '../lib/format';
import type { DayUsage, UsageReport } from '../net/protocol';
import { platform } from '../platform';
import { controller } from '../session/controller';
import { refreshUsageNotice } from '../session/usageNotice';
import type { UsageAnswer } from '../session/viewer';
import { useApp } from '../store/app';

const REFRESH_MS = 60_000;
/** O registro guarda 90 dias. */
const KEEP_DAYS = 90;
const TOP_APPS = 8;

type Source = 'here' | number;
const problem = (a: UsageAnswer | null): a is Exclude<UsageAnswer, UsageReport> => typeof a === 'string';

async function ask(source: Source, until?: string, track?: boolean): Promise<UsageAnswer> {
  if (source !== 'here') return controller.wall.usage(source, until, track);
  try {
    if (track != null) {
      await platform.usage!.track(track);
      void refreshUsageNotice();
    }
    return await platform.usage!.report(until);
  } catch {
    return 'unavailable';
  }
}

const atNoon = (day: string) => new Date(`${day}T12:00:00`);
function addDays(day: string, n: number): string {
  const d = atNoon(day);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const daysBetween = (a: string, b: string) => Math.round((atNoon(b).getTime() - atNoon(a).getTime()) / 86_400_000);
const weekday = (day: string) => atNoon(day).toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '');
const longDay = (day: string) => atNoon(day).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });
const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export function hoursMinutes(secs: number): string {
  if (secs > 0 && secs < 60) return t.usage.lessThanMinute;
  const min = Math.round(secs / 60);
  const h = Math.floor(min / 60);
  return h ? `${h} h${min % 60 ? ` ${min % 60} min` : ''}` : `${min} min`;
}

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
        <Computer key={`${source}:${slot?.sessionId ?? ''}`} source={source} />
      )}
    </div>
  );
}

function Computer({ source }: { source: Source }) {
  const [answer, setAnswer] = useState<UsageAnswer | null>(null);
  const [until, setUntil] = useState<string | undefined>();
  const [day, setDay] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);

  const load = useCallback(
    async (end?: string, track?: boolean) => {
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

  const { days, today, tracking } = answer;
  const current = days.find((d) => d.day === day) ?? days[days.length - 1]!;
  const hasData = days.some((d) => d.active + d.idle > 0);
  const last = days[days.length - 1]!.day;
  const move = (n: number) => {
    const end = addDays(last, n);
    setDay(null);
    setUntil(daysBetween(end, today) <= 0 ? undefined : end);
  };

  if (!tracking && !hasData && until == null)
    return (
      <div className="usage-empty card">
        <strong>{t.usage.off}</strong>
        <p>{t.usage.what}</p>
        <p>{t.usage.telling}</p>
        <button className="btn btn-primary" onClick={() => void load(undefined, true)} disabled={busy} data-testid="usage-turn-on">
          {t.usage.turnOn}
        </button>
      </div>
    );

  return (
    <div className={`usage-body${busy ? ' busy' : ''}`} data-testid="usage-body">
      <section className="card usage-day">
        <Week days={days} selected={current.day} today={today} onSelect={setDay} onMove={move} />
        <DaySummary day={current} now={current.day === today && tracking} isToday={current.day === today} />
        <Hours day={current} />
      </section>
      <Programs key={current.day} day={current} />
      <footer className="usage-foot">
        <span>{tracking ? t.usage.whatShort : t.usage.stopped}</span>
        <button className="btn btn-ghost btn-sm" onClick={() => void load(until, !tracking)} disabled={busy} data-testid="usage-toggle">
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

function DaySummary({ day, now, isToday }: { day: DayUsage; now: boolean; isToday: boolean }) {
  const first = day.on[0];
  const last = day.on[day.on.length - 1];
  return (
    <div className="usage-summary">
      <div>
        <div className="usage-label">{t.usage.active}</div>
        <div className="usage-hero" data-testid="usage-active">
          {hoursMinutes(day.active)}
        </div>
        <div className="usage-date">{longDay(day.day)}</div>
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

function Programs({ day }: { day: DayUsage }) {
  const [all, setAll] = useState(false);
  const apps = all ? day.apps : day.apps.slice(0, TOP_APPS);
  const max = Math.max(1, ...day.apps.map((a) => a.secs));
  return (
    <section className="card usage-apps">
      <h2>{t.usage.programs}</h2>
      {apps.length === 0 && <p className="usage-none">{t.usage.nothing}</p>}
      <ol>
        {apps.map((a) => (
          <li key={a.exe} title={a.exe} data-testid="usage-app">
            <span className="usage-app-name">{a.exe ? a.name : t.usage.others}</span>
            <span className="usage-app-time tabular">{hoursMinutes(a.secs)}</span>
            <span className="usage-app-bar" style={{ '--v': a.secs / max } as CSSProperties} />
          </li>
        ))}
      </ol>
      {day.apps.length > TOP_APPS && (
        <button className="btn btn-ghost btn-sm" onClick={() => setAll(!all)}>
          {all ? t.usage.fewer : t.usage.more(day.apps.length - TOP_APPS)}
        </button>
      )}
    </section>
  );
}
