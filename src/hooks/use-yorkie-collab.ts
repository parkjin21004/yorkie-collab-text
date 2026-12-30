'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import yorkie, {
  DocStatus,
  DocSyncStatus,
  StreamConnectionStatus,
  type Client as YorkieClient,
  type Document as YorkieDocument,
  type Text as YorkieText,
  type TextPosStructRange,
} from '@yorkie-js/sdk';
import {
  aggregateLobbyRooms,
  DEFAULT_MAX_DOC_COUNT,
  DEFAULT_MAX_DOC_LENGTH,
  LOBBY_DOC_KEY,
  type LobbyDocRoot,
  type LobbyPresence,
} from '@/lib/limits';
import { truncateSurrogateSafe, type SelectionDirection } from '@/lib/text-sync';
import type { UserIdentity } from '@/lib/user-identity';

export type CollabDoc = {
  content: YorkieText;
  /** Legacy plain-string field from v0.1; migrated into `content` CRDT Text on first open. */
  text?: string;
};

export type UserPresence = {
  name: string;
  color: string;
  selection: TextPosStructRange | null;
  selectionDirection: SelectionDirection;
};

export interface PeerPresence {
  clientID: string;
  presence: UserPresence;
}

export type SyncState = 'synced' | 'syncing' | 'sync-failed';

interface UseYorkieCollabOptions {
  docKey: string;
  apiKey: string;
  rpcAddr: string;
  identity: UserIdentity;
  maxDocCount?: number;
  maxDocLength?: number;
}

export interface UseYorkieCollabResult {
  doc: YorkieDocument<CollabDoc, UserPresence> | null;
  clientID: string | null;
  presences: PeerPresence[];
  connection: StreamConnectionStatus;
  syncStatus: SyncState;
  loading: boolean;
  error: Error | null;
  roomLimitExceeded: boolean;
  trackedDocCount: number;
  isRemoved: boolean;
  retry: () => void;
  updatePresenceIdentity: (next: UserIdentity) => void;
  reportRoomCharCount: (charCount: number) => void;
  deleteDocument: () => Promise<void>;
}

const LOBBY_META_DEBOUNCE_MS = 2_000;

export function useYorkieCollab({
  docKey,
  apiKey,
  rpcAddr,
  identity,
  maxDocCount = DEFAULT_MAX_DOC_COUNT,
  maxDocLength = DEFAULT_MAX_DOC_LENGTH,
}: UseYorkieCollabOptions): UseYorkieCollabResult {
  const [doc, setDoc] = useState<YorkieDocument<CollabDoc, UserPresence> | null>(null);
  const [clientID, setClientID] = useState<string | null>(null);
  const [presences, setPresences] = useState<PeerPresence[]>([]);
  const [connection, setConnection] = useState<StreamConnectionStatus>(
    StreamConnectionStatus.Disconnected,
  );
  const [syncStatus, setSyncStatus] = useState<SyncState>('syncing');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [roomLimitExceeded, setRoomLimitExceeded] = useState(false);
  const [trackedDocCount, setTrackedDocCount] = useState(0);
  const [isRemoved, setIsRemoved] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const identityRef = useRef<UserIdentity>(identity);
  identityRef.current = identity;

  const clientRef = useRef<YorkieClient | null>(null);
  const docRef = useRef<YorkieDocument<CollabDoc, UserPresence> | null>(null);
  const lobbyDocRef = useRef<YorkieDocument<LobbyDocRoot, LobbyPresence> | null>(null);
  const lobbySyncTimerRef = useRef<number | null>(null);
  const latestReportedCountRef = useRef<number | null>(null);

  const retry = useCallback(() => {
    setRetryCount((c) => c + 1);
  }, []);

  const flushLobbyCharCount = useCallback(
    (charCount: number) => {
      const lobbyDoc = lobbyDocRef.current;
      if (!lobbyDoc || lobbyDoc.getStatus() !== DocStatus.Attached) return;
      try {
        const now = Date.now();
        lobbyDoc.update((root) => {
          if (!root.rooms) {
            root.rooms = {};
          }
          const existing = root.rooms[docKey];
          if (charCount <= 0 && !existing) {
            return;
          }
          root.rooms[docKey] = {
            key: docKey,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
            charCount: Math.max(0, charCount),
          };
        });
      } catch {
        // Ignore transient lobby update error during detach
      }
    },
    [docKey],
  );

  const reportRoomCharCount = useCallback(
    (charCount: number) => {
      latestReportedCountRef.current = charCount;
      if (lobbySyncTimerRef.current !== null) {
        window.clearTimeout(lobbySyncTimerRef.current);
      }
      lobbySyncTimerRef.current = window.setTimeout(() => {
        lobbySyncTimerRef.current = null;
        if (latestReportedCountRef.current !== null) {
          flushLobbyCharCount(latestReportedCountRef.current);
        }
      }, LOBBY_META_DEBOUNCE_MS);
    },
    [flushLobbyCharCount],
  );

  const updatePresenceIdentity = useCallback((next: UserIdentity) => {
    identityRef.current = next;
    const activeDoc = docRef.current;
    if (activeDoc && activeDoc.getStatus() === DocStatus.Attached) {
      try {
        activeDoc.update((_, presence) => {
          presence.set({
            name: next.name,
            color: next.color,
          });
        });
      } catch {
        // Ignore if document is detaching
      }
    }
    const activeLobby = lobbyDocRef.current;
    if (activeLobby && activeLobby.getStatus() === DocStatus.Attached) {
      try {
        activeLobby.update((_, presence) => {
          presence.set({
            name: next.name,
            color: next.color,
          });
        });
      } catch {
        // Ignore if lobby is detaching
      }
    }
  }, []);

  const deleteDocument = useCallback(async () => {
    const client = clientRef.current;
    const activeDoc = docRef.current;
    const activeLobby = lobbyDocRef.current;
    if (!client || !activeDoc) return;

    if (lobbySyncTimerRef.current !== null) {
      window.clearTimeout(lobbySyncTimerRef.current);
      lobbySyncTimerRef.current = null;
    }
    latestReportedCountRef.current = null;

    if (activeLobby && activeLobby.getStatus() === DocStatus.Attached) {
      try {
        activeLobby.update((root, presence) => {
          if (root.rooms && root.rooms[docKey]) {
            delete root.rooms[docKey];
          }
          presence.set({ roomKey: null });
        }, 'delete room metadata');
        await client.sync(activeLobby);
      } catch {
        // Continue removing the room document even if lobby sync hits a hiccup
      }
    }

    if (activeDoc.getStatus() === DocStatus.Attached) {
      await client.remove(activeDoc);
    }
    docRef.current = null;
    setIsRemoved(true);
  }, [docKey]);

  useEffect(() => {
    if (!docKey) {
      setError(new Error('문서 키가 비어 있습니다.'));
      setLoading(false);
      return;
    }

    if (!apiKey) {
      setError(
        new Error(
          'Yorkie API 키가 설정되지 않았습니다. 환경 변수 YORKIE_API_KEY(또는 NEXT_PUBLIC_YORKIE_API_KEY)를 설정해 주세요.',
        ),
      );
      setLoading(false);
      return;
    }

    let cancelled = false;
    let activated = false;
    let lobbyAttached = false;
    let roomAttached = false;
    const unsubs: Array<() => void> = [];

    setLoading(true);
    setError(null);
    setRoomLimitExceeded(false);
    setIsRemoved(false);
    setDoc(null);
    setClientID(null);
    setPresences([]);
    setConnection(StreamConnectionStatus.Disconnected);
    setSyncStatus('syncing');

    const client = new yorkie.Client({
      rpcAddr: rpcAddr || 'https://api.yorkie.dev',
      apiKey,
      syncLoopDuration: 50,
      reconnectStreamDelay: 1000,
    });
    clientRef.current = client;

    const lobbyDoc = new yorkie.Document<LobbyDocRoot, LobbyPresence>(LOBBY_DOC_KEY);
    const newDoc = new yorkie.Document<CollabDoc, UserPresence>(docKey);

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

        // 1. Attach lobby document first (with roomKey: null) to verify maxDocCount before creating a new room
        await client.attach(lobbyDoc, {
          initialRoot: { rooms: {} },
          initialPresence: {
            roomKey: null,
            name: identityRef.current.name,
            color: identityRef.current.color,
            joinedAt: Date.now(),
          },
        });
        lobbyAttached = true;

        if (cancelled) {
          await client.detach(lobbyDoc).catch(() => {});
          await client.deactivate().catch(() => {});
          return;
        }

        const myClientID = client.getID() ?? null;
        const summary = aggregateLobbyRooms(
          lobbyDoc.getRoot().rooms,
          lobbyDoc.getPresences(),
          Date.now(),
          myClientID,
        );

        // Clean up any stale 0-char abandoned entries before enforcing room cap
        if (!lobbyDoc.getRoot().rooms || summary.staleEmptyKeys.length > 0) {
          lobbyDoc.update((root) => {
            if (!root.rooms) {
              root.rooms = {};
              return;
            }
            for (const staleKey of summary.staleEmptyKeys) {
              delete root.rooms[staleKey];
            }
          }, 'prune stale empty rooms');
        }

        const isExistingRoom = summary.trackedKeys.has(docKey);
        setTrackedDocCount(summary.trackedKeys.size);

        if (!isExistingRoom && summary.trackedKeys.size >= maxDocCount) {
          // Block creating a new room beyond maxDocCount before client.attach(newDoc) is ever called
          setRoomLimitExceeded(true);
          setLoading(false);
          await client.detach(lobbyDoc).catch(() => {});
          lobbyAttached = false;
          await client.deactivate().catch(() => {});
          activated = false;
          return;
        }

        // Admitted! Announce active presence in the lobby right away
        const joinedAt = Date.now();
        lobbyDoc.update((_, presence) => {
          presence.set({
            roomKey: docKey,
            name: identityRef.current.name,
            color: identityRef.current.color,
            joinedAt,
          });
        });
        lobbyDocRef.current = lobbyDoc;

        // 2. Subscribe & attach the actual room document
        unsubs.push(
          newDoc.subscribe('presence', () => {
            if (!cancelled) {
              setPresences(newDoc.getPresences());
            }
          }),
        );

        unsubs.push(
          newDoc.subscribe('connection', (event) => {
            if (!cancelled) {
              setConnection(event.value);
            }
          }),
        );

        unsubs.push(
          newDoc.subscribe('sync', (event) => {
            if (!cancelled) {
              setSyncStatus(event.value === DocSyncStatus.Synced ? 'synced' : 'sync-failed');
            }
          }),
        );

        unsubs.push(
          newDoc.subscribe('status', (event) => {
            if (!cancelled && event.value.status === DocStatus.Removed) {
              docRef.current = null;
              setIsRemoved(true);
            }
          }),
        );

        unsubs.push(
          newDoc.subscribe((event) => {
            if (!cancelled && event.type === 'local-change' && event.value.operations.length > 0) {
              setSyncStatus('syncing');
            }
          }),
        );

        await client.attach(newDoc, {
          initialRoot: { content: new yorkie.Text() },
          initialPresence: {
            name: identityRef.current.name,
            color: identityRef.current.color,
            selection: null,
            selectionDirection: 'none',
          },
        });
        roomAttached = true;

        if (cancelled) {
          await client.detach(newDoc).catch(() => {});
          await client.detach(lobbyDoc).catch(() => {});
          await client.deactivate().catch(() => {});
          return;
        }

        // Ensure CRDT Text exists & migrate legacy v0.1 plain-string `root.text` if present
        const currentRoot = newDoc.getRoot();
        const hasValidContent =
          currentRoot.content && typeof currentRoot.content.edit === 'function';
        const hasLegacyText = typeof currentRoot.text === 'string' && currentRoot.text.length > 0;

        if (!hasValidContent || (hasLegacyText && currentRoot.content.length === 0)) {
          newDoc.update((root) => {
            if (!root.content || typeof root.content.edit !== 'function') {
              root.content = new yorkie.Text();
            }
            if (
              typeof root.text === 'string' &&
              root.text.length > 0 &&
              root.content.length === 0
            ) {
              const safeLegacy = truncateSurrogateSafe(root.text, maxDocLength).text;
              root.content.edit(0, 0, safeLegacy);
              delete root.text;
            }
          }, 'initialize CRDT text');
        }

        const initialCharCount = newDoc.getRoot().content?.length ?? 0;
        latestReportedCountRef.current = initialCharCount;
        if (initialCharCount > 0 || lobbyDoc.getRoot().rooms?.[docKey]) {
          flushLobbyCharCount(initialCharCount);
        }

        docRef.current = newDoc;
        setClientID(myClientID);
        setPresences(newDoc.getPresences());
        setConnection(StreamConnectionStatus.Connected);
        setSyncStatus('synced');
        setDoc(newDoc);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        const normalized =
          err instanceof Error ? err : new Error('문서에 연결하는 중 오류가 발생했습니다.');
        setError(normalized);
        setLoading(false);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (lobbySyncTimerRef.current !== null) {
        window.clearTimeout(lobbySyncTimerRef.current);
        lobbySyncTimerRef.current = null;
      }

      const activeDoc = docRef.current;
      const activeLobby = lobbyDocRef.current;
      docRef.current = null;
      lobbyDocRef.current = null;
      clientRef.current = null;

      window.removeEventListener('pagehide', handleBeforeUnload);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      for (const unsub of unsubs) {
        unsub();
      }

      const teardown = async () => {
        // Flush latest char count (or remove 0-char untouched entry if sole participant) before detaching lobby
        try {
          if (
            activeLobby &&
            lobbyAttached &&
            activeLobby.getStatus() === DocStatus.Attached &&
            activeDoc &&
            activeDoc.getStatus() === DocStatus.Attached
          ) {
            const finalLen = activeDoc.getRoot().content?.length ?? 0;
            const myId = client.getID();
            const otherPeersInRoom = activeDoc.getPresences().some((p) => p.clientID !== myId);

            activeLobby.update((root, presence) => {
              presence.set({ roomKey: null });
              if (!root.rooms) {
                root.rooms = {};
              }
              if (finalLen === 0 && !otherPeersInRoom) {
                delete root.rooms[docKey];
              } else if (finalLen > 0) {
                const prev = root.rooms[docKey];
                root.rooms[docKey] = {
                  key: docKey,
                  createdAt: prev?.createdAt ?? Date.now(),
                  updatedAt: Date.now(),
                  charCount: finalLen,
                };
              }
            });
          }
        } catch {
          // Ignore final metadata flush error during unmount
        }

        try {
          if (roomAttached && client.hasDocument(docKey)) {
            await client.detach(newDoc);
          }
        } catch {
          // Ignore detach errors on unmount
        }
        try {
          if (lobbyAttached && client.hasDocument(LOBBY_DOC_KEY)) {
            await client.detach(lobbyDoc);
          }
        } catch {
          // Ignore lobby detach errors on unmount
        }
        try {
          if (activated) {
            await client.deactivate();
          }
        } catch {
          // Ignore deactivate errors on unmount
        }
      };
      void teardown();
    };
  }, [docKey, apiKey, rpcAddr, maxDocCount, maxDocLength, retryCount, flushLobbyCharCount]);

  return {
    doc,
    clientID,
    presences,
    connection,
    syncStatus,
    loading,
    error,
    roomLimitExceeded,
    trackedDocCount,
    isRemoved,
    retry,
    updatePresenceIdentity,
    reportRoomCharCount,
    deleteDocument,
  };
}
