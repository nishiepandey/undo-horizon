// Forge host: resolvers through @forge/bridge `invoke`, context from `view.getContext()`.
import { invoke, router, view } from '@forge/bridge';
import { createApi } from './api';
import { surfaceFromExtension, type Host } from './host';

export async function createForgeHost(): Promise<Host> {
  // Loads ADS design tokens and sets data-color-mode, so the CSS variables follow Jira's theme.
  await view.theme.enable().catch(() => undefined);
  const ctx = await view.getContext();
  const surface = surfaceFromExtension(ctx.extension as Record<string, unknown>);
  const api = createApi((name, payload) => invoke(name, payload ?? {}));
  return {
    api,
    surface,
    openPath(path) {
      void router.open(path).catch(() => undefined);
    },
  };
}
