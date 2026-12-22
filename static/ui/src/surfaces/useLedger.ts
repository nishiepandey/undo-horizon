// Rules:
//  - After the user's own save, adopt the head the write returned (revision, and deployments/horizons when present).
//  - A fetched revision LOWER than the one we hold is a lagging read: ignore it and refetch once after ~1 s.
//  - A revision HIGHER than the list on screen is "someone else saved" only if it did not come from our own write.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Deployment, UndoHorizon } from '@engine/types';
import type { Api, ApiError, LedgerData, Source } from '../api';

export interface WriteHead {
  revision: number;
  deployments?: Deployment[];
  horizons?: UndoHorizon[];
}

export type RevisionKind = 'same' | 'own-newer' | 'remote-newer' | 'older';

export const LAGGING_READ_RETRY_MS = 1000;

/** Accepts the old ({revision}) and new ({revision, deployments, horizons?}) write responses. */
export function writeHead(data: unknown): WriteHead | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (typeof d.revision !== 'number') return null;
  return {
    revision: d.revision,
    ...(Array.isArray(d.deployments) ? { deployments: d.deployments as Deployment[] } : {}),
    ...(Array.isArray(d.horizons) ? { horizons: d.horizons as UndoHorizon[] } : {}),
  };
}

export function useLedger(api: Api, source: Source) {
  const [ledger, setLedger] = useState<LedgerData | undefined>(undefined);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  /** Highest revision we know exists (adopted from a read or produced by our own write). */
  const held = useRef(0);
  /** Revisions produced by this user's own writes in this session. */
  const own = useRef(new Set<number>());
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const fetchLedger = useCallback(
    async (retried = false) => {
      clearTimeout(timer.current);
      const id = ++seq.current;
      setLoading(true);
      const r = await api.listDeployments({ source });
      if (id !== seq.current) return;
      setLoading(false);
      if (!r.ok) return setError(r.error);
      setError(null);
      if (r.data.revision < held.current) {
        // A read that lags behind a write we already know about: keep what is on screen, try once more.
        if (!retried) timer.current = setTimeout(() => void fetchLedger(true), LAGGING_READ_RETRY_MS);
        return;
      }
      held.current = r.data.revision;
      setLedger(r.data);
    },
    [api, source],
  );

  useEffect(() => {
    held.current = 0;
    own.current = new Set();
    setLedger(undefined);
    void fetchLedger();
    return () => clearTimeout(timer.current);
  }, [fetchLedger]);

  /** After the user's own successful save/delete. */
  const adoptWrite = useCallback(
    (head: WriteHead | null) => {
      if (!head) return void fetchLedger();
      own.current.add(head.revision);
      held.current = Math.max(held.current, head.revision);
      if (head.deployments) {
        seq.current++; // drop any read still in flight
        setLedger({ revision: head.revision, deployments: head.deployments, ...(head.horizons ? { horizons: head.horizons } : {}) });
      } else void fetchLedger();
    },
    [fetchLedger],
  );

  /** Classifies a revision seen elsewhere (e.g. on an assessment) against the list on screen. */
  const classify = useCallback(
    (rev: number): RevisionKind => {
      const shown = ledger?.revision ?? 0;
      if (rev === shown) return 'same';
      if (rev < shown) return 'older';
      return own.current.has(rev) || rev <= held.current ? 'own-newer' : 'remote-newer';
    },
    [ledger],
  );

  /** After sample create/reset/remove the revision may legitimately restart; forget what we held. */
  const resetFloor = useCallback(() => {
    held.current = 0;
    own.current = new Set();
  }, []);

  return { ledger, error, loading, reload: fetchLedger, adoptWrite, classify, resetFloor };
}
