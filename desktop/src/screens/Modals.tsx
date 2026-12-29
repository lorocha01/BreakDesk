import { AlertOctagon, ShieldAlert, XCircle, Clock } from 'lucide-react';
import { t } from '../i18n';
import { formatClock, formatId } from '../lib/format';
import { controller } from '../session/controller';
import { setApp, useApp } from '../store/app';
import { LinkStage } from '../components/LinkStage';
import { RequestCard } from './Request';
import { Avatar, Modal, useNow } from '../components/ui';

/** Reserva: o pedido aparece aqui só se a janela própria dele (Request.tsx) não puder abrir. */
export function IncomingModal() {
  const inApp = useApp((s) => s.incomingInApp);
  const incoming = useApp((s) => s.incoming);
  const defaults = useApp((s) => s.settings.defaultPermissions);
  const req = incoming[0];
  if (!req || !inApp) return null;
  return (
    <div className="request-backdrop">
      <RequestCard
        key={req.sessionId}
        req={req}
        defaults={defaults}
        waiting={incoming.length - 1}
        onAccept={(p) => controller.host.accept(req.sessionId, p)}
        onReject={() => controller.host.reject(req.sessionId)}
      />
    </div>
  );
}

export function OutgoingModal() {
  const o = useApp((s) => s.outgoing);
  const back = useApp((s) => s.comeback);
  if (!o || back) return null;
  const waiting = o.status === 'sending' || o.status === 'pending';
  const close = () => controller.cancelOutgoing();
  let icon = <AlertOctagon />;
  let title: string = t.outgoing.waiting;
  let hint: string = t.outgoing.waitingHint(formatId(o.targetId));
  let tone = 'brand';
  if (o.status === 'rejected') {
    icon = <XCircle />;
    title = t.outgoing.rejected;
    hint = o.error ?? t.outgoing.rejectedHint;
    tone = 'danger';
  } else if (o.status === 'timeout') {
    icon = <Clock />;
    title = t.outgoing.timeout;
    hint = t.outgoing.timeoutHint;
    tone = 'warning';
  } else if (o.status === 'error') {
    icon = <AlertOctagon />;
    title = t.outgoing.failed;
    hint = o.error ?? t.errors.generic;
    tone = 'danger';
  }
  return (
    <Modal labelledBy="outgoing-title" testId="outgoing-modal" onClose={waiting ? undefined : close} width={420}>
      <div className="modal-body outgoing">
        {waiting ? (
          <LinkStage conn="online" calling height={112} />
        ) : (
          <div className={`outgoing-visual ${tone}`}>
            <span className="outgoing-icon">{icon}</span>
          </div>
        )}
        <div className="modal-title" id="outgoing-title" data-testid="outgoing-status" data-status={o.status}>
          {title}
        </div>
        <div className="modal-sub">{hint}</div>
        <div className="outgoing-target">
          <Avatar seed={o.targetId} />
          <div>
            <div className="recent-name">{o.targetName || t.common.unknown}</div>
            <div className="recent-meta tabular">{formatId(o.targetId)}</div>
          </div>
        </div>
      </div>
      <div className="modal-foot">
        {waiting ? (
          <button className="btn btn-secondary" onClick={close} data-testid="outgoing-cancel">
            {t.outgoing.cancel}
          </button>
        ) : (
          <>
            <button className="btn btn-secondary" onClick={close} data-testid="outgoing-close">
              {t.outgoing.close}
            </button>
            <button
              className="btn btn-primary"
              onClick={() => {
                const { targetId } = o;
                controller.cancelOutgoing();
                controller.connect(targetId);
              }}
            >
              {t.outgoing.tryAgain}
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}

/** O computador remoto reiniciou (ou alguém entrou no Windows): espera por ele e volta sozinho. */
export function ComebackModal() {
  const c = useApp((s) => s.comeback);
  const viewing = useApp((s) => !!s.viewer);
  const now = useNow();
  if (!c || viewing) return null;
  const close = () => controller.comeback.cancel();
  return (
    <Modal labelledBy="comeback-title" testId="comeback-modal" width={440}>
      <div className="modal-body outgoing">
        {c.failed ? (
          <div className="outgoing-visual warning">
            <span className="outgoing-icon">
              <Clock />
            </span>
          </div>
        ) : (
          <LinkStage conn="online" calling height={112} />
        )}
        <div className="modal-title" id="comeback-title">
          {c.failed ? t.comeback.failed(c.name) : t.comeback[c.after](c.name)}
        </div>
        <div className="modal-sub">{c.failed ? t.comeback.failedText : c.after === 'restart' ? t.comeback.restartText : t.comeback.loginText}</div>
        <div className="outgoing-target">
          <Avatar seed={c.targetId} />
          <div>
            <div className="recent-name">{c.name}</div>
            <div className="recent-meta tabular">
              {formatId(c.targetId)}
              {!c.failed && ` · ${formatClock((now - c.startedAt) / 1000)}`}
            </div>
          </div>
        </div>
      </div>
      <div className="modal-foot">
        <button className="btn btn-secondary" onClick={close} data-testid="comeback-cancel">
          {c.failed ? t.common.close : t.comeback.stop}
        </button>
        {c.failed && (
          <button
            className="btn btn-primary"
            onClick={() => {
              close();
              controller.connect(c.targetId);
            }}
          >
            {t.outgoing.tryAgain}
          </button>
        )}
      </div>
    </Modal>
  );
}

export function SecurityAlertModal() {
  const a = useApp((s) => s.securityAlert);
  if (!a) return null;
  return (
    <Modal labelledBy="sec-title" onClose={() => setApp({ securityAlert: null })} testId="security-alert">
      <div className="modal-body">
        <div className="sec-icon">
          <ShieldAlert />
        </div>
        <div className="modal-title" id="sec-title">
          {t.notif.keyChanged}
        </div>
        <p className="modal-sub">{t.errors.keyMismatch}</p>
        <div className="incoming-peer" style={{ marginTop: 16 }}>
          <div className="incoming-row">
            <span className="subtle">ID</span>
            <strong className="tabular">{formatId(a.deviceId)}</strong>
          </div>
          <div className="incoming-row">
            <span className="subtle">Esperada</span>
            <span className="mono small">{a.expected}</span>
          </div>
          <div className="incoming-row">
            <span className="subtle">Recebida</span>
            <span className="mono small danger-text">{a.got}</span>
          </div>
        </div>
        <p className="field-hint" style={{ marginTop: 14 }}>
          {t.settings.trustedKeysHint}
        </p>
      </div>
      <div className="modal-foot">
        <button className="btn btn-secondary" onClick={() => setApp({ securityAlert: null, view: 'settings' })}>
          {t.settings.sections.security}
        </button>
        <button className="btn btn-primary" onClick={() => setApp({ securityAlert: null })}>
          {t.common.close}
        </button>
      </div>
    </Modal>
  );
}
