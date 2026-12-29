import { useState, type CSSProperties } from 'react';
import { t } from '../i18n';
import { hoursMinutes } from '../lib/format';
import { kindOf, KINDS, loss, money, parseMoney, saveRules, type Kind, type Rules, type Split } from '../lib/productivity';
import { getApp, setApp, useApp } from '../store/app';

export function setRules(patch: Partial<Rules>): void {
  const rules = { ...getApp().rules, ...patch };
  setApp({ rules });
  saveRules(rules);
}

export function SplitBar({ split }: { split: Split }) {
  return (
    <div className="split-bar" role="img" aria-label={KINDS.map((k) => `${t.productivity.kinds[k]}: ${hoursMinutes(split[k])}`).join(', ')}>
      {KINDS.map((k) => split[k] > 0 && <span key={k} className={`kind-${k}`} style={{ '--v': split[k] } as CSSProperties} />)}
    </div>
  );
}

export function KindSelect({ exe, name }: { exe: string; name: string }) {
  const rules = useApp((s) => s.rules);
  const kind = kindOf(exe, rules);
  return (
    <select
      className={`kind-select kind-${kind}`}
      value={kind}
      onChange={(e) => setRules({ kinds: { ...rules.kinds, [exe]: e.target.value as Kind } })}
      aria-label={t.productivity.kindOf(name)}
      data-testid={`kind-${exe}`}
    >
      {KINDS.map((k) => (
        <option key={k} value={k}>
          {t.productivity.kinds[k]}
        </option>
      ))}
    </select>
  );
}

export function RateInput({ pc, name }: { pc: string; name: string }) {
  const rate = useApp((s) => s.rules.rates[pc]) ?? null;
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft == null) return;
    const rates = { ...getApp().rules.rates };
    const value = parseMoney(draft);
    if (value != null) rates[pc] = value;
    else if (!draft.trim()) delete rates[pc];
    setRules({ rates });
    setDraft(null);
  };
  return (
    <input
      className="input rate-input tabular"
      inputMode="decimal"
      placeholder={t.productivity.ratePlaceholder}
      value={draft ?? (rate == null ? '' : money(rate))}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      aria-label={t.productivity.rateOf(name)}
      data-testid={`rate-${pc}`}
    />
  );
}

export function IdleToggle() {
  const countIdle = useApp((s) => s.rules.countIdle);
  return (
    <label className="idle-toggle">
      <input type="checkbox" checked={countIdle} onChange={(e) => setRules({ countIdle: e.target.checked })} data-testid="count-idle" />
      {t.productivity.countIdle}
    </label>
  );
}

/** Trabalho, neutro e distração do dia, e quanto custou. */
export function DayProductivity({ split, pc, name }: { split: Split; pc: string; name: string }) {
  const rules = useApp((s) => s.rules);
  const rate = rules.rates[pc] ?? null;
  return (
    <section className="day-split" aria-label={t.productivity.title}>
      <SplitBar split={split} />
      <ul className="split-legend">
        {KINDS.map((k) => (
          <li key={k}>
            <span className={`kind-dot kind-${k}`} aria-hidden />
            {t.productivity.kinds[k]} <strong data-testid={`split-${k}`}>{hoursMinutes(split[k])}</strong>
          </li>
        ))}
      </ul>
      <div className="day-loss">
        <label>
          {t.productivity.rate}
          <RateInput pc={pc} name={name} />
        </label>
        {rate != null && (
          <>
            <span>
              {t.productivity.loss} <strong data-testid="day-loss">{money(loss(split, rate, rules.countIdle))}</strong>
            </span>
            <IdleToggle />
          </>
        )}
      </div>
    </section>
  );
}
