/** Datas AAAA-MM-DD, no fuso de quem registrou. O meio-dia evita erro na troca de horário. */
const atNoon = (day: string) => new Date(`${day}T12:00:00`);
const name = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function addDays(day: string, n: number): string {
  const d = atNoon(day);
  d.setDate(d.getDate() + n);
  return name(d);
}
export const daysBetween = (a: string, b: string) => Math.round((atNoon(b).getTime() - atNoon(a).getTime()) / 86_400_000);
export const weekday = (day: string) => atNoon(day).toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '');
export const longDay = (day: string) => atNoon(day).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });
export const shortDay = (day: string) => day.split('-').reverse().join('/');

export type Period = 'week' | 'days30' | 'lastMonth';
/** Primeiro e último dia do período. */
export function periodDays(period: Period, today: string): [string, string] {
  if (period === 'week') return [addDays(today, -6), today];
  if (period === 'days30') return [addDays(today, -29), today];
  const last = addDays(`${today.slice(0, 7)}-01`, -1);
  return [`${last.slice(0, 7)}-01`, last];
}
