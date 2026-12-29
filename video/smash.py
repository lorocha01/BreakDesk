# Cena 6–9 s: a seta estilhaça os pilares. Blender (bpy) + Cycles, CPU.
#   python smash.py [quadros a-b] [amostras] [escala %]      -> out/smash/NNN.jpg
import bpy, bmesh, math, os, random, sys
from mathutils import Vector, Matrix, Quaternion
A = sys.argv[1:]
F0, F1 = map(int, (A[0] if A else '0-89').split('-'))
SAMPLES = int(A[1]) if len(A) > 1 else 8
PCT = int(A[2]) if len(A) > 2 else 75
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out/smash')
os.makedirs(OUT, exist_ok=True)
random.seed(11)

bpy.ops.wm.read_factory_settings(use_empty=True)
S = bpy.context.scene
S.render.engine = 'CYCLES'
S.render.resolution_x, S.render.resolution_y, S.render.resolution_percentage = 1080, 1920, PCT
S.render.fps = 30
S.render.use_persistent_data = True
S.render.use_motion_blur, S.render.motion_blur_shutter = True, 0.45
S.render.image_settings.file_format = 'JPEG'
S.render.image_settings.quality = 97
S.view_settings.view_transform = 'Standard'
c = S.cycles
c.device, c.samples, c.use_adaptive_sampling = 'CPU', SAMPLES, False
c.use_denoising, c.denoiser = True, 'OPENIMAGEDENOISE'
c.max_bounces, c.diffuse_bounces, c.glossy_bounces, c.transmission_bounces = 3, 1, 2, 0
c.caustics_reflective = c.caustics_refractive = False
c.sample_clamp_indirect = 3

lin = lambda h: tuple(((v / 255) / 12.92 if v / 255 <= .04045 else ((v / 255 + .055) / 1.055) ** 2.4) for v in bytes.fromhex(h[1:]))
def mat(name, color, rough, coat=0.0, emit=0.0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*lin(color), 1)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Coat Weight'].default_value = coat
    b.inputs['Coat Roughness'].default_value = .06
    if emit:
        b.inputs['Emission Color'].default_value = (*lin(color), 1); b.inputs['Emission Strength'].default_value = emit
    return m
BLACK = mat('pilar', '#070708', .16, .5)
CORE = mat('miolo', '#19191c', .7)
RED = mat('seta', '#FFFFFF', .3, .5, .55)
FLOOD = mat('fundo', '#D10F36', .75, 0, .3)

def obj(name, mesh, *mats):
    o = bpy.data.objects.new(name, mesh); S.collection.objects.link(o)
    for m in mats: mesh.materials.append(m)
    return o

# ----- fundo infinito -----
me = bpy.data.meshes.new('ciclorama'); bm = bmesh.new(); prof = [(-30, 0)]
prof += [(4 + 6 * math.sin(a), 6 - 6 * math.cos(a)) for a in [i * math.pi / 2 / 24 for i in range(25)]] + [(10, 45)]
vs = [[bm.verts.new((x, y, z - 2.6)) for y, z in prof] for x in (-50, 50)]
for i in range(len(prof) - 1): bm.faces.new((vs[0][i], vs[1][i], vs[1][i + 1], vs[0][i + 1])).smooth = True
bm.to_mesh(me); obj('ciclorama', me, FLOOD)

# ----- geometria da logo (px do PNG) -----
K = 4.6 / 585
P = lambda x, y: Vector(((x - 292.5) * K, 0, (188.5 - y) * K))
LINE = [P(*p) for p in [(10, 365), (160, 208), (222, 290), (360, 132), (405, 190), (535, 52)]]
BARS = [98, 186, 274.5, 363, 451]
BW, TOP, BOT = 62 * K, P(0, 41).z, P(0, 376).z
cum = [0]
for a, b in zip(LINE, LINE[1:]): cum.append(cum[-1] + (b - a).length)
TOTAL = cum[-1]
def at(L):
    if L <= 0:
        d = (LINE[1] - LINE[0]).normalized(); return LINE[0] + d * L, d
    for i in range(1, len(LINE)):
        if L <= cum[i] or i == len(LINE) - 1:
            d = (LINE[i] - LINE[i - 1]).normalized(); return LINE[i - 1] + d * (L - cum[i - 1]), d
def cross(x):  # comprimento e altura da seta ao cruzar x
    for i in range(1, len(LINE)):
        a, b = LINE[i - 1], LINE[i]
        if a.x <= x <= b.x:
            t = (x - a.x) / (b.x - a.x); return cum[i - 1] + (cum[i] - cum[i - 1]) * t, a.lerp(b, t).z, (b - a).normalized()

# ----- tempo: arrancada, câmera lenta, chegada -----
def head(t):  # comprimento percorrido pela ponta em t segundos
    keys = [(0, -1.4), (.10, .45), (.62, TOTAL * .80), (.95, TOTAL), (9, TOTAL)]
    for (t0, l0), (t1, l1) in zip(keys, keys[1:]):
        if t <= t1:
            u = (t - t0) / (t1 - t0); u = u if t1 <= .7 else 1 - (1 - u) ** 3; return l0 + (l1 - l0) * u
def simt(t):  # tempo físico: normal até .25, depois 1/4 da velocidade, retoma no fim
    if t < .35: return t
    if t < 2.1: return .35 + (t - .35) * .36
    return .98 + (t - 2.1) * .9

# ----- pilares fraturados -----
def box_bm(x0, x1, y0, y1, z0, z1):
    bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1)
    for v in bm.verts: v.co = Vector((x0 + (v.co.x + .5) * (x1 - x0), y0 + (v.co.y + .5) * (y1 - y0), z0 + (v.co.z + .5) * (z1 - z0)))
    return bm
def cut(bm, co, no):  # mantém o lado oposto a `no`, tampa com o material do miolo
    r = bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=co, plane_no=no, clear_outer=True)
    ed = [e for e in r['geom_cut'] if isinstance(e, bmesh.types.BMEdge)]
    if ed:
        for f in bmesh.ops.contextual_create(bm, geom=ed)['faces']: f.material_index = 1
SHARDS, HD = [], .30
for bi, bx in enumerate(BARS):
    x = P(bx, 0).x; L, z, d = cross(x); n = Vector((-d.z, 0, d.x))
    if n.z < 0: n = -n
    gap = .40
    for sgn in (1, -1):  # tocos: ficam de pé, cortados na diagonal como na logo
        bm = box_bm(x - BW / 2, x + BW / 2, -HD, HD, BOT, TOP)
        cut(bm, Vector((x, 0, z)) + n * gap * .62 * sgn, -n * sgn)
        me = bpy.data.meshes.new('toco'); bm.to_mesh(me); o = obj(f'toco{bi}{sgn}', me, BLACK, CORE)
        b = o.modifiers.new('b', 'BEVEL'); b.width, b.segments, b.limit_method = .012, 2, 'ANGLE'
    seeds = [Vector((x + random.uniform(-.5, .5) * BW, random.uniform(-HD, HD), z)) + n * random.uniform(-gap, gap) * .62 for _ in range(34)]
    for i, s in enumerate(seeds):
        bm = box_bm(x - BW / 2, x + BW / 2, -HD, HD, BOT, TOP)
        for sgn in (1, -1): cut(bm, Vector((x, 0, z)) + n * gap * .62 * sgn, n * sgn)
        for j, q in enumerate(seeds):
            if j != i and bm.verts: cut(bm, (s + q) / 2, (q - s).normalized())
        if len(bm.verts) < 4: continue
        co = sum((v.co for v in bm.verts), Vector()) / len(bm.verts)
        for v in bm.verts: v.co = (v.co - co) * .985
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        me = bpy.data.meshes.new('caco'); bm.to_mesh(me); o = obj('caco', me, BLACK, CORE)
        r = co - Vector((x, 0, z)); r.normalize()
        v = d * random.uniform(1.5, 5) + r * random.uniform(1.2, 4) + Vector((0, -random.uniform(1.0, 8.5), random.uniform(.2, 3.0)))
        SHARDS.append((o, co, v, Vector((random.gauss(0, 1), random.gauss(0, 1), random.gauss(0, 1))), L))
    for i in range(46):  # poeira de cacos miúdos
        s = random.uniform(.012, .05); bm = bmesh.new(); bmesh.ops.create_icosphere(bm, subdivisions=1, radius=s)
        for v in bm.verts: v.co *= random.uniform(.6, 1.3)
        me = bpy.data.meshes.new('po'); bm.to_mesh(me); o = obj('po', me, BLACK if i % 4 else RED)
        co = Vector((x + random.uniform(-.5, .5) * BW, random.uniform(-HD, HD), z)) + n * random.uniform(-.2, .2)
        v = d * random.uniform(1, 8) + Vector((random.gauss(0, 2), -random.uniform(0, 9), random.gauss(1.5, 2.2)))
        SHARDS.append((o, co, v, Vector((random.gauss(0, 2), random.gauss(0, 2), random.gauss(0, 2))), L))

# instante em que a ponta chega a cada pilar
def hit(L):
    t = 0
    while head(t) < L - BW * .45 and t < 3: t += .002
    return t
FLOOR = -2.6
for o, co, v, w, L in SHARDS:
    th = hit(L); o.rotation_mode = 'QUATERNION'; ax, sp = w.normalized(), w.length * 4
    for f in range(-1, 92):
        t = f / 30; dt = max(0, simt(t) - simt(th)) if t > th else 0
        drag = (1 - math.exp(-1.1 * dt)) / 1.1
        p = co + v * drag + Vector((0, 0, -4.9 * dt * dt))
        if p.z < FLOOR + .06: p.z = FLOOR + .06
        o.location = p; o.rotation_quaternion = Quaternion(ax, sp * drag)
        if o.name.startswith('po'):  # a poeira só existe depois do impacto
            o.scale = (1, 1, 1) if t > th else (0, 0, 0); o.keyframe_insert('scale', frame=f + 1)
        o.keyframe_insert('location', frame=f + 1); o.keyframe_insert('rotation_quaternion', frame=f + 1)

# ----- seta (malha refeita a cada quadro por handler) -----
W, D = .105, .15
arrow_me = bpy.data.meshes.new('seta'); arrow = obj('seta', arrow_me, RED)
ab = arrow.modifiers.new('b', 'BEVEL'); ab.width, ab.segments, ab.limit_method = .018, 2, 'ANGLE'
def build_arrow(scene, *_):
    t = (scene.frame_current - 1) / 30; Lh = head(t); tip, d = at(Lh)
    pts = [LINE[0] - (LINE[1] - LINE[0]).normalized() * 1.2]
    if Lh > 0: pts += [LINE[0]] + [LINE[i] for i in range(1, len(LINE) - 1) if cum[i] < Lh - .02]
    else: pts[0] = tip - d * 1.2
    pts.append(tip)
    N = lambda d: Vector((-d.z, 0, d.x)); up, lo = [], []
    for i, p in enumerate(pts):
        d0 = (pts[i] - pts[i - 1]).normalized() if i else (pts[1] - pts[0]).normalized()
        d1 = (pts[i + 1] - pts[i]).normalized() if i < len(pts) - 1 else d0
        m = (N(d0) + N(d1)).normalized(); s = W / max(.45, m.dot(N(d1))); up.append(p + m * s); lo.append(p - m * s)
    nn = N(d); poly = up + [tip + nn * .33, tip + d * .56, tip - nn * .33] + lo[::-1]
    bm = bmesh.new(); f = bm.faces.new([bm.verts.new(p + Vector((0, -D, 0))) for p in poly])
    ex = bmesh.ops.extrude_face_region(bm, geom=[f]); bmesh.ops.translate(bm, vec=(0, 2 * D, 0), verts=[g for g in ex['geom'] if isinstance(g, bmesh.types.BMVert)])
    bmesh.ops.triangulate(bm, faces=[q for q in bm.faces if len(q.verts) > 4]); bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    arrow_me.clear_geometry(); bm.to_mesh(arrow_me); bm.free()

# ----- luz -----
w = bpy.data.worlds.new('w'); S.world = w; w.use_nodes = True
w.node_tree.nodes['Background'].inputs[0].default_value = (*lin('#DB143C'), 1); w.node_tree.nodes['Background'].inputs[1].default_value = .5
def area(loc, tgt, size, e, col=(1, 1, 1)):
    l = bpy.data.lights.new('a', 'AREA'); l.energy, l.size, l.color = e, size, col; o = bpy.data.objects.new('a', l); S.collection.objects.link(o)
    o.location = loc; o.rotation_euler = (Vector(tgt) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
area((-6, -7, 8), (0, 0, 0), 4, 620); area((7, -3, 2), (0, 0, 0), 3, 330); area((0, 2, 11), (0, 3, 0), 8, 260)

# ----- câmera: colada na ponta, recua para revelar a forma da logo -----
cam = bpy.data.cameras.new('c'); co = bpy.data.objects.new('c', cam); S.collection.objects.link(co); S.camera = co
cam.sensor_fit, cam.sensor_height, cam.angle = 'VERTICAL', 36, math.radians(28)
CK = [(0, (-3.6, -4.2, -1.5), (-1.2, 0, -.55)), (.45, (-1.9, -6.6, -1.4), (.1, 0, .2)), (1.0, (.5, -19.0, .4), (.16, 0, 1.1)), (3.1, (1.4, -17.2, .8), (.12, 0, 1.0))]
def camera(t):
    for (t0, p0, q0), (t1, p1, q1) in zip(CK, CK[1:]):
        if t <= t1 or t1 == CK[-1][0]:
            u = max(0, min(1, (t - t0) / (t1 - t0))); u = u * u * (3 - 2 * u) if t1 < 3 else 1 - (1 - u) ** 2
            return Vector(p0).lerp(Vector(p1), u), Vector(q0).lerp(Vector(q1), u)
for f in range(-1, 92):
    t = f / 30; p, q = camera(t); k = .11 * math.exp(-t * 2.6)
    p += Vector((math.sin(f * 2.9), 0, math.cos(f * 3.7))) * k
    co.location = p; co.rotation_euler = (q - p).to_track_quat('-Z', 'Y').to_euler()
    co.keyframe_insert('location', frame=f + 1); co.keyframe_insert('rotation_euler', frame=f + 1)

import time
print('PRONTO', len(SHARDS), flush=True)
STEP = int(A[3]) if len(A) > 3 else 1
for f in range(F0, F1 + 1, STEP):
    t0 = time.time(); S.frame_set(f + 1); build_arrow(S); S.render.filepath = f'{OUT}/{f:03d}.jpg'
    bpy.ops.render.render(write_still=True); print('QUADRO', f, round(time.time() - t0, 1), flush=True)
