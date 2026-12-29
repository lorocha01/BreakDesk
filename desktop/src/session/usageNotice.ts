// Quem usa este computador sempre sabe quando o tempo de uso está sendo registrado, mesmo que o
// registro tenha sido ligado de longe: aviso na hora e um aviso fixo no menu enquanto durar.
import { t } from '../i18n';
import { platform } from '../platform';
import { getApp, notify, setApp } from '../store/app';

const CHECK_MS = 20_000;

export async function refreshUsageNotice(): Promise<void> {
  const tracking = await platform.usage?.tracking().catch(() => null);
  if (tracking == null) return;
  const before = getApp().tracking;
  if (before === tracking) return;
  setApp({ tracking });
  if (tracking) {
    notify('info', t.usage.noticeOn, t.usage.what);
    platform.notify(t.usage.noticeOn, t.usage.what);
  } else if (before) notify('info', t.usage.noticeOff);
}

export function startUsageNotice(): void {
  if (!platform.usage) return;
  void refreshUsageNotice();
  setInterval(() => void refreshUsageNotice(), CHECK_MS);
}
