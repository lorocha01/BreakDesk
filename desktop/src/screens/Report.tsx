import { useEffect, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { t } from '../i18n';
import { IdleToggle, RateInput, SplitBar } from '../components/Productivity';
import { Segmented } from '../components/ui';
import { shortDay, type Period } from '../lib/days';
import { formatId, hoursMinutes } from '../lib/format';
import { loss, money, productive, split, toCsv, type ReportRow } from '../lib/productivity';
import { platform } from '../platform';
import { askPeriod, type Problem, type Source } from '../session/usageSource';
import { toast, useApp } from '../store/app';

/** Fora da faixa das transferências de arquivos, que contam a partir de 1. */
const FILE_ID = 0xffff_fff0;

type Answer = Awaited<ReturnType<typeof askPeriod>>;

export function ReportView() {
  const slots = useApp((s) => s.wall);
  const rules = useApp((s) => s.rules);
  const [period, setPeriod] = useState<Period>('week');
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [busy, setBusy] = useState(true);

  const pcs: { pc: string; name: string; source: Source; live: boolean }[] = slots.flatMap((s, i) =>
    s ? [{ pc: s.deviceId, name: s.name || formatId(s.deviceId), source: i, live: s.view?.status === 'streaming' }] : [],
  );
  if (platform.usage) pcs.push({ pc: 'here', name: t.usage.here, source: 'here', live: true });
  // Muda quando um computador entra, sai ou reconecta.
  const live = pcs.filter((p) => p.live).map((p) => p.pc).join();

  useEffect(() => {
    let current = true;
    setBusy(true);
    setAnswers({});
    void Promise.all(
      pcs
        .filter((p) => p.live)
        .map(async (p) => {
          const a = await askPeriod(p.source, period);
          if (current) setAnswers((old) => ({ ...old, [p.pc]: a }));
        }),
    ).then(() => current && setBusy(false));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, period]);

  if (!pcs.length) return <div className="usage-empty card">{t.usage.noComputers}</div>;

  const rows: (ReportRow & { pc: string })[] = [];
  const problems: { name: string; reason: Problem | 'off' }[] = [];
  let range = '';
  for (const p of pcs) {
    const a: Answer | undefined = p.live ? answers[p.pc] : 'offline';
    if (typeof a === 'string') problems.push({ name: p.name, reason: a });
    else if (a) {
      range = `${shortDay(a.from)} a ${shortDay(a.to)}`;
      if (!a.tracking && a.days.every((d) => d.active + d.idle === 0)) problems.push({ name: p.name, reason: 'off' });
      else rows.push({ pc: p.pc, computer: p.name, days: a.days, rate: rules.rates[p.pc] ?? null });
    }
  }
  const costs = rows.flatMap((r) => (r.rate == null ? [] : [loss(split(r.days, rules), r.rate, rules.countIdle)]));

  const download = async () => {
    const dir = await platform.pickDownloadDir();
    if (dir == null) return;
    try {
      const sink = await platform.openDownload(FILE_ID, 0, dir, `BreakDesk - produtividade ${range.replace(/\//g, '-')}.csv`);
      await sink.write(new TextEncoder().encode(toCsv(rows, rules)));
      await sink.close();
      toast('success', t.report.saved, sink.displayPath);
    } catch (e) {
      toast('error', t.report.failed, String(e));
    }
  };

  return (
    <div className="usage" data-testid="report">
      <div className="report-head">
        <Segmented
          value={period}
          onChange={setPeriod}
          testId="report-period"
          options={[
            { value: 'week', label: t.report.week },
            { value: 'days30', label: t.report.days30 },
            { value: 'lastMonth', label: t.report.lastMonth },
          ]}
        />
        <span className="usage-date tabular">{range}</span>
        <button className="btn btn-primary btn-sm" onClick={() => void download()} disabled={busy || !rows.length} data-testid="report-download">
          <Download /> {t.report.download}
        </button>
      </div>
      <section className="card report-card">
        <table className="table report-table">
          <thead>
            <tr>
              <th>{t.report.computer}</th>
              <th>{t.usage.active}</th>
              <th>{t.productivity.productive}</th>
              <th>{t.productivity.kinds.waste}</th>
              <th>{t.usage.idle}</th>
              <th>{t.productivity.rate}</th>
              <th>{t.productivity.loss}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const s = split(r.days, rules);
              const p = productive(s);
              return (
                <tr key={r.pc} data-testid={`report-row-${r.pc}`}>
                  <td>
                    <strong>{r.computer}</strong>
                  </td>
                  <td className="tabular">{hoursMinutes(s.active)}</td>
                  <td>
                    <span className="report-percent tabular">{p == null ? '—' : `${p}%`}</span>
                    {p != null && <SplitBar split={s} />}
                  </td>
                  <td className="tabular">{hoursMinutes(s.waste)}</td>
                  <td className="tabular">{hoursMinutes(s.idle)}</td>
                  <td>
                    <RateInput pc={r.pc} name={r.computer} />
                  </td>
                  <td className="tabular">{r.rate == null ? '—' : money(loss(s, r.rate, rules.countIdle))}</td>
                </tr>
              );
            })}
            {problems.map((p, i) => (
              <tr key={i} className="report-problem">
                <td>{p.name}</td>
                <td colSpan={6}>{p.reason === 'off' ? t.usage.off : t.usage.problems[p.reason].title}</td>
              </tr>
            ))}
          </tbody>
          {costs.length > 1 && (
            <tfoot>
              <tr>
                <td colSpan={6}>{t.report.total}</td>
                <td className="tabular" data-testid="report-total">
                  {money(costs.reduce((a, b) => a + b, 0))}
                </td>
              </tr>
            </tfoot>
          )}
        </table>
        {busy && <Loader2 className="spin report-busy" />}
      </section>
      <footer className="report-foot">
        <IdleToggle />
        <p>{t.report.note}</p>
      </footer>
    </div>
  );
}
