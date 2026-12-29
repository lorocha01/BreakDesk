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
exe, policy = sys.argv[1], sys.argv[2] == 'com'
im, key = {'chrome': ('chrome.exe', r'Google\Chrome'), 'msedge': ('msedge.exe', r'Microsoft\Edge')}[exe]
go('antes', f'{exe} --no-first-run https://example.net/x', False)
subprocess.run(f'taskkill /IM {im} /F /T', shell=True, stdout=subprocess.DEVNULL); time.sleep(1)
if policy: subprocess.run(['reg', 'add', rf'HKLM\SOFTWARE\Policies\{key}\URLBlocklist', '/v', '1', '/d', 'example.com', '/f'], check=True)
go('bloqueado', f'{exe} https://www.example.com')
go('outro', f'{exe} https://example.org')
subprocess.run(f'taskkill /IM {im}', shell=True); time.sleep(3)
go('de novo bloqueado', f'{exe} https://www.example.com')
go('de novo outro', f'{exe} https://example.org')
if policy:
    subprocess.run(['reg', 'add', rf'HKLM\SOFTWARE\Policies\{key}\URLBlocklist', '/v', '2', '/d', 'example.org', '/f'], check=True); time.sleep(5)
    go('aberto e bloqueado agora', f'{exe} https://example.org/novo')
