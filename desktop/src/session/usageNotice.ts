// Quem usa este computador sempre sabe quando o tempo de uso está sendo registrado, mesmo que o
// registro tenha sido ligado de longe: aviso na hora e um aviso fixo no menu enquanto durar.
import { t } from '../i18n';
import { platform } from '../platform';
import { getApp, notify, setApp } from '../store/app';

const CHECK_MS = 20_000;

function tell(title: string, body: string): void {
  notify('info', title, body);
  platform.notify(title, body);
}

export async function refreshUsageNotice(): Promise<void> {
  const now = await platform.usage?.tracking().catch(() => null);
  if (now == null) return;
  const { tracking: before, trackingSites: sitesBefore } = getApp();
  if (before === now.usage && sitesBefore === now.sites) return;
  setApp({ tracking: now.usage, trackingSites: now.sites });
  if (now.sites && !sitesBefore) tell(t.sites.noticeOn, t.sites.what);
  else if (now.usage && !before) tell(t.usage.noticeOn, t.usage.what);
  else if (!now.usage && before) notify('info', t.usage.noticeOff);
  else if (!now.sites && sitesBefore) notify('info', t.sites.noticeOff);
}

export function startUsageNotice(): void {
  if (!platform.usage) return;
  void refreshUsageNotice();
  setInterval(() => void refreshUsageNotice(), CHECK_MS);
}
