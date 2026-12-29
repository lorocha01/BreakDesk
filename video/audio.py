# Trilha e efeitos do Reels, tudo sintetizado aqui (sem samples de terceiros).
#   python audio.py  ->  out/trilha.wav (48 kHz, estéreo)
import numpy as np, soundfile as sf, os
from scipy.signal import butter, sosfilt, fftconvolve
SR, DUR = 48000, 45.0
N = int(SR * DUR); rng = np.random.default_rng(7)
BEAT = .5
t_ = lambda d: np.arange(int(SR * d)) / SR
def filt(x, kind, f, o=2): return sosfilt(butter(o, f, kind, fs=SR, output='sos'), x)
lp = lambda x, f, o=2: filt(x, 'low', f, o); hp = lambda x, f, o=2: filt(x, 'high', f, o); bp = lambda x, a, b, o=2: filt(x, 'band', [a, b], o)
noise = lambda d: rng.standard_normal(int(SR * d))
env = lambda t, a, d: np.minimum(1, t / max(a, 1e-4)) * np.exp(-t / d)
midi = lambda m: 440 * 2 ** ((m - 69) / 12)
class Bus:
    def __init__(s): s.b = np.zeros((N, 2))
    def add(s, x, at, g=1.0, pan=0.0):
        if x.ndim == 1: x = np.stack([x * np.sqrt((1 - pan) / 2), x * np.sqrt((1 + pan) / 2)], 1) * 1.414
        i = int(at * SR); 
        if i < 0: x, i = x[-i:], 0
        n = min(len(x), N - i)
        if n > 0: s.b[i:i + n] += x[:n] * g
def sweep(x, f0, f1, kind='low', steps=48, o=2):  # filtro varrendo, por blocos sobrepostos
    n = len(x); L = n // steps + 1; w = np.hanning(2 * L); out = np.zeros(n + 2 * L); pad = np.concatenate([np.zeros(L), x, np.zeros(2 * L)])
    for k in range(steps + 1):
        f = f0 * (f1 / f0) ** (k / steps); seg = pad[max(0, k * L - 1024):k * L + 2 * L]; y = (lp if kind == 'low' else hp if kind == 'high' else (lambda s, q: bp(s, q * .7, min(q * 1.4, 22000))))(seg, min(f, 22000))[-2 * L:]
        out[k * L:k * L + len(y)] += (y * w[:len(y)])[:len(out) - k * L]
    return out[L:L + n]
saw = lambda f, t, ph=0: 2 * ((f * t + ph) % 1) - 1

# ---------- instrumentos ----------
def kick(g=1): t = t_(.42); ph = 2 * np.pi * (46 * t + 125 * .028 * (1 - np.exp(-t / .028))); return np.tanh((np.sin(ph) * env(t, .001, .16) * 1.7 + hp(noise(.42), 3000) * np.exp(-t / .004) * .25)) * g
def clap(): t = t_(.32); e = sum(np.where(t >= d, np.exp(-(t - d) / .009), 0) for d in (0, .011, .022)) * .55 + np.where(t >= .028, np.exp(-(t - .028) / .085), 0); return bp(noise(.32), 900, 5200) * e
def hat(d=.03): t = t_(d * 6); return hp(noise(d * 6), 8000) * np.exp(-t / d)
def bass(m, d, cut=700, drive=2.4):
    t = t_(d + .03); f = midi(m); x = saw(f, t) * .55 + saw(f * 1.006, t, .3) * .45 + np.sin(2 * np.pi * f * t) * .9
    x = sweep(x, cut * 3, cut * .55, steps=16); return np.tanh(x * drive) * np.minimum(1, t / .004) * np.clip((d + .03 - t) / .03, 0, 1) * .6
def pluck(m, d=.32, bright=5200):
    t = t_(d * 2.2); f = midi(m); x = sum(saw(f * (1 + c), t, i * .23) for i, c in enumerate((-.006, 0, .007))) / 3; return sweep(x, bright, 500, steps=14) * env(t, .002, d * .5)
def pad(ms, d, cut=1500):
    t = t_(d); L = np.zeros(len(t)); R = np.zeros(len(t))
    for m in ms:
        for i, c in enumerate((-.009, -.004, .003, .008)): x = saw(midi(m) * (1 + c), t, rng.random()); (L if i % 2 else R)[:] += x
    e = np.minimum(1, t / .25) * np.clip((d - t) / .35, 0, 1); return np.stack([lp(L, cut) * e, lp(R, cut) * e], 1) / (2 * len(ms))
def bell(m, d=1.6): t = t_(d); f = midi(m); return sum(a * np.sin(2 * np.pi * f * r * t) * np.exp(-t / (d * k)) for r, a, k in ((1, 1, .3), (2.0, .5, .2), (3.01, .28, .12), (5.4, .12, .06))) * np.minimum(1, t / .002)

# ---------- efeitos ----------
def whoosh(d=.6, a=300, b=5000, peak=.6): t = t_(d); u = t / d; e = np.where(u < peak, (u / peak) ** 2.2, ((1 - u) / (1 - peak)) ** 1.6); return sweep(noise(d), a, b, 'band', 30) * e * 1.6
def slam(size=1.0): t = t_(1.0); ph = 2 * np.pi * (34 * size ** -.2 * t + 90 * .03 * (1 - np.exp(-t / .03))); return np.tanh(np.sin(ph) * np.exp(-t / .22) * 2.0) * .9 + lp(noise(1.0), 1800) * np.exp(-t / .035) * .9 + bp(noise(1.0), 200, 700) * np.exp(-t / .12) * .7
def click(f=2100): t = t_(.09); return bp(noise(.09), 1500, 7000) * np.exp(-t / .003) * 1.2 + np.sin(2 * np.pi * f * t) * np.exp(-t / .007) * .5 + np.concatenate([np.zeros(int(.045 * SR)), (bp(noise(.09), 2500, 9000) * np.exp(-t / .002) * .6)[:len(t) - int(.045 * SR)]])
def key(): t = t_(.07); return bp(noise(.07), 1200, 6500) * np.exp(-t / .004) + np.sin(2 * np.pi * rng.uniform(280, 420) * t) * np.exp(-t / .012) * .5
def tick(f): t = t_(.12); return np.sin(2 * np.pi * f * t) * np.exp(-t / .018) * .6 + bp(noise(.12), 1000, 5000) * np.exp(-t / .005) * .9 + np.sin(2 * np.pi * 170 * t) * np.exp(-t / .03) * .7
def pop(f=420): t = t_(.16); return np.sin(2 * np.pi * (f * t + f * 1.1 * t ** 2 * 4)) * np.minimum(1, t / .003) * np.exp(-t / .035)
def error(): t = t_(.5); g = ((t < .11) | ((t > .15) & (t < .36))); return lp(np.sign(np.sin(2 * np.pi * np.where(t < .13, 311, 233) * t)), 2200) * g * .5
def metal(p=1.0): t = t_(.9); return sum(np.sin(2 * np.pi * f * p * t + i) * np.exp(-t / d) * a for i, (f, d, a) in enumerate(((523, .16, .6), (1187, .2, .45), (1873, .13, .4), (2749, .1, .35), (4211, .06, .3)))) + slam()[:len(t)] * .55 + hp(noise(.9), 3000) * np.exp(-t / .006)
def debris(d=2.4):
    out = np.zeros(int(SR * d))
    for _ in range(230):
        a = rng.beta(1.1, 3.2) * (d - .2); L = rng.uniform(.02, .09); t = t_(L); f = rng.uniform(500, 3800); x = bp(rng.standard_normal(len(t)), f * .6, min(f * 1.7, 20000)) * np.exp(-t / (L * .22)); i = int(a * SR); out[i:i + len(x)] += x * rng.uniform(.15, 1) * (1 - a / d)
    return out
def riser(d): t = t_(d); u = t / d; f = 110 * 2 ** (u * 2.5); ph = np.cumsum(f) / SR; return (sweep(noise(d), 300, 9000, 'band', 60) * .9 + (2 * (ph % 1) - 1) * .28 + (2 * ((ph * 1.01) % 1) - 1) * .28) * u ** 2.2
def printer(d=.19): t = t_(d); return (lp(np.sign(np.sin(2 * np.pi * (170 + 260 * t / d) * t)), 1800) * .35 + bp(noise(d), 800, 4000) * .35 * (.6 + .4 * np.sign(np.sin(2 * np.pi * 62 * t)))) * np.minimum(1, t / .01) * np.clip((d - t) / .02, 0, 1)
def subdrop(d=1.8): t = t_(d); return np.sin(2 * np.pi * np.cumsum(95 * np.exp(-t / .55) + 28) / SR) * env(t, .004, .75)

K, M, FX, SP = Bus(), Bus(), Bus(), Bus()   # bumbo/percussão, música, efeitos, envio de reverb
kicks = []
def k(at, g=1): K.add(kick(), at, .95 * g); kicks.append((at, g))
# Fá menor: Fm | Db | Ab | Eb
CH = [([53, 56, 60, 63], 29), ([49, 53, 56, 60], 25), ([56, 60, 63, 67], 32), ([51, 55, 58, 63], 27)]
def groove(a, b, full=True, cut=750, mel=True):
    n = round((b - a) / BEAT)
    for i in range(n):
        at = a + i * BEAT; bar = int((at - 1e-6 + 1e-3) // 2); notes, root = CH[bar % 4]
        k(at)
        K.add(hat(), at + .25, .30, .15); [K.add(hat(.012), at + s * .125, .12, (-1) ** s * .35) for s in (1, 3)]
        if round(at / BEAT) % 2: K.add(clap(), at, .5); SP.add(clap(), at, .12)
        for s, g, o in ((1, .8, 0), (2, 1, 0), (3, .9, 12)): M.add(bass(root + 12 * (o // 12) + (12 if root < 27 else 0), .115, cut), at + s * .125, .40 * g)
        if mel:
            for s in range(4):
                if (i * 4 + s) % 16 in (0, 3, 6, 8, 11, 14):
                    m = notes[((i * 4 + s) * 3 // 2) % 4] + 12 + (12 if (i + s) % 5 == 0 else 0); x = pluck(m); M.add(x, at + s * .125, .20, .4 * (-1) ** s); SP.add(x, at + s * .125, .13, -.4 * (-1) ** s)
    if full:
        x = a
        while x < b: e = min(b, (int(x // 2) + 1) * 2.0); p = pad(CH[int(x // 2) % 4][0], e - x + .1, 1900); M.add(p, x, .42); SP.add(p, x, .12); x = e

# ---------- 0–6: tensão ----------
d = pad([41, 48, 53], 4.1, 420); M.add(d, 0, .75); SP.add(d, 0, .2)
for i in range(8): K.add(kick(), i * BEAT, .34 if i % 2 else .55)
for i in range(16): K.add(hat(.012), i * .25 + .125, .10 + .006 * i, (-1) ** i * .4)
FX.add(whoosh(.35, 500, 3500, .4), 0, .28)
for at, g in ((.5, .55), (1.0, .3), (1.5, .3)): FX.add(error(), at, g); SP.add(error(), at, .1)
FX.add(whoosh(.5, 300, 5500, .75), 1.68, .5); FX.add(slam(1.4), 2.15, .5); FX.add(click(1500), 2.52, .6); FX.add(whoosh(.4, 900, 4000), 2.2, .22)
FX.add(whoosh(.45, 300, 5500, .8), 3.65, .5)
for i, at in enumerate((4.06, 4.5, 5.0, 5.25, 5.5)): x = slam(1 + .1 * i); FX.add(x, at, .85, (0, -.45, .45, -.25, .25)[i]); SP.add(x, at, .4); FX.add(metal(.55 + .06 * i), at, .13)
M.add(riser(1.95), 4.0, .42)
# ---------- 6–9: a quebra ----------
FX.add(slam(.7), 6.0, 1.25); FX.add(subdrop(2.4), 6.0, .95); SP.add(slam(.7), 6.0, 1.0)
c = bp(noise(1.2), 700, 9000) * np.exp(-t_(1.2) / .16); FX.add(c, 6.0, .55); SP.add(c, 6.0, .4)
for i in range(5): FX.add(hp(slam(1.2), 90), 6.08 + i * .1, .38, -.5 + i * .25); FX.add(metal(.8 + i * .12), 6.08 + i * .1, .10, -.5 + i * .25)
for p in (-.6, .6): x = debris(2.6); FX.add(x, 6.05, .42, p); SP.add(x, 6.05, .22, p)
FX.add(whoosh(1.0, 200, 6000, .2), 6.0, .6)
p = pad([41, 53, 56, 60, 63, 68], 3.1, 3200); M.add(p, 6.0, .62); SP.add(p, 6.0, .35)
for i, m in enumerate((77, 80, 84, 87)): b = bell(m); M.add(b, 7.0 + i * .125, .10, -.3 + .2 * i); SP.add(b, 7.0 + i * .125, .10)
for at in (6.0, 7.0, 8.0, 8.5): k(at, .9)
K.add(clap(), 7.5, .5); SP.add(clap(), 7.5, .4)
M.add(riser(1.0), 8.0, .20); [K.add(clap(), 8.5 + i * .125, .14 + .07 * i) for i in range(4)]
# ---------- 9–19 ----------
groove(9, 18.5)
FX.add(whoosh(.5, 400, 6000, .5), 8.75, .5)
for i in range(9): FX.add(tick([523, 587, 659, 698, 784, 880, 988, 1047, 1175][i]), 9.72 + i * .125, .95, ((i % 3) - 1) * .4)
FX.add(whoosh(.45), 10.85, .4)
for i in range(8): FX.add(key(), 11.25 + i * .0625, 1.35, -.35 + .1 * i)
FX.add(whoosh(.45), 11.85, .4)
FX.add(click(), 12.97, 1.7); SP.add(click(), 12.97, .2); FX.add(whoosh(.75, 250, 8000, .6), 13.35, .6)
FX.add(whoosh(.5, 5000, 500, .3), 14.0, .3)
for i, at in enumerate((15.5, 16.0, 16.5)): FX.add(click(1700 + 250 * i), at - .02, 1.4); b = bell(72 + (0, 3, 7)[i], .7); FX.add(b, at, .16); SP.add(b, at, .1)
FX.add(click(), 17.97, 1.5)
for i, m in enumerate((72, 79, 84)): b = bell(m, 1.1); FX.add(b, 18.0 + i * .07, .17); SP.add(b, 18.0 + i * .07, .14)
FX.add(whoosh(.75, 250, 8000, .6), 18.35, .6)
# ---------- 19–26 ----------
p = pad(CH[1][0], 2.1, 700); M.add(p, 19, .55); [K.add(hat(.012), 19 + i * .125, .10, (-1) ** i * .4) for i in range(16)]; [k(19 + i, .7) for i in range(2)]
FX.add(click(), 20.48, 1.0); SP.add(click(), 20.48, .2)
M.add(riser(.95), 20.55, .34); FX.add(whoosh(.8, 200, 7000, .75), 20.9, .5)
x = slam(.9); FX.add(x, 21.5, .85); SP.add(x, 21.5, .4); FX.add(whoosh(.55, 800, 9000, .8), 21.35, .5); FX.add(bell(89, .6), 21.85, .1)
groove(21.5, 26, cut=900)
FX.add(whoosh(.35), 21.8, .3)
for i in range(16): FX.add(pop(500 + i * 26), 22 + i * .125, .055, (-1) ** i * .3)
for i, m in enumerate((77, 81, 84, 89)): b = bell(m, 1.8); FX.add(b, 24.0 + i * .06, .24); SP.add(b, 24.0 + i * .06, .22)
FX.add(whoosh(.55, 300, 7000, .7), 25.6, .55)
# ---------- 26–32 ----------
groove(26, 32, cut=1100)
for i in range(11): FX.add(whoosh(.32, rng.uniform(500, 1200), rng.uniform(2500, 6000), .45), 26.05 + i * .27, .46, (-1) ** i * .6)
for i in range(16): FX.add(tick(500 * 2 ** (i / 16)), 26.75 + i * .125, .10)
b = bell(84, 1.0); FX.add(b, 28.75, .2); SP.add(b, 28.75, .14); FX.add(whoosh(.5, 300, 7000, .6), 29.0, .5)
for at, f, p in ((29.5, 400, -.3), (30.25, 560, .3), (31.0, 470, -.3)): FX.add(pop(f), at + .04, .75, p); FX.add(bell(76 if p < 0 else 79, .5), at + .06, .10, p)
FX.add(whoosh(.5, 300, 6000, .8), 31.6, .55)
# ---------- 32–37: cifrado ----------
p = pad([41, 48, 53, 56], 5.0, 520); M.add(p, 32, .75); SP.add(p, 32, .15); FX.add(subdrop(1.6), 32, .7)
for i in range(10): at = 32 + i * .5; k(at, .85); [M.add(bass(29, .11, 500, 3.4), at + s * .125, .40) for s in (1, 2, 3)]; K.add(hat(), at + .25, .2)
for at in (33.0, 34.0, 35.0, 36.0): K.add(clap(), at + .5 if at > 34 else at, .4)
for i in range(7): x = metal(.8 + i * .07); FX.add(x, 32.5 + i * .25, .42, (-1) ** i * .4); SP.add(x, 32.5 + i * .25, .2)
for i in range(7): FX.add(metal(1.5 + i * .06), 35.22 + i * .05, .10); FX.add(click(1200), 35.2 + i * .05, .4)
FX.add(whoosh(.7, 300, 3500, .5), 34.95, .45); x = slam(.8); FX.add(x, 35.5, .5); SP.add(x, 35.5, .3)
M.add(riser(1.0), 36.0, .26); FX.add(whoosh(.45, 300, 7000, .8), 36.62, .5)
# ---------- 37–45 ----------
groove(37, 39.5, cut=1000)
for i in range(4): FX.add(printer(), 37.25 + i * .25, .95)
for i, m in enumerate((84, 91)): b = bell(m, 1.6); FX.add(b, 38.25 + i * .09, .28); SP.add(b, 38.25 + i * .09, .2)
M.add(riser(1.45), 39.5, .42); [K.add(clap(), 39.5 + i * .125, .12 + .04 * i) for i in range(4)]
for i in range(5): x = slam(1.5 - .1 * i); FX.add(x, 40.22 + i * .11, .55 + .05 * i, -.4 + .2 * i); SP.add(x, 40.22 + i * .11, .2)
FX.add(whoosh(.5, 500, 9000, .9), 40.55, .7)
x = slam(.6); FX.add(x, 41.0, 1.2); SP.add(x, 41.0, .9); FX.add(subdrop(2.4), 41.0, .8); FX.add(c, 41.0, .32); k(41.0)
p = pad([41, 53, 60, 63, 68, 72], 3.9, 3000); M.add(p, 41.0, .62); SP.add(p, 41.0, .4)
for i, m in enumerate((77, 80, 84, 87, 92)): b = bell(m, 2.4); M.add(b, 41.5 + i * .125, .13, -.4 + .2 * i); SP.add(b, 41.5 + i * .125, .16)
for i in range(4): k(41.5 + .5 * i, .55); K.add(hat(), 41.75 + .5 * i, .14)

# ---------- mixagem ----------
duck = np.ones(N)
for at, g in kicks: i = int(at * SR); L = int(.30 * SR); e = 1 - .72 * g * (1 - np.linspace(0, 1, L)) ** 1.6; n = min(L, N - i); duck[i:i + n] = np.minimum(duck[i:i + n], e[:n])
for at in (4.06, 4.5, 5, 5.25, 5.5, 21.5): i = int(at * SR); L = int(.22 * SR); duck[i:i + L] = np.minimum(duck[i:i + L], np.linspace(.35, 1, L))
tt = t_(2.6); ir = np.stack([hp(lp(rng.standard_normal(len(tt)), 6500), 220) * np.exp(-tt / .55) * np.minimum(1, tt / .012) for _ in range(2)], 1); ir /= np.sqrt((ir ** 2).sum(0))
rev = np.stack([fftconvolve(SP.b[:, i], ir[:, i])[:N] for i in range(2)], 1)
mix = K.b * .9 + M.b * duck[:, None] + FX.b * .9 + rev * (.45 + .55 * duck[:, None])
gap = np.ones(N); i0, i1 = int(5.90 * SR), int(5.985 * SR); gap[i0:i1] = .06  # respiro antes do impacto
mix *= np.minimum(1, np.convolve(gap, np.ones(400) / 400, 'same'))[:, None]
mix = np.stack([hp(mix[:, i], 28) for i in range(2)], 1)
mix = np.stack([mix[:, i] - .42 * lp(mix[:, i], 110, 1) + .55 * hp(mix[:, i], 2200, 1) for i in range(2)], 1)   # menos sub, mais presença (celular)
low = np.stack([lp(mix[:, i], 130) for i in range(2)], 1); mix += low.mean(1, keepdims=True) - low   # graves em mono
mix = np.tanh(mix / np.percentile(np.abs(mix), 99.5) * .95)
f = np.ones(N); f[-int(.9 * SR):] = np.linspace(1, 0, int(.9 * SR)) ** 1.5; mix *= f[:, None]
os.makedirs('out', exist_ok=True); sf.write('out/trilha-bruta.wav', (mix / np.abs(mix).max() * .89).astype(np.float32), SR, subtype='FLOAT')
if os.environ.get('MEDIR'):
    db = lambda x: 10 * np.log10(np.mean(x ** 2) + 1e-12); m = mix.mean(1)
    print('faixas (dB rel. ao total):', {f'{a}-{b}': round(db(bp(m, a, b)) - db(m), 1) for a, b in ((30, 120), (120, 400), (400, 2000), (2000, 6000), (6000, 16000))})
    mus = hp((K.b * .9 + M.b * duck[:, None]).mean(1), 250); fx = hp((FX.b * .9).mean(1), 250)   # >250 Hz: o que o celular toca
    for nome, at in (('erro', .5), ('pilar', 4.5), ('quebra', 6.0), ('dado', 10.22), ('tecla', 11.5), ('conectar', 12.97), ('permissao', 15.98), ('aceitar', 17.97), ('instalar', 20.48), ('monitor', 21.5), ('pronta', 24.0), ('arquivo', 27.2), ('chat', 30.29), ('anel', 33.25), ('impressora', 37.5), ('ok', 38.25), ('logo', 41.0)):
        i = int(at * SR); s = slice(i, i + int(.12 * SR)); print(f'{nome:10s} efeito-música {db(fx[s]) - db(mus[s]):+.1f} dB')
