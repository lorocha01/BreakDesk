import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { FolderOpen, MessageSquare, MousePointer2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LinkStage } from '../components/LinkStage';
import { useNow } from '../components/ui';
import { t } from '../i18n';
import { formatId } from '../lib/format';
import type { Permissions } from '../net/protocol';
import type { IncomingRequest } from '../store/app';

/** Tempo até o pedido expirar: o do servidor (aceite antes de conectar) ou o do núcleo (senha). */
const LIFETIME_S = { attended: 60, password: 180 } as const;
/** Ignora um clique que já estava a caminho quando a janela surgiu sob o mouse. */
const GUARD_MS = 400;

const PERMS = [
  ['input', <MousePointer2 />, t.incoming.tileInput, t.incoming.permInput],
  ['files', <FolderOpen />, t.incoming.tileFiles, t.incoming.permFiles],
  ['chat', <MessageSquare />, t.incoming.tileChat, t.incoming.permChat],
] as const;

type Answer = 'accepted' | 'rejected' | null;

export function RequestCard({
  req,
  defaults,
  waiting,
  onAccept,
  onReject,
}: {
  req: IncomingRequest;
  defaults: Permissions;
  /** Outros pedidos na fila. */
  waiting: number;
  onAccept: (p: Permissions) => void;
  onReject: () => void;
}) {
  const [perms, setPerms] = useState(defaults);
  const [answer, setAnswer] = useState<Answer>(null);
  const shownAt = useRef(Date.now());
  const now = useNow(500);
  const total = LIFETIME_S[req.mode === 'password' ? 'password' : 'attended'];
  const left = Math.max(0, Math.ceil(total - (now - req.receivedAt) / 1000));
  const v = req.viewer;

  const reply = (a: 'accepted' | 'rejected') => {
    if (answer || Date.now() - shownAt.current < GUARD_MS) return;
    setAnswer(a);
    if (a === 'accepted') onAccept(perms);
    else onReject();
  };

  return (
    <div className={`request ${answer ?? ''}`} role="alertdialog" aria-labelledby="request-title" data-testid="incoming-modal">
      <div className="request-stage" data-tauri-drag-region>
        {/* A linha chega até a última barra e espera: quem a rompe é o aceite. */}
        <LinkStage conn="online" progress={answer === 'accepted' ? 1 : answer === 'rejected' ? 0.06 : 0.7} height={112} />
        <span className="request-drain" style={{ '--life': `${total}s`, '--gone': `${(shownAt.current - req.receivedAt) / -1000}s` } as CSSProperties} aria-hidden />
      </div>
      <div className="request-body">
        <h1 id="request-title">
          {v.name || t.common.unknown}
          <span>{t.incoming.wants}</span>
        </h1>
        <div className="request-who">
          <span className="tabular">ID {formatId(v.deviceId)}</span>
          <span className={req.known ? 'known' : 'new'}>
            {req.known ? <ShieldCheck /> : <ShieldAlert />}
            {req.known ? t.incoming.knownKey : t.incoming.newKey}
          </span>
        </div>
        <p className="request-note">{req.known ? (req.mode === 'password' ? t.incoming.subtitlePassword : t.incoming.warning) : t.incoming.newKeyHint}</p>

        <div className="request-perms" role="group" aria-label={t.incoming.permissions}>
          {PERMS.map(([k, icon, label, full]) => (
            <button key={k} aria-pressed={perms[k]} aria-label={full} title={full} disabled={!!answer} onClick={() => setPerms({ ...perms, [k]: !perms[k] })} data-testid={`perm-${k}`}>
              {icon}
              {label}
            </button>
          ))}
        </div>
        <p className="request-always">{t.incoming.always}</p>

        <div className="request-actions">
          <button className="btn btn-secondary btn-lg" onClick={() => reply('rejected')} disabled={!!answer} data-testid="incoming-reject">
            {t.incoming.reject}
          </button>
          <button className="btn btn-success btn-lg" onClick={() => reply('accepted')} disabled={!!answer} data-testid="incoming-accept">
            {answer === 'accepted' ? t.incoming.accepted : t.incoming.accept}
          </button>
        </div>
        <div className="request-foot">
          <span className="mono" title={t.incoming.fingerprint}>
            {v.fingerprint}
          </span>
          <span className="tabular">{waiting > 0 ? t.incoming.waiting(waiting) : t.incoming.expires(left)}</span>
        </div>
      </div>
    </div>
  );
}

export interface RequestState {
  req: IncomingRequest | null;
  defaults: Permissions;
  waiting: number;
}

/** Janela própria do pedido de acesso: só o cartão, por cima de tudo, sem abrir o aplicativo. */
export function RequestWindow() {
  const [st, setSt] = useState<RequestState | null>(null);
  const [leaving, setLeaving] = useState(false);
  const accepted = useRef(false);

  useEffect(() => {
    document.documentElement.classList.add('indicator-root');
    document.documentElement.dataset.theme = 'dark';
    let un: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void listen<RequestState>('request://state', (e) => {
      clearTimeout(timer);
      if (e.payload.req) {
        accepted.current = false;
        setLeaving(false);
        setSt(e.payload);
        return;
      }
      // Respondido ou expirado: deixa a linha romper a última barra antes de sair.
      timer = setTimeout(
        () => {
          setLeaving(true);
          timer = setTimeout(() => {
            setSt(null);
            void getCurrentWindow().hide().catch(() => {});
          }, 200);
        },
        accepted.current ? 900 : 260,
      );
    }).then((u) => {
      un = u;
      void emit('request://hello', {});
    });
    return () => {
      un?.();
      clearTimeout(timer);
    };
  }, []);

  // Fechar a janela (Alt+F4) é uma resposta: não deixa um pedido pendente escondido.
  const pending = st?.req?.sessionId;
  useEffect(() => {
    if (!pending) return;
    const un = getCurrentWindow().listen('tauri://close-requested', () => void emit('request://reject', { sessionId: pending }));
    return () => void un.then((u) => u());
  }, [pending]);

  if (!st?.req) return null;
  const { sessionId } = st.req;
  return (
    <div className={`led request-led${leaving ? ' leaving' : ''}`}>
      <span className="led-glow" aria-hidden>
        <i />
      </span>
      <span className="led-ring" aria-hidden>
        <i />
      </span>
      <RequestCard
        key={sessionId}
        req={st.req}
        defaults={st.defaults}
        waiting={st.waiting}
        onAccept={(permissions) => {
          accepted.current = true;
          void emit('request://accept', { sessionId, permissions });
        }}
        onReject={() => void emit('request://reject', { sessionId })}
      />
    </div>
  );
}
