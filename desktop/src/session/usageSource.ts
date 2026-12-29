// De onde vem o tempo de uso: um computador do monitoramento, pela sessão aberta, ou este.
import type { DayUsage, Track, UsageReport } from '../net/protocol';
import { addDays, periodDays, type Period } from '../lib/days';
import { platform } from '../platform';
import { controller } from './controller';
import { refreshUsageNotice } from './usageNotice';
import type { UsageAnswer } from './viewer';

export type Source = 'here' | number;
export type Problem = Exclude<UsageAnswer, UsageReport>;
export const problem = (a: UsageAnswer | null): a is Problem => typeof a === 'string';

export async function ask(source: Source, until?: string, track?: Track): Promise<UsageAnswer> {
  if (source !== 'here') {
    const now = track && (await controller.wall.usage(source, undefined, track));
    // Essa resposta é sempre a da semana de hoje.
    return now && (problem(now) || !until) ? now : controller.wall.usage(source, until);
  }
  try {
    if (track) {
      await platform.usage!.track(track);
      void refreshUsageNotice();
    }
    return await platform.usage!.report(until);
  } catch {
    return 'unavailable';
  }
}

/** Cada resposta traz sete dias: pede quantas forem precisas. */
export async function askPeriod(source: Source, period: Period): Promise<{ tracking: boolean; days: DayUsage[]; from: string; to: string } | Problem> {
  const now = await ask(source);
  if (problem(now)) return now;
  const [from, to] = periodDays(period, now.today);
  let days: DayUsage[] = [];
  for (let end = to; end >= from; end = addDays(end, -7)) {
    const part = end === now.today ? now : await ask(source, end);
    if (problem(part)) return part;
    days = [...part.days, ...days];
  }
  return { tracking: now.tracking, days: days.filter((d) => d.day >= from && d.day <= to), from, to };
}
