import { useEffect } from 'react';
import { useApp } from './store/app';
import { controller } from './session/controller';
import { Shell } from './screens/Shell';
import { SessionView } from './screens/SessionView';
import { IncomingModal, OutgoingModal, SecurityAlertModal } from './screens/Modals';
import { Toasts } from './components/Toasts';
import { BrandMark } from './components/ui';

export function App() {
  const hasViewer = useApp((s) => !!s.viewer);
  const booted = useApp((s) => s.booted);

  useEffect(() => {
    void controller.boot();
  }, []);

  // Keep the indicator window in sync with host state
  useEffect(() => useApp.subscribe((s, prev) => s.host !== prev.host && controller.host.pushIndicator()), []);

  if (!booted) {
    return (
      <div className="splash">
        <BrandMark size={72} className="splash-logo" />
      </div>
    );
  }

  return (
    <>
      {hasViewer ? <SessionView /> : <Shell />}
      <IncomingModal />
      <OutgoingModal />
      <SecurityAlertModal />
      <Toasts />
    </>
  );
}
