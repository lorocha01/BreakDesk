import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { MonitorUp, Monitor } from 'lucide-react';

/**
 * A marca da Breakup em movimento: a seta da logo atravessa as barras.
 * Aqui ela mostra o estado real da ligação deste computador com o outro:
 *  - sem servidor: parada antes da primeira barra;
 *  - conectada ao servidor: chega ao meio do caminho;
 *  - a cada dígito do ID digitado, avança e rompe a próxima barra; com 9, a seta fecha.
 * Não anima em repouso: esta tela também é capturada e transmitida quando alguém a acessa.
 */

type Point = [number, number];

/** Geometria tirada da logo original (0..1 na largura e na altura). */
const ARROW: Point[] = [
  [0, 0.86],
  [0.275, 0.55],
  [0.385, 0.76],
  [0.61, 0.36],
  [0.68, 0.51],
  [1, 0.17],
];
/** Centro de cada barra. */
const BARS = [0.168, 0.318, 0.469, 0.62, 0.771];

const REST = { offline: 0.09, connecting: 0.09, online: 0.42 } as const;

export function LinkStage({
  conn,
  digits = 0,
  progress,
  calling = false,
  beat,
  from,
  to,
  height = 140,
}: {
  conn: 'offline' | 'connecting' | 'online';
  /** Quantos dos 9 dígitos do ID já foram digitados. */
  digits?: number;
  /** Fixa quanto da linha está percorrido (0 a 1), no lugar do estado da conexão. */
  progress?: number;
  /** Pedido de conexão em andamento. */
  calling?: boolean;
  /** Muda a cada resposta do servidor: um pulso percorre a parte já ligada. */
  beat?: number | null;
  from?: ReactNode;
  to?: ReactNode;
  height?: number;
}) {
  const uid = useId();
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const g = useMemo(() => (w ? geometry(w, height, !!from) : null), [w, height, !!from]);
  const online = conn === 'online';
  const lit = progress ?? (calling ? 1 : online ? REST.online + (1 - REST.online) * (Math.min(digits, 9) / 9) : REST[conn]);
  const state = calling ? 'calling' : conn;

  return (
    <div className={`link-stage ${state}${lit >= 1 ? ' ready' : ''}`} ref={box} style={{ height }} aria-hidden>
      {g && (
        <svg width={w} height={height} viewBox={`0 0 ${w} ${height}`}>
          <defs>
            <linearGradient id={`${uid}u`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" className="ls-fade" />
              <stop offset="1" className="ls-solid" />
            </linearGradient>
            <linearGradient id={`${uid}d`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" className="ls-solid" />
              <stop offset="1" className="ls-fade" />
            </linearGradient>
          </defs>
          {g.bars.map((b, i) => (
            <g key={i} className={`ls-bar${lit >= b.at ? ' broken' : ''}`}>
              <g className="up">
                <polygon points={b.up} fill={`url(#${uid}u)`} />
                <polyline points={b.cut} />
              </g>
              <g className="down">
                <polygon points={b.down} fill={`url(#${uid}d)`} />
                <polyline points={b.cut} />
              </g>
            </g>
          ))}
          <path className="ls-track" d={g.d} />
          <path className="ls-line" d={g.d} pathLength={1} style={{ strokeDashoffset: 1 - lit }} />
          <polygon className="ls-head" points="0,0 -20,-10 -20,10" style={{ transform: `translate(${g.tip[0]}px, ${g.tip[1]}px) rotate(${g.angle}deg)` }} />
          {(calling || conn === 'connecting' || (online && beat != null)) && (
            <circle key={state === 'online' ? `b${beat}` : state} className="ls-pulse" r={4.5} style={{ offsetPath: `path('${g.d}')`, '--to': `${lit * 100}%` } as CSSProperties} />
          )}
        </svg>
      )}
      {from && (
        <span className="ls-node from">
          <Monitor />
          <span>{from}</span>
        </span>
      )}
      {to && (
        <span className="ls-node to">
          <MonitorUp />
          <span>{to}</span>
        </span>
      )}
    </div>
  );
}

/** `named`: reserva as pontas para os nomes dos dois computadores. */
function geometry(w: number, h: number, named: boolean) {
  const left = named ? Math.min(206, w * 0.25) : 26;
  const right = named ? Math.min(186, w * 0.24) : 34;
  const sx = (x: number) => left + x * (w - left - right);
  const pts = ARROW.map(([x, y]): Point => [sx(x), y * h]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const yAt = (x: number) => {
    const i = Math.max(1, pts.findIndex((p) => p[0] >= x));
    const [a, b] = [pts[i - 1], pts[i]];
    return a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
  };
  const seg = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
  const total = seg.reduce((a, b) => a + b, 0);
  /** Fração do comprimento da linha percorrida até `x`. */
  const at = (x: number) => {
    let len = 0;
    for (let i = 1; i < pts.length; i++) {
      if (x <= pts[i][0]) return (len + seg[i - 1] * ((x - pts[i - 1][0]) / (pts[i][0] - pts[i - 1][0]))) / total;
      len += seg[i - 1];
    }
    return 1;
  };
  const half = Math.max(9, Math.min(21, (w - left - right) * 0.03));
  const bars = BARS.map((c) => {
    const [l, r] = [sx(c) - half, sx(c) + half];
    // O corte acompanha a linha, inclusive quando há um vértice dela dentro da barra.
    const cut: Point[] = [[l, yAt(l)], ...pts.filter((p) => p[0] > l && p[0] < r), [r, yAt(r)]];
    const s = (p: Point[]) => p.map((q) => q.map((n) => n.toFixed(1)).join(',')).join(' ');
    return { at: at(sx(c)), cut: s(cut), up: s([[r, -12], [l, -12], ...cut]), down: s([[r, h + 12], [l, h + 12], ...cut]) };
  });
  const [p, q] = pts.slice(-2);
  return { d, bars, tip: q, angle: (Math.atan2(q[1] - p[1], q[0] - p[0]) * 180) / Math.PI };
}
