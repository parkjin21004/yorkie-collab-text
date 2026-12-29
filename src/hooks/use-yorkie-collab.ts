'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import yorkie, {
  DocSyncStatus,
  StreamConnectionStatus,
  type Document as YorkieDocument,
  type Text as YorkieText,
  type TextPosStructRange,
} from '@yorkie-js/sdk';
import type { SelectionDirection } from '@/lib/text-sync';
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
}

export interface UseYorkieCollabResult {
  doc: YorkieDocument<CollabDoc, UserPresence> | null;
  clientID: string | null;
  presences: PeerPresence[];
  connection: StreamConnectionStatus;
  syncStatus: SyncState;
  loading: boolean;
  error: Error | null;
  retry: () => void;
  updatePresenceIdentity: (next: UserIdentity) => void;
}

export function useYorkieCollab({
  docKey,
  apiKey,
  rpcAddr,
  identity,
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
  const [retryCount, setRetryCount] = useState(0);

  const identityRef = useRef<UserIdentity>(identity);
  identityRef.current = identity;

  const docRef = useRef<YorkieDocument<CollabDoc, UserPresence> | null>(null);

  const retry = useCallback(() => {
    setRetryCount((c) => c + 1);
  }, []);

  const updatePresenceIdentity = useCallback((next: UserIdentity) => {
    identityRef.current = next;
    const activeDoc = docRef.current;
    if (!activeDoc) return;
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
  }, []);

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
    let attached = false;
    let activated = false;
    const unsubs: Array<() => void> = [];

    setLoading(true);
    setError(null);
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
        attached = true;

        if (cancelled) {
          await client.detach(newDoc).catch(() => {});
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
              root.content.edit(0, 0, root.text);
              delete root.text;
            }
          }, 'initialize CRDT text');
        }

        docRef.current = newDoc;
        setClientID(client.getID() ?? null);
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
      docRef.current = null;
      window.removeEventListener('pagehide', handleBeforeUnload);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      for (const unsub of unsubs) {
        unsub();
      }
      const teardown = async () => {
        try {
          if (attached && client.hasDocument(docKey)) {
            await client.detach(newDoc);
          }
        } catch {
          // Ignore detach errors on unmount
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
  }, [docKey, apiKey, rpcAddr, retryCount]);

  return {
    doc,
    clientID,
    presences,
    connection,
    syncStatus,
    loading,
    error,
    retry,
    updatePresenceIdentity,
  };
}
