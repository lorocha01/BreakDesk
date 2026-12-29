# Temporário: como cada navegador se apresenta à UI Automation.
import ctypes, subprocess, sys, time
from ctypes import wintypes
import comtypes, comtypes.client
comtypes.client.GetModule('UIAutomationCore.dll')
from comtypes.gen import UIAutomationClient as U
uia = comtypes.client.CreateObject('{e22ad333-b25f-460c-83d0-0581107395c9}', interface=U.IUIAutomation)
u32 = ctypes.windll.user32
cond = uia.ControlViewCondition
def title(h):
    b = ctypes.create_unicode_buffer(512); u32.GetWindowTextW(h, b, 512); return b.value
def cls(h):
    b = ctypes.create_unicode_buffer(256); u32.GetClassNameW(h, b, 256); return b.value
def windows(want):
    out = []
    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        if u32.IsWindowVisible(h) and cls(h).startswith(want) and title(h): out.append(h)
        return True
    u32.EnumWindows(cb, 0); return out
def dump(root, limit=260):
    q = [(root, 0)]; n = 0
    while q and n < limit:
        e, d = q.pop(0)
        try:
            kids = e.FindAll(U.TreeScope_Children, cond)
            for i in range(kids.Length):
                k = kids.GetElement(i); n += 1
                t = k.CurrentControlType
                line = f"    {'  '*d}t={t-50000} c={k.CurrentClassName!r} id={k.CurrentAutomationId[:40]!r} n={(k.CurrentName or '')[:60]!r}"
                if t in (50004, 50003):
                    try: line += f" v={k.GetCurrentPattern(10002).QueryInterface(U.IUIAutomationValuePattern).CurrentValue!r}"
                    except Exception as x: line += ' sem valor'
                print(line)
                if t != 50030 and k.CurrentClassName != 'Chrome_RenderWidgetHostHWND': q.append((k, d + 1))
        except Exception as x: print('    erro', x)
def bar(root, fox):
    q = [(root, 0)]; n = 0
    while q:
        e, d = q.pop(0)
        try: kids = e.FindAll(U.TreeScope_Children, cond)
        except Exception: continue
        for i in range(kids.Length):
            k = kids.GetElement(i); n += 1
            t = k.CurrentControlType; c = k.CurrentClassName; a = k.CurrentAutomationId
            if (a == 'urlbar-input') if fox else c.startswith('Omnibox'):
                try: v = k.GetCurrentPattern(10002).QueryInterface(U.IUIAutomationValuePattern).CurrentValue
                except Exception as x: v = 'SEM VALOR ' + repr(x)
                return f'n={n} d={d} t={t} v={v!r} foco={k.CurrentHasKeyboardFocus}'
            if t not in (50030, 50009) and c != 'Chrome_RenderWidgetHostHWND': q.append((k, d + 1))
    return f'nada em {n}'
def names(h):
    t0 = time.time(); e = uia.ElementFromHandle(h)
    r = e.FindFirst(U.TreeScope_Children, uia.CreatePropertyCondition(30012, 'BrowserRootView'))
    fox = cls(h).startswith('Mozilla')
    return f"title={title(h)!r} raiz={(r.CurrentName if r else None)!r} barra={bar(e, fox)} em {time.time()-t0:.2f}s"
P = r'C:\Program Files'
B = {'chrome': P + r'\Google\Chrome\Application\chrome.exe', 'edge': r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', 'firefox': P + r'\Mozilla Firefox\firefox.exe'}
which = sys.argv[1]
def case(label, exe, args, want, full):
    before = set(windows(want))
    subprocess.Popen([B[exe], *args]); t0 = time.time()
    h = None
    while time.time() - t0 < 25 and not h:
        time.sleep(.3); h = next((w for w in windows(want) if w not in before), None)
    print(f'=== {label}: janela em {time.time()-t0:.1f}s'); sys.stdout.flush()
    if not h: return
    for wait in (0, 1, 2, 4):
        time.sleep(wait); print('  ', names(h))
    if full and exe == 'firefox': dump(uia.ElementFromHandle(h))
    print('  ', names(h)); sys.stdout.flush()
if which == 'firefox':
    for a in (['SkipTermsOfUse', '/t', 'REG_DWORD', '/d', '1'], ['OverrideFirstRunPage', '/d', '']):
        subprocess.run(['reg', 'add', r'HKLM\SOFTWARE\Policies\Mozilla\Firefox', '/v', *a, '/f'], check=True)
    subprocess.run(['reg', 'add', r'HKLM\SOFTWARE\Policies\Mozilla\Firefox\UserMessaging', '/v', 'SkipOnboarding', '/t', 'REG_DWORD', '/d', '1', '/f'], check=True)
    case('firefox', 'firefox', ['https://example.org/x'], 'Mozilla', True)
    case('firefox privado', 'firefox', ['-private-window', 'https://example.com'], 'Mozilla', False)
else:
    base = ['--no-first-run', '--no-default-browser-check', rf'--user-data-dir=C:\t\{which}']
    priv = '--incognito' if which == 'chrome' else '--inprivate'
    case(which + ' privado primeiro', which, [rf'--user-data-dir=C:\t\{which}2', *base[:2], priv, 'https://example.com'], 'Chrome_WidgetWin_1', True)
    case(which + ' comum', which, [*base, 'https://example.com'], 'Chrome_WidgetWin_1', True)
    case(which + ' privado depois', which, [*base, priv, 'https://example.com'], 'Chrome_WidgetWin_1', False)
    case(which + ' pt privado', which, [rf'--user-data-dir=C:\t\{which}3', *base[:2], '--lang=pt-BR', priv, 'https://example.com'], 'Chrome_WidgetWin_1', False)
