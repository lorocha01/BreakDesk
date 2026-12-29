# Temporário: o que aparece na tela com um site bloqueado.
import base64, ctypes, io, subprocess, sys, time
from ctypes import wintypes
from PIL import ImageGrab
u32 = ctypes.windll.user32
def windows():
    out = []; fg = u32.GetForegroundWindow()
    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        if u32.IsWindowVisible(h):
            b = ctypes.create_unicode_buffer(256); u32.GetWindowTextW(h, b, 256)
            c = ctypes.create_unicode_buffer(256); u32.GetClassNameW(h, c, 256)
            r = wintypes.RECT(); u32.GetWindowRect(h, ctypes.byref(r))
            if (b.value or h == fg) and c.value not in ('Shell_TrayWnd',): out.append(f"{'*' if h == fg else ' '}{b.value!r} {c.value} {r.right-r.left}x{r.bottom-r.top}")
        return True
    u32.EnumWindows(cb, 0); return out
def shot(name):
    im = ImageGrab.grab().convert('RGB'); im.thumbnail((900, 700)); f = io.BytesIO(); im.save(f, 'JPEG', quality=45)
    print(f'FOTO {name} ' + base64.b64encode(f.getvalue()).decode())
def go(label, cmd, photo=True):
    subprocess.run(f'start "" {cmd}', shell=True)
    for t in (4, 8):
        time.sleep(4); print(f'--- {label} {t}s'); [print('   ', w) for w in windows()]
    if photo: shot(label.replace(' ', '_'))
    sys.stdout.flush()
exe, how = sys.argv[1], sys.argv[2]
im, key = {'chrome': ('chrome.exe', r'Google\Chrome'), 'msedge': ('msedge.exe', r'Microsoft\Edge')}[exe]
key = rf'HKLM\SOFTWARE\Policies\{key}\URLBlocklist'
def title():
    b = ctypes.create_unicode_buffer(256); u32.GetWindowTextW(u32.GetForegroundWindow(), b, 256); return b.value
def tell():
    for n in range(2 if how.endswith('2x') else 1):
        if n: time.sleep(4)
        ctypes.windll.userenv.RefreshPolicyEx(True, 1)
    print('avisou')
go('antes', f'{exe} --no-first-run https://example.net/x', False)
def until(blocked, label):
    t0 = time.time()
    for n in range(24):
        subprocess.run(f'start "" {exe} --no-first-run https://www.example.com/{label}{n}', shell=True); time.sleep(3)
        t = title(); print(f'  {label}{n} {time.time()-t0:.0f}s {t!r}'); sys.stdout.flush()
        if ('Example Domain' not in t) == blocked: return print(f'=== {exe} {how} {label}: valeu em {time.time()-t0:.0f}s')
    print(f'=== {exe} {how} {label}: NAO valeu')
def put(n, d): subprocess.run(['reg', 'add', key, '/v', n, '/d', d, '/f'])
def drop(n): subprocess.run(['reg', 'delete', key, '/v', n, '/f'])
if how.startswith('dois'): put('2', 'outro.example.net')
put('1', 'example.com'); tell(); until(True, 'bloquear')
if how.startswith('chave'): subprocess.run(['reg', 'delete', key.rsplit(chr(92), 1)[0], '/f'])
else: drop('1')
tell(); until(False, 'liberar')
if not how.startswith('chave'):
    put('1', 'example.com'); tell(); until(True, 'bloquear-de-novo')
    drop('1'); tell(); until(False, 'liberar-de-novo')
shot('fim')
