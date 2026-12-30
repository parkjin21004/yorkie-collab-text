'use client';

import { useCallback, useEffect, useState } from 'react';
import yorkie, { StreamConnectionStatus, type Document as YorkieDocument } from '@yorkie-js/sdk';
import {
  aggregateLobbyRooms,
  LOBBY_DOC_KEY,
  type LobbyDocRoot,
  type LobbyPresence,
  type RoomSummary,
} from '@/lib/limits';
import { getOrCreateSessionIdentity } from '@/lib/user-identity';

interface UseYorkieLobbyOptions {
  apiKey: string;
  rpcAddr: string;
}

export interface UseYorkieLobbyResult {
  openRooms: RoomSummary[];
  savedRooms: RoomSummary[];
  trackedDocCount: number;
  connected: boolean;
  loading: boolean;
  missingApiKey: boolean;
  error: Error | null;
  retry: () => void;
}

export function useYorkieLobby({ apiKey, rpcAddr }: UseYorkieLobbyOptions): UseYorkieLobbyResult {
  const [openRooms, setOpenRooms] = useState<RoomSummary[]>([]);
  const [savedRooms, setSavedRooms] = useState<RoomSummary[]>([]);
  const [trackedDocCount, setTrackedDocCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(Boolean(apiKey));
  const [error, setError] = useState<Error | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const retry = useCallback(() => {
    setRetryCount((c) => c + 1);
  }, []);

  useEffect(() => {
    if (!apiKey) {
      setLoading(false);
      setConnected(false);
      setError(null);
      return;
    }

    let cancelled = false;
    let activated = false;
    let attached = false;
    const unsubs: Array<() => void> = [];

    setLoading(true);
    setError(null);

    const identity = getOrCreateSessionIdentity();
    const client = new yorkie.Client({
      rpcAddr: rpcAddr || 'https://api.yorkie.dev',
      apiKey,
      syncLoopDuration: 200,
      reconnectStreamDelay: 1000,
    });

    const lobbyDoc = new yorkie.Document<LobbyDocRoot, LobbyPresence>(LOBBY_DOC_KEY);

    const recompute = (doc: YorkieDocument<LobbyDocRoot, LobbyPresence>) => {
      if (cancelled) return;
      const root = doc.getRoot();
      const presences = doc.getPresences();
      const summary = aggregateLobbyRooms(root.rooms, presences);
      setOpenRooms(summary.openRooms);
      setSavedRooms(summary.savedRooms);
      setTrackedDocCount(summary.trackedKeys.size);
    };

    const handleBeforeUnload = () => {
      if (activated) {
        void client.deactivate({ keepalive: true }).catch(() => {});
      }
    };

    window.addEventListener('pagehide', handleBeforeUnload);
    window.addEventListener('beforeunload', handleBeforeUnload);

    const connect = async () => {
      try {
        await client.activate();
        activated = true;

        if (cancelled) {
          await client.deactivate().catch(() => {});
          return;
        }

        unsubs.push(
          lobbyDoc.subscribe('presence', () => {
            recompute(lobbyDoc);
          }),
        );

        unsubs.push(
          lobbyDoc.subscribe((event) => {
            if (
              event.type === 'remote-change' ||
              event.type === 'local-change' ||
              event.type === 'snapshot'
            ) {
              recompute(lobbyDoc);
            }
          }),
        );

        unsubs.push(
          lobbyDoc.subscribe('connection', (event) => {
            if (!cancelled) {
              setConnected(event.value === StreamConnectionStatus.Connected);
            }
          }),
        );

        await client.attach(lobbyDoc, {
          initialRoot: { rooms: {} },
          initialPresence: {
            roomKey: null,
            name: identity.name,
            color: identity.color,
            joinedAt: Date.now(),
          },
        });
        attached = true;

        if (cancelled) {
          await client.detach(lobbyDoc).catch(() => {});
          await client.deactivate().catch(() => {});
          return;
        }

        // Clean up abandoned 0-character entries once on lobby load
        const initialSummary = aggregateLobbyRooms(
          lobbyDoc.getRoot().rooms,
          lobbyDoc.getPresences(),
        );
        if (!lobbyDoc.getRoot().rooms || initialSummary.staleEmptyKeys.length > 0) {
          lobbyDoc.update((root) => {
            if (!root.rooms) {
              root.rooms = {};
              return;
            }
            for (const staleKey of initialSummary.staleEmptyKeys) {
              delete root.rooms[staleKey];
            }
          }, 'prune stale empty rooms');
        }

        recompute(lobbyDoc);
        setConnected(true);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setError(
          err instanceof Error ? err : new Error('실시간 방 목록에 연결하는 중 오류가 발생했어요.'),
        );
        setConnected(false);
        setLoading(false);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', handleBeforeUnload);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      for (const unsub of unsubs) {
        unsub();
      }
      const teardown = async () => {
        try {
          if (attached && client.hasDocument(LOBBY_DOC_KEY)) {
            await client.detach(lobbyDoc);
          }
        } catch {
          // Ignore detach error on unmount
        }
        try {
          if (activated) {
            await client.deactivate();
          }
        } catch {
          // Ignore deactivate error on unmount
        }
      };
      void teardown();
    };
  }, [apiKey, rpcAddr, retryCount]);

  return {
    openRooms,
    savedRooms,
    trackedDocCount,
    connected,
    loading,
    missingApiKey: !apiKey,
    error,
    retry,
  };
}
