import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ApiError, ApiResult } from './api';
import type { Host } from './host';
import { loadEngine, type LoadedEngine } from './engine';

export const HostContext = createContext<Host | null>(null);

export function useHost(): Host {
  const host = useContext(HostContext);
  if (!host) throw new Error('HostContext missing');
  return host;
}

export type Resource<T> =
  | { status: 'loading'; data?: T; error?: undefined }
  | { status: 'ok'; data: T; error?: undefined }
  | { status: 'error'; data?: T; error: ApiError };

/**
 * Loads a resolver result. `reload` keeps the previous data on screen while fetching
 * (no flashing skeleton on refresh); stale responses from superseded requests are dropped.
 */
export function useResource<T>(load: (() => Promise<ApiResult<T>>) | null, deps: unknown[]) {
  const [res, setRes] = useState<Resource<T>>({ status: 'loading' });
  const seq = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const run = useCallback(async (keep: boolean) => {
    const fn = loadRef.current;
    if (!fn) return;
    const id = ++seq.current;
    setRes((prev) => ({ status: 'loading', data: keep ? prev.data : undefined }));
    const r = await fn();
    if (id !== seq.current) return;
    setRes((prev) => (r.ok ? { status: 'ok', data: r.data } : { status: 'error', error: r.error, data: prev.data }));
  }, []);

  useEffect(() => {
    void run(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const reload = useCallback(() => run(true), [run]);
  return [res, reload] as const;
}

/**
 * Wraps an async action so that repeated clicks while it runs are ignored.
 * Uses a ref, not state, because two clicks in the same tick both see the old state.
 */
export function useSingleFlight() {
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy(true);
    try {
      return await fn();
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }, []);
  return [busy, run] as const;
}

/** The in-browser engine (null until loaded). */
export function useEngine(): LoadedEngine | null {
  const [loaded, setLoaded] = useState<LoadedEngine | null>(null);
  useEffect(() => {
    let live = true;
    void loadEngine().then((l) => live && setLoaded(l));
    return () => {
      live = false;
    };
  }, []);
  return loaded;
}
