import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

function inForge(): boolean {
  const g = globalThis as unknown as { __bridge?: { callBridge?: unknown } };
  return typeof g.__bridge?.callBridge === 'function';
}

async function boot() {
  const root = createRoot(document.getElementById('root')!);
  if (inForge()) {
    const host = await (await import('./forgeHost')).createForgeHost();
    root.render(
      <StrictMode>
        <App host={host} />
      </StrictMode>,
    );
  } else if (import.meta.env.DEV) {
    // `import.meta.env.DEV` is false in `vite build`, so none of this ships to Forge.
    const { DevRoot } = await import('./dev/DevRoot');
    root.render(
      <StrictMode>
        <DevRoot />
      </StrictMode>,
    );
  } else {
    root.render(<p role="alert">Undo Horizon runs inside Jira. Open it from a project page or an issue.</p>);
  }
}

void boot();
