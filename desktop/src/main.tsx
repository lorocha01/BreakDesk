import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/space-grotesk';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/layout.css';
import './styles/session.css';
import './styles/deck.css';
import './styles/wall.css';
import './styles/usage.css';
import { App } from './App';
import { Indicator } from './screens/Indicator';
import { RequestWindow } from './screens/Request';
import { isTauri } from './platform';
import { applyTheme } from './theme';
import { platform } from './platform';

// Erros não tratados vão para o log do app (diagnóstico em computadores reais).
window.addEventListener('error', (e) => platform.log?.('error', `js: ${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => platform.log?.('error', `promise: ${String(e.reason)}`));

// Atalhos do navegador embutido: recarregar a página derrubaria a sessão.
if (isTauri) {
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F5' || (e.ctrlKey && !e.altKey && ['r', 'p', 'g', 'j', 'u'].includes(e.key.toLowerCase()))) e.preventDefault();
  });
}

/** Janelas auxiliares carregam a mesma página; o rótulo (ou o hash) diz qual é cada uma. */
function windowLabel(): string {
  const hash = /^#\/(indicator|request)/.exec(location.hash)?.[1];
  if (hash || !isTauri) return hash ?? 'main';
  const meta = (window as unknown as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata;
  return meta?.currentWindow?.label ?? 'main';
}

async function start() {
  applyTheme('system');
  const root = createRoot(document.getElementById('root')!);
  const label = windowLabel();
  if (label === 'indicator') return root.render(<Indicator />);
  if (label === 'request') return root.render(<RequestWindow />);
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
