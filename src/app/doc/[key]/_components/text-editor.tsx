'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StreamConnectionStatus } from '@yorkie-js/sdk';
import { useYorkieCollab } from '@/hooks/use-yorkie-collab';
import {
  clampSelection,
  computeMinimalEdit,
  getLineAndColumn,
  transformEditRangeByOps,
  transformSelectionByOp,
  transformSelectionByOps,
  type SelectionDirection,
  type SelectionRange,
  type TextEditOp,
} from '@/lib/text-sync';
import { CollabUndoManager } from '@/lib/undo-manager';
import {
  getOrCreateSessionIdentity,
  recordRecentDoc,
  saveSessionIdentity,
  type UserIdentity,
} from '@/lib/user-identity';
import RemoteCursorsOverlay, {
  type RemoteCursorDescriptor,
} from '@/app/doc/[key]/_components/remote-cursors-overlay';

interface TextEditorProps {
  docKey: string;
  apiKey: string;
  rpcAddr: string;
}

interface EditorMetrics {
  charCount: number;
  wordCount: number;
  lineCount: number;
  line: number;
  column: number;
  selectedLength: number;
}

function readTextareaSelection(ta: HTMLTextAreaElement): SelectionRange {
  const start = ta.selectionStart ?? 0;
  const end = ta.selectionEnd ?? start;
  const rawDir = ta.selectionDirection;
  const direction: SelectionDirection =
    start === end ? 'none' : rawDir === 'forward' || rawDir === 'backward' ? rawDir : 'none';
  return { start, end, direction };
}

function computeMetrics(text: string, selection: SelectionRange): EditorMetrics {
  const caretPos = selection.direction === 'backward' ? selection.start : selection.end;
  const { line, column } = getLineAndColumn(text, caretPos);
  const trimmed = text.trim();
  const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
  let lineCount = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineCount++;
  }
  return {
    charCount: text.length,
    wordCount,
    lineCount,
    line,
    column,
    selectedLength: Math.max(0, selection.end - selection.start),
  };
}

export default function TextEditor({ docKey, apiKey, rpcAddr }: TextEditorProps) {
  const [identity, setIdentity] = useState<UserIdentity>({
    name: '편집자',
    color: '#4f46e5',
  });
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [copiedText, setCopiedText] = useState(false);

  const {
    doc,
    clientID,
    presences,
    connection,
    syncStatus,
    loading,
    error,
    retry,
    updatePresenceIdentity,
  } = useYorkieCollab({ docKey, apiKey, rpcAddr, identity });

  // Hydrate per-tab session identity on mount to avoid SSR hydration mismatches
  useEffect(() => {
    const loaded = getOrCreateSessionIdentity();
    setIdentity(loaded);
    updatePresenceIdentity(loaded);
  }, [updatePresenceIdentity]);

  // Uncontrolled DOM textarea and authoritative sync refs
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSyncedTextRef = useRef<string>('');
  const selectionRef = useRef<SelectionRange>({ start: 0, end: 0, direction: 'none' });

  // Korean / CJK IME composition protection refs
  const isComposingRef = useRef(false);
  const compositionBaseTextRef = useRef('');
  const compositionBaseSelectionRef = useRef<SelectionRange>({
    start: 0,
    end: 0,
    direction: 'none',
  });
  const pendingRemoteOpsRef = useRef<TextEditOp[]>([]);
  const pendingRemoteSnapshotRef = useRef(false);

  // Collaborative local Undo/Redo manager
  const undoManagerRef = useRef(new CollabUndoManager());
  const lastPresenceSelectionKeyRef = useRef<string>('');

  // Mirror state for footer metrics, undo buttons, and remote cursor rendering
  const [mirrorText, setMirrorText] = useState('');
  const [metrics, setMetrics] = useState<EditorMetrics>({
    charCount: 0,
    wordCount: 0,
    lineCount: 1,
    line: 1,
    column: 1,
    selectedLength: 0,
  });
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [scrollVersion, setScrollVersion] = useState(0);

  // Record this document in recent docs list
  useEffect(() => {
    recordRecentDoc(docKey);
  }, [docKey]);

  // Sync UI state derived from text & selection without controlling textarea.value
  const refreshUiState = useCallback((text: string, selection: SelectionRange) => {
    setMirrorText(text);
    setMetrics(computeMetrics(text, selection));
    setCanUndo(undoManagerRef.current.canUndo());
    setCanRedo(undoManagerRef.current.canRedo());
  }, []);

  // Broadcast local selection as a Yorkie CRDT posRange when it actually changes
  const broadcastSelection = useCallback(
    (selection: SelectionRange) => {
      if (!doc) return;
      const content = doc.getRoot().content;
      if (!content || typeof content.indexRangeToPosRange !== 'function') return;

      const clamped = clampSelection(selection, content.length);
      const key = `${clamped.start}:${clamped.end}:${clamped.direction}:${content.length}`;
      if (key === lastPresenceSelectionKeyRef.current) return;
      lastPresenceSelectionKeyRef.current = key;

      try {
        doc.update((root, presence) => {
          if (!root.content || typeof root.content.indexRangeToPosRange !== 'function') return;
          const safe = clampSelection(selection, root.content.length);
          presence.set({
            selection: root.content.indexRangeToPosRange([safe.start, safe.end]),
            selectionDirection: safe.direction,
          });
        });
      } catch {
        // Ignore transient detach/selection errors
      }
    },
    [doc],
  );

  // Apply text + selection to the uncontrolled textarea synchronously while preserving scroll & focus
  const applyRemoteTextToDom = useCallback(
    (nextText: string, nextSelection: SelectionRange) => {
      const ta = textareaRef.current;
      const clamped = clampSelection(nextSelection, nextText.length);
      selectionRef.current = clamped;
      lastSyncedTextRef.current = nextText;

      if (ta) {
        const isFocused = document.activeElement === ta;
        const scrollTop = ta.scrollTop;
        const scrollLeft = ta.scrollLeft;

        if (ta.value !== nextText) {
          ta.value = nextText;
          if (isFocused) {
            ta.setSelectionRange(clamped.start, clamped.end, clamped.direction);
          }
          ta.scrollTop = scrollTop;
          ta.scrollLeft = scrollLeft;
        }
      }

      refreshUiState(nextText, clamped);
    },
    [refreshUiState],
  );

  // Bind Yorkie document remote-change & snapshot subscriptions
  useEffect(() => {
    if (!doc) return;

    undoManagerRef.current.clear();
    lastPresenceSelectionKeyRef.current = '';
    isComposingRef.current = false;
    pendingRemoteOpsRef.current = [];
    pendingRemoteSnapshotRef.current = false;

    const initialText = doc.getRoot().content?.toString() ?? '';
    const ta = textareaRef.current;
    if (ta) {
      ta.value = initialText;
    }
    lastSyncedTextRef.current = initialText;
    selectionRef.current = { start: 0, end: 0, direction: 'none' };
    refreshUiState(initialText, selectionRef.current);

    const unsubContent = doc.subscribe('$.content', (event) => {
      if (event.type !== 'remote-change') return;

      const content = doc.getRoot().content;
      const nextText = content?.toString() ?? '';
      const operations = event.value.operations;

      const editOps: TextEditOp[] = [];
      let allOpsAreEdits = operations.length > 0;

      for (const op of operations) {
        if (op.type === 'edit') {
          editOps.push({
            from: op.from,
            to: op.to,
            insertedLen: op.value?.content?.length ?? 0,
          });
        } else if (op.type !== 'style') {
          allOpsAreEdits = false;
        }
      }

      if (allOpsAreEdits && editOps.length > 0) {
        undoManagerRef.current.transformByRemoteOps(editOps);
      } else if (!allOpsAreEdits) {
        undoManagerRef.current.clear();
      }

      // Never mutate textarea.value or setSelectionRange while Korean/CJK IME composition is active!
      if (isComposingRef.current) {
        if (allOpsAreEdits && editOps.length > 0) {
          pendingRemoteOpsRef.current.push(...editOps);
        } else {
          pendingRemoteSnapshotRef.current = true;
        }
        return;
      }

      const activeTa = textareaRef.current;
      const isFocused = Boolean(activeTa && document.activeElement === activeTa);
      const prevText = lastSyncedTextRef.current;
      const currentSelection =
        isFocused && activeTa ? readTextareaSelection(activeTa) : selectionRef.current;

      let nextSelection: SelectionRange;
      if (allOpsAreEdits && editOps.length > 0) {
        nextSelection = transformSelectionByOps(currentSelection, editOps, nextText.length);
      } else if (prevText !== nextText) {
        const diff = computeMinimalEdit(prevText, nextText);
        nextSelection = diff
          ? clampSelection(
              transformSelectionByOp(currentSelection, {
                from: diff.from,
                to: diff.to,
                insertedLen: diff.inserted.length,
              }),
              nextText.length,
            )
          : clampSelection(currentSelection, nextText.length);
      } else {
        nextSelection = clampSelection(currentSelection, nextText.length);
      }

      applyRemoteTextToDom(nextText, nextSelection);
    });

    const unsubRoot = doc.subscribe((event) => {
      if (event.type !== 'snapshot') return;

      undoManagerRef.current.clear();
      if (isComposingRef.current) {
        pendingRemoteSnapshotRef.current = true;
        return;
      }

      const nextText = doc.getRoot().content?.toString() ?? '';
      const prevText = lastSyncedTextRef.current;
      const activeTa = textareaRef.current;
      const isFocused = Boolean(activeTa && document.activeElement === activeTa);
      const currentSelection =
        isFocused && activeTa ? readTextareaSelection(activeTa) : selectionRef.current;

      const diff = computeMinimalEdit(prevText, nextText);
      const nextSelection = diff
        ? clampSelection(
            transformSelectionByOp(currentSelection, {
              from: diff.from,
              to: diff.to,
              insertedLen: diff.inserted.length,
            }),
            nextText.length,
          )
        : clampSelection(currentSelection, nextText.length);

      applyRemoteTextToDom(nextText, nextSelection);
    });

    return () => {
      unsubContent();
      unsubRoot();
    };
  }, [doc, applyRemoteTextToDom, refreshUiState]);

  // Commit a local non-IME edit from textarea.value to Yorkie CRDT Text
  const commitLocalInput = useCallback(
    (ta: HTMLTextAreaElement) => {
      if (!doc) return;
      const prev = lastSyncedTextRef.current;
      const curr = ta.value;
      const selection = readTextareaSelection(ta);
      selectionRef.current = selection;

      if (prev === curr) {
        refreshUiState(curr, selection);
        return;
      }

      const edit = computeMinimalEdit(prev, curr, selection.end);
      if (!edit) {
        refreshUiState(curr, selection);
        return;
      }

      const deleted = prev.slice(edit.from, edit.to);

      doc.update((root, presence) => {
        if (!root.content || typeof root.content.edit !== 'function') {
          return;
        }
        root.content.edit(edit.from, edit.to, edit.inserted);
        const safeSel = clampSelection(selection, root.content.length);
        presence.set({
          selection: root.content.indexRangeToPosRange([safeSel.start, safeSel.end]),
          selectionDirection: safeSel.direction,
        });
      });

      const syncedText = doc.getRoot().content?.toString() ?? curr;
      lastSyncedTextRef.current = syncedText;
      lastPresenceSelectionKeyRef.current = `${selection.start}:${selection.end}:${selection.direction}:${syncedText.length}`;

      undoManagerRef.current.recordLocalEdit(edit.from, edit.to, deleted, edit.inserted);
      refreshUiState(syncedText, selection);
    },
    [doc, refreshUiState],
  );

  const handleInput = useCallback(
    (e: React.FormEvent<HTMLTextAreaElement>) => {
      const ta = e.currentTarget;
      const nativeEvent = e.nativeEvent as InputEvent;

      if (isComposingRef.current || nativeEvent.isComposing) {
        // Keep IME composition intact; only update visible metrics
        const selection = readTextareaSelection(ta);
        selectionRef.current = selection;
        setMetrics(computeMetrics(ta.value, selection));
        return;
      }

      commitLocalInput(ta);
    },
    [commitLocalInput],
  );

  const handleCompositionStart = useCallback(
    (e: React.CompositionEvent<HTMLTextAreaElement>) => {
      const ta = e.currentTarget;
      // Flush any uncommitted non-IME delta before freezing the composition base
      if (ta.value !== lastSyncedTextRef.current) {
        commitLocalInput(ta);
      }
      isComposingRef.current = true;
      compositionBaseTextRef.current = lastSyncedTextRef.current;
      compositionBaseSelectionRef.current = readTextareaSelection(ta);
      pendingRemoteOpsRef.current = [];
      pendingRemoteSnapshotRef.current = false;
    },
    [commitLocalInput],
  );

  const handleCompositionEnd = useCallback(
    (e: React.CompositionEvent<HTMLTextAreaElement>) => {
      const ta = e.currentTarget;
      isComposingRef.current = false;

      if (!doc) return;

      const baseText = compositionBaseTextRef.current;
      const baseSelection = compositionBaseSelectionRef.current;
      const pendingOps = pendingRemoteOpsRef.current;
      const hadSnapshot = pendingRemoteSnapshotRef.current;
      pendingRemoteOpsRef.current = [];
      pendingRemoteSnapshotRef.current = false;

      const currDom = ta.value;
      const domSel = readTextareaSelection(ta);
      const localEdit = computeMinimalEdit(baseText, currDom, domSel.end);
      const currentDocText = doc.getRoot().content?.toString() ?? '';

      if (localEdit) {
        let targetFrom: number;
        let targetTo: number;

        if (!hadSnapshot) {
          [targetFrom, targetTo] = transformEditRangeByOps(
            localEdit.from,
            localEdit.to,
            pendingOps,
            currentDocText.length,
          );
        } else {
          const snapDiff = computeMinimalEdit(baseText, currentDocText);
          if (snapDiff) {
            [targetFrom, targetTo] = transformEditRangeByOps(
              localEdit.from,
              localEdit.to,
              [
                {
                  from: snapDiff.from,
                  to: snapDiff.to,
                  insertedLen: snapDiff.inserted.length,
                },
              ],
              currentDocText.length,
            );
          } else {
            targetFrom = Math.min(localEdit.from, currentDocText.length);
            targetTo = Math.min(localEdit.to, currentDocText.length);
          }
        }

        const deleted = currentDocText.slice(targetFrom, targetTo);
        const newCaret = Math.min(
          targetFrom + localEdit.inserted.length,
          currentDocText.length - (targetTo - targetFrom) + localEdit.inserted.length,
        );

        doc.update((root, presence) => {
          if (!root.content || typeof root.content.edit !== 'function') return;
          root.content.edit(targetFrom, targetTo, localEdit.inserted);
          const safeCaret = Math.max(0, Math.min(newCaret, root.content.length));
          presence.set({
            selection: root.content.indexRangeToPosRange([safeCaret, safeCaret]),
            selectionDirection: 'none',
          });
        });

        const finalText = doc.getRoot().content?.toString() ?? '';
        undoManagerRef.current.recordLocalEdit(targetFrom, targetTo, deleted, localEdit.inserted);

        if (finalText !== ta.value) {
          // Remote changes arrived during composition: merge cleanly & place caret right after composed text
          const mergedSelection: SelectionRange = {
            start: Math.min(newCaret, finalText.length),
            end: Math.min(newCaret, finalText.length),
            direction: 'none',
          };
          applyRemoteTextToDom(finalText, mergedSelection);
        } else {
          lastSyncedTextRef.current = finalText;
          selectionRef.current = domSel;
          refreshUiState(finalText, domSel);
        }
        lastPresenceSelectionKeyRef.current = `${selectionRef.current.start}:${selectionRef.current.end}:${selectionRef.current.direction}:${finalText.length}`;
      } else if (currentDocText !== ta.value) {
        // Composition was cancelled, but remote edits arrived in the meantime
        let nextSelection: SelectionRange;
        if (!hadSnapshot && pendingOps.length > 0) {
          nextSelection = transformSelectionByOps(baseSelection, pendingOps, currentDocText.length);
        } else {
          const snapDiff = computeMinimalEdit(baseText, currentDocText);
          nextSelection = snapDiff
            ? clampSelection(
                transformSelectionByOp(baseSelection, {
                  from: snapDiff.from,
                  to: snapDiff.to,
                  insertedLen: snapDiff.inserted.length,
                }),
                currentDocText.length,
              )
            : clampSelection(baseSelection, currentDocText.length);
        }
        applyRemoteTextToDom(currentDocText, nextSelection);
      } else {
        selectionRef.current = domSel;
        refreshUiState(currentDocText, domSel);
      }
    },
    [doc, applyRemoteTextToDom, refreshUiState],
  );

  // Collaborative Undo / Redo (operates exclusively on local edits)
  const applyHistoryStep = useCallback(
    (direction: 'undo' | 'redo') => {
      if (!doc || isComposingRef.current) return;
      const ta = textareaRef.current;
      const currentText = doc.getRoot().content?.toString() ?? '';
      const step =
        direction === 'undo'
          ? undoManagerRef.current.popUndo(currentText)
          : undoManagerRef.current.popRedo(currentText);

      if (!step) {
        setCanUndo(undoManagerRef.current.canUndo());
        setCanRedo(undoManagerRef.current.canRedo());
        return;
      }

      doc.update((root, presence) => {
        if (!root.content || typeof root.content.edit !== 'function') return;
        root.content.edit(step.from, step.to, step.replacement);
        const safeCaret = Math.max(0, Math.min(step.caretAfter, root.content.length));
        presence.set({
          selection: root.content.indexRangeToPosRange([safeCaret, safeCaret]),
          selectionDirection: 'none',
        });
      });

      const nextText = doc.getRoot().content?.toString() ?? '';
      const caret = Math.max(0, Math.min(step.caretAfter, nextText.length));
      const nextSel: SelectionRange = { start: caret, end: caret, direction: 'none' };

      if (ta) {
        const scrollTop = ta.scrollTop;
        const scrollLeft = ta.scrollLeft;
        ta.value = nextText;
        if (document.activeElement === ta) {
          ta.setSelectionRange(caret, caret, 'none');
        }
        ta.scrollTop = scrollTop;
        ta.scrollLeft = scrollLeft;
      }

      lastSyncedTextRef.current = nextText;
      selectionRef.current = nextSel;
      lastPresenceSelectionKeyRef.current = `${caret}:${caret}:none:${nextText.length}`;
      refreshUiState(nextText, nextSel);
    },
    [doc, refreshUiState],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isComposingRef.current || e.nativeEvent.isComposing) return;
      const isMod = e.metaKey || e.ctrlKey;
      if (!isMod || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        applyHistoryStep('undo');
      } else if ((key === 'z' && e.shiftKey) || (key === 'y' && e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        applyHistoryStep('redo');
      }
    },
    [applyHistoryStep],
  );

  const syncSelectionFromDom = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const selection = readTextareaSelection(ta);
    selectionRef.current = selection;
    setMetrics(computeMetrics(ta.value, selection));
    if (!isComposingRef.current) {
      broadcastSelection(selection);
    }
  }, [broadcastSelection]);

  const handleScroll = useCallback(() => {
    setScrollVersion((v) => v + 1);
  }, []);

  // Resolve remote presences to text index ranges safely (guarding against deleted/GC'd CRDT nodes)
  const remoteCursors = useMemo<RemoteCursorDescriptor[]>(() => {
    if (!doc) return [];
    const content = doc.getRoot().content;
    if (!content || typeof content.posRangeToIndexRange !== 'function') return [];

    const maxLen = mirrorText.length;
    const result: RemoteCursorDescriptor[] = [];

    for (const peer of presences) {
      if (peer.clientID === clientID) continue;
      const p = peer.presence;
      if (!p || !p.selection) continue;

      try {
        const [rawStart, rawEnd] = content.posRangeToIndexRange(p.selection);
        const start = Math.max(0, Math.min(rawStart, rawEnd, maxLen));
        const end = Math.max(start, Math.min(Math.max(rawStart, rawEnd), maxLen));
        result.push({
          clientID: peer.clientID,
          name: p.name || '참여자',
          color: p.color || '#4f46e5',
          start,
          end,
          direction: p.selectionDirection ?? 'none',
        });
      } catch {
        // Safely skip if the peer's anchored CRDT node was deleted or GC'd
      }
    }

    return result;
  }, [doc, presences, clientID, mirrorText]);

  const handleSaveName = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = nameDraft.trim().slice(0, 24);
    if (!cleaned) {
      setEditingName(false);
      return;
    }
    const next: UserIdentity = { ...identity, name: cleaned };
    setIdentity(next);
    saveSessionIdentity(next);
    updatePresenceIdentity(next);
    setEditingName(false);
  };

  const handleCopyContent = async () => {
    const content = textareaRef.current?.value ?? lastSyncedTextRef.current;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadTxt = () => {
    const content = textareaRef.current?.value ?? lastSyncedTextRef.current;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${docKey}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const isConnected = connection === StreamConnectionStatus.Connected;
  const userCount = Math.max(presences.length, doc ? 1 : 0);

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl">
        <div className="mb-3 flex items-center justify-between">
          <div className="h-7 w-52 animate-pulse rounded-full bg-gray-200 dark:bg-zinc-800" />
          <div className="h-7 w-32 animate-pulse rounded-full bg-gray-200 dark:bg-zinc-800" />
        </div>
        <div className="h-[65vh] w-full animate-pulse rounded-2xl border border-gray-200 bg-white/60 dark:border-zinc-800 dark:bg-zinc-900/60" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="mx-auto max-w-5xl">
        <div className="rounded-2xl border border-red-200 bg-red-50 p-5 text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
          <p className="font-semibold">에디터 연결 중 오류가 발생했어요</p>
          <p className="mt-1 text-sm">{error.message}</p>
          <button
            type="button"
            onClick={retry}
            className="mt-3 inline-flex items-center rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
          >
            다시 연결 시도
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl">
      {/* Top collaboration bar: connection, participants, editable self identity, editor actions */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ${
              isConnected
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300'
                : 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300'
            }`}
          >
            <span
              className={`inline-block size-2 rounded-full ${
                isConnected ? 'bg-emerald-500' : 'animate-pulse bg-amber-500'
              }`}
              aria-hidden="true"
            />
            <span>{isConnected ? `현재 ${userCount}명 편집 중` : '재연결 중…'}</span>
          </div>

          <span className="text-xs text-gray-500 dark:text-zinc-400">
            {syncStatus === 'syncing'
              ? '동기화 중…'
              : syncStatus === 'sync-failed'
                ? '동기화 지연 (재시도 중)'
                : '실시간 동기화됨'}
          </span>

          {/* Active participants list */}
          <div className="flex flex-wrap items-center gap-1.5">
            {presences.map((peer) => {
              const isMe = peer.clientID === clientID;
              const name = peer.presence?.name || (isMe ? identity.name : '참여자');
              const color = peer.presence?.color || (isMe ? identity.color : '#4f46e5');

              if (isMe && editingName) {
                return (
                  <form key={peer.clientID} onSubmit={handleSaveName} className="inline-flex">
                    <input
                      autoFocus
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onBlur={handleSaveName}
                      maxLength={24}
                      aria-label="내 닉네임 변경"
                      className="w-28 rounded-full border border-indigo-400 bg-white px-2.5 py-0.5 text-xs text-gray-900 outline-none dark:bg-zinc-900 dark:text-zinc-100"
                    />
                  </form>
                );
              }

              return isMe ? (
                <button
                  key={peer.clientID}
                  type="button"
                  onClick={() => {
                    setNameDraft(identity.name);
                    setEditingName(true);
                  }}
                  title="클릭해서 내 표시 이름 변경"
                  className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white px-2.5 py-0.5 text-xs font-medium text-gray-700 transition hover:border-indigo-300 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                >
                  <span
                    className="inline-block size-2 rounded-full"
                    style={{ backgroundColor: color }}
                  />
                  <span>{name}</span>
                  <span className="text-[10px] text-gray-400 dark:text-zinc-500">(나)</span>
                </button>
              ) : (
                <span
                  key={peer.clientID}
                  className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white/80 px-2.5 py-0.5 text-xs text-gray-600 dark:border-zinc-800 dark:bg-zinc-900/80 dark:text-zinc-300"
                >
                  <span
                    className="inline-block size-2 rounded-full"
                    style={{ backgroundColor: color }}
                  />
                  <span>{name}</span>
                </span>
              );
            })}
          </div>
        </div>

        {/* Utility actions */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => applyHistoryStep('undo')}
            disabled={!canUndo}
            title="실행 취소 (Cmd/Ctrl+Z)"
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            실행 취소
          </button>
          <button
            type="button"
            onClick={() => applyHistoryStep('redo')}
            disabled={!canRedo}
            title="다시 실행 (Cmd/Ctrl+Shift+Z)"
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            다시 실행
          </button>
          <button
            type="button"
            onClick={handleCopyContent}
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 transition hover:bg-gray-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            {copiedText ? '내용 복사됨' : '내용 복사'}
          </button>
          <button
            type="button"
            onClick={handleDownloadTxt}
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 transition hover:bg-gray-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            .txt 저장
          </button>
        </div>
      </div>

      {/* Main editor surface */}
      <div className="rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:p-4 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="relative">
          <RemoteCursorsOverlay
            textareaRef={textareaRef}
            text={mirrorText}
            cursors={remoteCursors}
            scrollVersion={scrollVersion}
          />
          <textarea
            ref={textareaRef}
            aria-label="실시간 협업 텍스트 에디터"
            className="relative z-10 h-[65vh] w-full resize-none border-0 bg-transparent p-2 text-base leading-7 text-gray-900 placeholder-gray-400 outline-none focus:outline-none dark:text-zinc-100 dark:placeholder-zinc-500"
            placeholder="여기에 자유롭게 메모를 남겨 보세요. 여러 탭이나 브라우저에서 동시에 입력해도 내용이 깨지지 않고 커서 위치가 유지돼요."
            onInput={handleInput}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onKeyDown={handleKeyDown}
            onSelect={syncSelectionFromDom}
            onKeyUp={syncSelectionFromDom}
            onMouseUp={syncSelectionFromDom}
            onFocus={syncSelectionFromDom}
            onScroll={handleScroll}
            spellCheck={false}
          />
        </div>

        {/* Footer status bar: cursor line/column, selection count, document counts */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 pt-2 text-[11px] text-gray-500 select-none dark:border-zinc-800 dark:text-zinc-400">
          <div className="flex items-center gap-3">
            <span>
              줄 {metrics.line.toLocaleString()}, 열 {metrics.column.toLocaleString()}
            </span>
            {metrics.selectedLength > 0 && (
              <span className="font-medium text-indigo-600 dark:text-indigo-400">
                {metrics.selectedLength.toLocaleString()}자 선택됨
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <span>{metrics.lineCount.toLocaleString()}줄</span>
            <span>{metrics.wordCount.toLocaleString()}단어</span>
            <span>{metrics.charCount.toLocaleString()}자</span>
          </div>
        </div>
      </div>
    </div>
  );
}
