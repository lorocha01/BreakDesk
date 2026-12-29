import { useEffect, useState } from 'react';
import { useApp } from './store/app';
import { controller } from './session/controller';
import { Shell } from './screens/Shell';
import { SessionView } from './screens/SessionView';
import { ComebackModal, IncomingModal, OutgoingModal, SecurityAlertModal } from './screens/Modals';
import { Toasts } from './components/Toasts';
import { BrandMark } from './components/ui';

export function App() {
  const sessionId = useApp((s) => s.viewer?.sessionId);
  const booted = useApp((s) => s.booted);
  // A abertura toca uma vez, inteira; o app continua carregando por trás dela.
  const [intro, setIntro] = useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const id = setTimeout(() => setIntro(false), 1250);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    void controller.boot();
  }, []);

  // Keep the indicator window in sync with host state
  useEffect(() => useApp.subscribe((s, prev) => s.host !== prev.host && controller.host.pushIndicator()), []);

  if (!booted || intro) {
    return (
      <div className="splash">
        <div className="splash-lockup">
          <BrandMark size={92} wide className="splash-logo" />
          <span className="splash-word">BreakDesk</span>
        </div>
      </div>
    );
  }

  return (
    <>
      {sessionId ? <SessionView key={sessionId} /> : <Shell />}
      <IncomingModal />
      <OutgoingModal />
      <ComebackModal />
      <SecurityAlertModal />
      <Toasts />
    </>
  );
}
