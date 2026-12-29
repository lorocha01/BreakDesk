// Produtividade: o que cada programa significa para esta empresa e quanto custa a hora de cada computador.
// Fica só neste BreakDesk (localStorage); os computadores acompanhados não recebem essas regras.
import type { DayUsage } from '../net/protocol';

export type Kind = 'work' | 'neutral' | 'waste';
export const KINDS: Kind[] = ['work', 'neutral', 'waste'];

export interface Rules {
  /** Escolhas do usuário, por arquivo do programa. */
  kinds: Record<string, Kind>;
  /** Escolhas do usuário, por site. */
  sites: Record<string, Kind>;
  /** Valor da hora em reais, por computador (ID; `here`: este). */
  rates: Record<string, number>;
  /** O prejuízo conta também o tempo parado. */
  countIdle: boolean;
}

/** Segundos de cada tipo. */
export type Split = Record<Kind | 'idle' | 'active', number>;

const KEY = 'breakdesk.produtividade.v1';
export const emptyRules = (): Rules => ({ kinds: {}, sites: {}, rates: {}, countIdle: false });

export function loadRules(): Rules {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Rules> | null;
    return { ...emptyRules(), ...saved };
  } catch {
    return emptyRules();
  }
}

export function saveRules(rules: Rules): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(rules));
  } catch {
    /* sem espaço: vale até fechar */
  }
}

// Só o que é claro para quase toda empresa; navegador, conversa e o resto começam neutros.
const list = (names: string) => names.split(' ').map((n) => `${n}.exe`);
const SUGGESTED: Record<string, Kind> = Object.fromEntries([
  ...list('excel winword powerpnt outlook olk onenote msaccess mspub acrobat acrord32 soffice code devenv photoshop illustrator indesign coreldrw acad figma breakdesk').map((n) => [n, 'work'] as const),
  ...list('spotify steam steamwebhelper epicgameslauncher robloxplayerbeta leagueclientux valorant-win64-shipping netflix primevideo solitaire').map((n) => [n, 'waste'] as const),
]);

export function kindOf(exe: string, rules: Rules): Kind {
  return rules.kinds[exe] ?? SUGGESTED[exe] ?? 'neutral';
}

const SUGGESTED_SITES: Record<string, Kind> = Object.fromEntries([
  ...'docs.google.com drive.google.com outlook.office.com outlook.office365.com sharepoint.com teams.microsoft.com github.com figma.com trello.com notion.so gov.br'.split(' ').map((n) => [n, 'work'] as const),
  ...'netflix.com primevideo.com disneyplus.com globoplay.globo.com twitch.tv roblox.com steampowered.com open.spotify.com'.split(' ').map((n) => [n, 'waste'] as const),
]);

/** A escolha vale só para aquele endereço; a sugestão, também para os que ficam dentro dele. */
export function kindOfSite(site: string, rules: Rules): Kind {
  const chosen = rules.sites[site];
  if (chosen) return chosen;
  for (let s = site; s; s = s.split('.').slice(1).join('.')) if (SUGGESTED_SITES[s]) return SUGGESTED_SITES[s];
  return 'neutral';
}

export function split(days: DayUsage[], rules: Rules): Split {
  const s: Split = { work: 0, neutral: 0, waste: 0, idle: 0, active: 0 };
  for (const d of days) {
    // No navegador, o tempo em sites segue a marcação deles.
    for (const a of d.apps) s[kindOf(a.exe, rules)] += a.secs - (a.in_sites ?? 0);
    for (const p of d.sites ?? []) s[kindOfSite(p.site, rules)] += p.secs;
    s.active += d.active;
    s.idle += d.idle;
  }
  // O que não coube nas listas não tem classificação.
  s.neutral = Math.max(0, s.active - s.work - s.waste);
  return s;
}

/** Porcentagem do tempo em uso que foi trabalho; null sem uso. */
export const productive = (s: Split): number | null => (s.active > 0 ? Math.round((s.work / s.active) * 100) : null);

export const loss = (s: Split, rate: number, countIdle: boolean): number => ((s.waste + (countIdle ? s.idle : 0)) / 3600) * rate;

export const money = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** "1.234,56", "25,5", "R$ 30": em reais. null: vazio ou não é um valor. */
export function parseMoney(text: string): number | null {
  const raw = text.replace(/[^\d.,]/g, '');
  const n = Number(raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw);
  return raw && Number.isFinite(n) && n > 0 && n < 100_000 ? n : null;
}

export interface ReportRow {
  computer: string;
  days: DayUsage[];
  rate: number | null;
}

const clock = (min: number | undefined) => (min == null ? '' : `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`);
const hours = (secs: number) => (secs / 3600).toFixed(2).replace('.', ',');

/** Texto que uma planilha não pode tomar por fórmula: o nome do computador vem de fora. */
function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Planilha no formato que o Excel em português abre direto: uma linha por dia, e o total do computador. */
export function toCsv(rows: ReportRow[], rules: Rules): string {
  const head = ['Computador', 'Dia', 'Em uso (h)', 'Trabalho (h)', 'Neutro (h)', 'Distração (h)', 'Parado (h)', 'Produtivo (%)', 'Ligou às', 'Desligou às', 'Prejuízo (R$)'];
  const line = (computer: string, label: string, days: DayUsage[], rate: number | null, on?: [number, number][]) => {
    const s = split(days, rules);
    return [
      computer,
      label,
      ...[s.active, s.work, s.neutral, s.waste, s.idle].map(hours),
      String(productive(s) ?? ''),
      clock(on?.[0]?.[0]),
      clock(on?.[on.length - 1]?.[1]),
      rate == null ? '' : loss(s, rate, rules.countIdle).toFixed(2).replace('.', ','),
    ];
  };
  const body = rows.flatMap((r) => [
    ...r.days.filter((d) => d.active + d.idle > 0).map((d) => line(r.computer, d.day.split('-').reverse().join('/'), [d], r.rate, d.on)),
    line(r.computer, 'Total', r.days, r.rate),
  ]);
  return '\ufeff' + [head, ...body].map((l) => l.map(cell).join(';')).join('\r\n') + '\r\n';
}
