'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StreamConnectionStatus } from '@yorkie-js/sdk';
import { useYorkieCollab } from '@/hooks/use-yorkie-collab';
import { DEFAULT_MAX_DOC_COUNT, DEFAULT_MAX_DOC_LENGTH } from '@/lib/limits';
import {
  clampEditToMaxLength,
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
  removeRecentDoc,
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
  maxDocCount?: number;
  maxDocLength?: number;
}

interface EditorMetrics {
  charCount: number;
  wordCount: number;
  lineCount: number;
  line: number;
  column: number;
  selectedLength: number;
}

type ActivePopover = 'none' | 'participants' | 'menu';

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

export default function TextEditor({
  docKey,
  apiKey,
  rpcAddr,
  maxDocCount = DEFAULT_MAX_DOC_COUNT,
  maxDocLength = DEFAULT_MAX_DOC_LENGTH,
}: TextEditorProps) {
  const router = useRouter();
  const [identity, setIdentity] = useState<UserIdentity>({
    name: '편집자',
    color: '#4f46e5',
  });
  const [nameDraft, setNameDraft] = useState('편집자');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [activePopover, setActivePopover] = useState<ActivePopover>('none');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [limitToast, setLimitToast] = useState<string | null>(null);

  const toolbarPopoverRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const {
    doc,
    clientID,
    presences,
    connection,
    syncStatus,
    loading,
    error,
    roomLimitExceeded,
    isRemoved,
    retry,
    updatePresenceIdentity,
    reportRoomCharCount,
    deleteDocument,
  } = useYorkieCollab({
    docKey,
    apiKey,
    rpcAddr,
    identity,
    maxDocCount,
    maxDocLength,
  });

  // Hydrate per-tab session identity on mount to avoid SSR hydration mismatches
  useEffect(() => {
    const loaded = getOrCreateSessionIdentity();
    setIdentity(loaded);
    setNameDraft(loaded.name);
    updatePresenceIdentity(loaded);
  }, [updatePresenceIdentity]);

  // Close popovers on outside click or Escape key
  useEffect(() => {
    if (activePopover === 'none') {
      setConfirmingDelete(false);
      return;
    }

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      const container = toolbarPopoverRef.current;
      if (container && !container.contains(e.target as Node)) {
        setActivePopover('none');
      }
    };

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActivePopover('none');
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [activePopover]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showLimitNotice = useCallback(
    (customMessage?: string) => {
      setLimitToast(
        customMessage ??
          `문서 최대 길이(${maxDocLength.toLocaleString()}자)에 도달해 초과분은 입력되지 않았어요.`,
      );
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = window.setTimeout(() => {
        setLimitToast(null);
        toastTimerRef.current = null;
      }, 3200);
    },
    [maxDocLength],
  );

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

  // Record this document in recent docs list ONLY once admitted (not when blocked by room cap)
  useEffect(() => {
    if (doc && !roomLimitExceeded && !isRemoved) {
      recordRecentDoc(docKey);
    }
  }, [doc, docKey, roomLimitExceeded, isRemoved]);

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

  // Commit a local non-IME edit from textarea.value to Yorkie CRDT Text (enforcing maxDocLength)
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

      const clampedEdit = clampEditToMaxLength(
        prev.length,
        edit.from,
        edit.to,
        edit.inserted,
        maxDocLength,
      );

      if (clampedEdit.truncated) {
        showLimitNotice();
      }

      // Pure insertion blocked completely because document is already at maxDocLength
      if (clampedEdit.inserted.length === 0 && edit.from === edit.to) {
        const revertSel: SelectionRange = { start: edit.from, end: edit.from, direction: 'none' };
        const scrollTop = ta.scrollTop;
        const scrollLeft = ta.scrollLeft;
        ta.value = prev;
        if (document.activeElement === ta) {
          ta.setSelectionRange(revertSel.start, revertSel.end, 'none');
        }
        ta.scrollTop = scrollTop;
        ta.scrollLeft = scrollLeft;
        selectionRef.current = revertSel;
        refreshUiState(prev, revertSel);
        return;
      }

      const deleted = prev.slice(edit.from, edit.to);
      const effectiveSelection: SelectionRange = clampedEdit.truncated
        ? {
            start: edit.from + clampedEdit.inserted.length,
            end: edit.from + clampedEdit.inserted.length,
            direction: 'none',
          }
        : selection;

      doc.update((root, presence) => {
        if (!root.content || typeof root.content.edit !== 'function') {
          return;
        }
        root.content.edit(edit.from, edit.to, clampedEdit.inserted);
        const safeSel = clampSelection(effectiveSelection, root.content.length);
        presence.set({
          selection: root.content.indexRangeToPosRange([safeSel.start, safeSel.end]),
          selectionDirection: safeSel.direction,
        });
      });

      const syncedText = doc.getRoot().content?.toString() ?? curr;
      const finalSel = clampSelection(effectiveSelection, syncedText.length);

      if (ta.value !== syncedText) {
        const scrollTop = ta.scrollTop;
        const scrollLeft = ta.scrollLeft;
        ta.value = syncedText;
        if (document.activeElement === ta) {
          ta.setSelectionRange(finalSel.start, finalSel.end, finalSel.direction);
        }
        ta.scrollTop = scrollTop;
        ta.scrollLeft = scrollLeft;
      }

      lastSyncedTextRef.current = syncedText;
      selectionRef.current = finalSel;
      lastPresenceSelectionKeyRef.current = `${finalSel.start}:${finalSel.end}:${finalSel.direction}:${syncedText.length}`;

      undoManagerRef.current.recordLocalEdit(edit.from, edit.to, deleted, clampedEdit.inserted);
      reportRoomCharCount(syncedText.length);
      refreshUiState(syncedText, finalSel);
    },
    [doc, maxDocLength, refreshUiState, reportRoomCharCount, showLimitNotice],
  );

  // Intercept oversized pastes before putting huge megabyte strings into the DOM
  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!doc || isComposingRef.current) return;
      const rawPasted = e.clipboardData?.getData('text');
      if (!rawPasted) return;

      const ta = e.currentTarget;
      if (ta.value !== lastSyncedTextRef.current) {
        commitLocalInput(ta);
      }

      const base = lastSyncedTextRef.current;
      const sel = readTextareaSelection(ta);
      const pasted = rawPasted.replace(/\r\n?/g, '\n');

      const clamped = clampEditToMaxLength(base.length, sel.start, sel.end, pasted, maxDocLength);

      if (!clamped.truncated) {
        // Fits within maxDocLength -> allow native paste + onInput flow
        return;
      }

      e.preventDefault();
      showLimitNotice();

      if (clamped.inserted.length === 0 && sel.start === sel.end) {
        return;
      }

      const deleted = base.slice(sel.start, sel.end);
      const nextCaret = sel.start + clamped.inserted.length;

      doc.update((root, presence) => {
        if (!root.content || typeof root.content.edit !== 'function') return;
        root.content.edit(sel.start, sel.end, clamped.inserted);
        const safeCaret = Math.max(0, Math.min(nextCaret, root.content.length));
        presence.set({
          selection: root.content.indexRangeToPosRange([safeCaret, safeCaret]),
          selectionDirection: 'none',
        });
      });

      const syncedText = doc.getRoot().content?.toString() ?? '';
      const caret = Math.max(0, Math.min(nextCaret, syncedText.length));
      const nextSel: SelectionRange = { start: caret, end: caret, direction: 'none' };

      const scrollTop = ta.scrollTop;
      const scrollLeft = ta.scrollLeft;
      ta.value = syncedText;
      if (document.activeElement === ta) {
        ta.setSelectionRange(caret, caret, 'none');
      }
      ta.scrollTop = scrollTop;
      ta.scrollLeft = scrollLeft;

      lastSyncedTextRef.current = syncedText;
      selectionRef.current = nextSel;
      lastPresenceSelectionKeyRef.current = `${caret}:${caret}:none:${syncedText.length}`;

      undoManagerRef.current.recordLocalEdit(sel.start, sel.end, deleted, clamped.inserted);
      reportRoomCharCount(syncedText.length);
      refreshUiState(syncedText, nextSel);
    },
    [commitLocalInput, doc, maxDocLength, refreshUiState, reportRoomCharCount, showLimitNotice],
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

        const clamped = clampEditToMaxLength(
          currentDocText.length,
          targetFrom,
          targetTo,
          localEdit.inserted,
          maxDocLength,
        );

        if (clamped.truncated) {
          showLimitNotice();
        }

        if (clamped.inserted.length === 0 && targetFrom === targetTo) {
          applyRemoteTextToDom(currentDocText, {
            start: targetFrom,
            end: targetFrom,
            direction: 'none',
          });
          return;
        }

        const deleted = currentDocText.slice(targetFrom, targetTo);
        const newCaret = Math.min(
          targetFrom + clamped.inserted.length,
          currentDocText.length - (targetTo - targetFrom) + clamped.inserted.length,
        );

        doc.update((root, presence) => {
          if (!root.content || typeof root.content.edit !== 'function') return;
          root.content.edit(targetFrom, targetTo, clamped.inserted);
          const safeCaret = Math.max(0, Math.min(newCaret, root.content.length));
          presence.set({
            selection: root.content.indexRangeToPosRange([safeCaret, safeCaret]),
            selectionDirection: 'none',
          });
        });

        const finalText = doc.getRoot().content?.toString() ?? '';
        undoManagerRef.current.recordLocalEdit(targetFrom, targetTo, deleted, clamped.inserted);
        reportRoomCharCount(finalText.length);

        if (finalText !== ta.value) {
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
    [doc, maxDocLength, applyRemoteTextToDom, refreshUiState, reportRoomCharCount, showLimitNotice],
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

      const clamped = clampEditToMaxLength(
        currentText.length,
        step.from,
        step.to,
        step.replacement,
        maxDocLength,
      );
      if (clamped.truncated) {
        showLimitNotice();
        if (clamped.inserted.length === 0 && step.from === step.to) {
          setCanUndo(undoManagerRef.current.canUndo());
          setCanRedo(undoManagerRef.current.canRedo());
          return;
        }
      }

      const targetCaret = clamped.truncated ? step.from + clamped.inserted.length : step.caretAfter;

      doc.update((root, presence) => {
        if (!root.content || typeof root.content.edit !== 'function') return;
        root.content.edit(step.from, step.to, clamped.inserted);
        const safeCaret = Math.max(0, Math.min(targetCaret, root.content.length));
        presence.set({
          selection: root.content.indexRangeToPosRange([safeCaret, safeCaret]),
          selectionDirection: 'none',
        });
      });

      const nextText = doc.getRoot().content?.toString() ?? '';
      const caret = Math.max(0, Math.min(targetCaret, nextText.length));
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
      reportRoomCharCount(nextText.length);
      refreshUiState(nextText, nextSel);
    },
    [doc, maxDocLength, refreshUiState, reportRoomCharCount, showLimitNotice],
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
      setNameDraft(identity.name);
      return;
    }
    const next: UserIdentity = { ...identity, name: cleaned };
    setIdentity(next);
    setNameDraft(cleaned);
    saveSessionIdentity(next);
    updatePresenceIdentity(next);
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
    } catch {
      const input = document.createElement('input');
      input.value = window.location.href;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
    }
    setCopiedUrl(true);
    window.setTimeout(() => setCopiedUrl(false), 1800);
  };

  const handleCopyContent = async () => {
    const content = textareaRef.current?.value ?? lastSyncedTextRef.current;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedText(true);
      window.setTimeout(() => {
        setCopiedText(false);
        setActivePopover('none');
      }, 900);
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
    setActivePopover('none');
  };

  const handleDeleteDoc = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await deleteDocument();
      removeRecentDoc(docKey);
      router.replace('/');
    } catch {
      setDeleting(false);
      setConfirmingDelete(false);
      showLimitNotice('문서 삭제 중 오류가 발생했어요. 잠시 후 다시 시도해 주세요.');
    }
  };

  const isConnected = connection === StreamConnectionStatus.Connected;
  const userCount = Math.max(presences.length, doc ? 1 : 0);
  const lengthRatio = maxDocLength > 0 ? metrics.charCount / maxDocLength : 0;
  const isAtLengthLimit = metrics.charCount >= maxDocLength;
  const isNearLengthLimit = !isAtLengthLimit && lengthRatio >= 0.9;

  // 1. Room Count Cap Exceeded Screen
  if (roomLimitExceeded) {
    return (
      <div className="flex flex-1 items-center justify-center p-5">
        <div className="w-full max-w-md rounded-2xl border border-amber-200 bg-white p-6 text-center shadow-xs dark:border-amber-500/30 dark:bg-zinc-900">
          <div className="mx-auto flex size-11 items-center justify-center rounded-2xl bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              className="size-5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
            >
              <path
                d="M10 6.25v4.25m0 3.25h.01M3.4 15.5h13.2c1.1 0 1.8-1.18 1.25-2.13L11.25 2.1a1.44 1.44 0 00-2.5 0L2.15 13.37c-.55.95.15 2.13 1.25 2.13z"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h1 className="mt-3.5 text-base font-bold text-slate-900 dark:text-zinc-100">
            최대 문서 개수({maxDocCount}개)에 도달했어요
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-zinc-400">
            서버 보호를 위해 동시에 유지할 수 있는 문서는 최대 <strong>{maxDocCount}개</strong>로
            제한되어 있어요. 현재 열려있는 방이나 기존 문서에 참여하거나, 사용하지 않는 문서를
            삭제한 뒤 다시 만들어 주세요.
          </p>
          <div className="mt-5 flex items-center justify-center gap-2">
            <Link
              href="/"
              className="inline-flex items-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-700"
            >
              열려있는 방 목록 보기
            </Link>
            <button
              type="button"
              onClick={retry}
              className="inline-flex items-center rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
            >
              다시 확인
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 2. Document Deleted Screen
  if (isRemoved) {
    return (
      <div className="flex flex-1 items-center justify-center p-5">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <h1 className="text-base font-bold text-slate-900 dark:text-zinc-100">삭제된 문서예요</h1>
          <p className="mt-1.5 text-xs text-slate-600 dark:text-zinc-400">
            <code>{docKey}</code> 문서가 삭제되어 더 이상 편집할 수 없습니다.
          </p>
          <Link
            href="/"
            className="mt-4 inline-flex items-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-700"
          >
            방 목록으로 이동
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col">
      {/* Unified Single-Row Top Bar (never wraps into multi-line buttons on mobile) */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-zinc-800/80 dark:bg-zinc-900/90">
        <div
          ref={toolbarPopoverRef}
          className="relative mx-auto flex h-13 max-w-5xl items-center justify-between gap-2 px-3 sm:px-5"
        >
          {/* Left: Back button + Live connection dot + Truncated room title */}
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Link
              href="/"
              aria-label="방 목록으로 돌아가기"
              title="방 목록으로 돌아가기"
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-slate-200/80 bg-white text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 20 20"
                className="size-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
              >
                <path d="M12.25 4.75L7 10l5.25 5.25" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </Link>

            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`inline-block size-2 shrink-0 rounded-full ${
                  loading
                    ? 'animate-pulse bg-slate-300 dark:bg-zinc-600'
                    : error || !isConnected || syncStatus === 'sync-failed'
                      ? 'animate-pulse bg-amber-500'
                      : syncStatus === 'syncing'
                        ? 'bg-indigo-500'
                        : 'bg-emerald-500'
                }`}
                title={
                  !isConnected
                    ? '재연결 중…'
                    : syncStatus === 'syncing'
                      ? '동기화 중…'
                      : syncStatus === 'sync-failed'
                        ? '동기화 재시도 중'
                        : '실시간 동기화됨'
                }
              />
              <h1 className="truncate text-sm font-semibold tracking-tight text-slate-900 sm:text-base dark:text-zinc-100">
                {docKey}
              </h1>
              {!loading && !error && (
                <span className="hidden text-xs text-slate-400 md:inline dark:text-zinc-500">
                  {!isConnected
                    ? '재연결 중…'
                    : syncStatus === 'syncing'
                      ? '저장 중…'
                      : syncStatus === 'sync-failed'
                        ? '동기화 지연'
                        : '동기화됨'}
                </span>
              )}
            </div>
          </div>

          {/* Right: Compact single-row control strip */}
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {/* Segmented Undo / Redo icon buttons */}
            <div className="inline-flex items-center rounded-lg border border-slate-200/90 bg-slate-50/80 p-0.5 dark:border-zinc-700/80 dark:bg-zinc-800/70">
              <button
                type="button"
                onClick={() => applyHistoryStep('undo')}
                disabled={!canUndo || loading || Boolean(error)}
                aria-label="실행 취소"
                title="실행 취소 (Cmd/Ctrl+Z)"
                className="inline-flex size-7 items-center justify-center rounded-md text-slate-700 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-35 dark:text-zinc-200 dark:hover:bg-zinc-700/70"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  className="size-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                >
                  <path
                    d="M7.5 6.5L4 10l3.5 3.5M4.5 10H12a4 4 0 010 8h-1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => applyHistoryStep('redo')}
                disabled={!canRedo || loading || Boolean(error)}
                aria-label="다시 실행"
                title="다시 실행 (Cmd/Ctrl+Shift+Z)"
                className="inline-flex size-7 items-center justify-center rounded-md text-slate-700 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-35 dark:text-zinc-200 dark:hover:bg-zinc-700/70"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  className="size-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                >
                  <path
                    d="M12.5 6.5L16 10l-3.5 3.5M15.5 10H8a4 4 0 000 8h1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>

            {/* Participants & Self Profile Popover Trigger */}
            <button
              type="button"
              onClick={() =>
                setActivePopover((prev) => (prev === 'participants' ? 'none' : 'participants'))
              }
              disabled={loading || Boolean(error)}
              aria-expanded={activePopover === 'participants'}
              aria-label={`현재 참여자 ${userCount}명`}
              title="참여자 목록 및 내 닉네임 변경"
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2 text-xs font-semibold transition disabled:opacity-40 ${
                activePopover === 'participants'
                  ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'border-slate-200/90 bg-white text-slate-700 hover:bg-slate-50 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-800'
              }`}
            >
              <span className="flex -space-x-1">
                {(presences.length > 0
                  ? presences.slice(0, 3)
                  : [{ clientID: 'me', presence: { color: identity.color, name: identity.name } }]
                ).map((peer) => (
                  <span
                    key={peer.clientID}
                    className="inline-block size-2.5 rounded-full ring-1 ring-white dark:ring-zinc-900"
                    style={{ backgroundColor: peer.presence?.color || identity.color }}
                  />
                ))}
              </span>
              <span className="tabular-nums">{userCount}</span>
            </button>

            {/* Share Link Button (icon on mobile, icon + label on sm+) */}
            <button
              type="button"
              onClick={handleCopyUrl}
              aria-label="공유 링크 복사"
              title="현재 방 링크 복사"
              className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition sm:px-2.5 ${
                copiedUrl
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300'
                  : 'border-slate-200/90 bg-white text-slate-700 hover:bg-slate-50 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-800'
              }`}
            >
              {copiedUrl ? (
                <>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    className="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path
                      d="M4.5 10.5l3.5 3.5 7.5-8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className="hidden sm:inline">복사됨</span>
                </>
              ) : (
                <>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 20 20"
                    className="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                  >
                    <path
                      d="M8.5 11.5l3-3m-4.25 4.75l-1.5 1.5a2.5 2.5 0 01-3.54-3.54l1.5-1.5m7.54-1.46l1.5-1.5a2.5 2.5 0 013.54 3.54l-1.5 1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className="hidden sm:inline">링크 복사</span>
                </>
              )}
            </button>

            {/* More Actions Overflow Menu Trigger (⋯) */}
            <button
              type="button"
              onClick={() => setActivePopover((prev) => (prev === 'menu' ? 'none' : 'menu'))}
              disabled={loading || Boolean(error)}
              aria-expanded={activePopover === 'menu'}
              aria-label="문서 메뉴 열기"
              title="문서 메뉴"
              className={`inline-flex size-8 items-center justify-center rounded-lg border transition disabled:opacity-40 ${
                activePopover === 'menu'
                  ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'border-slate-200/90 bg-white text-slate-700 hover:bg-slate-50 dark:border-zinc-700/80 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-800'
              }`}
            >
              <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="currentColor">
                <circle cx="4.5" cy="10" r="1.4" />
                <circle cx="10" cy="10" r="1.4" />
                <circle cx="15.5" cy="10" r="1.4" />
              </svg>
            </button>
          </div>

          {/* Popover 1: Participants & Self Nickname Sheet */}
          {activePopover === 'participants' && (
            <div
              role="dialog"
              aria-label="참여자 및 내 표시 이름"
              className="absolute top-full right-3 z-40 mt-1.5 w-72 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-slate-200 bg-white p-3.5 shadow-lg sm:right-5 dark:border-zinc-700/90 dark:bg-zinc-900"
            >
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-900 dark:text-zinc-100">
                  현재 참여자 ({userCount}명)
                </span>
                <span
                  className={`inline-flex items-center gap-1 font-medium ${
                    isConnected
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  <span
                    className={`size-1.5 rounded-full ${
                      isConnected ? 'bg-emerald-500' : 'animate-pulse bg-amber-500'
                    }`}
                  />
                  {isConnected ? '실시간 연결됨' : '재연결 중'}
                </span>
              </div>

              {/* My Nickname Editor */}
              <form onSubmit={handleSaveName} className="mt-3">
                <label
                  htmlFor="collab-nickname-input"
                  className="block text-[11px] font-medium text-slate-500 dark:text-zinc-400"
                >
                  내 표시 이름
                </label>
                <div className="mt-1 flex items-center gap-1.5">
                  <div className="relative flex flex-1 items-center">
                    <span
                      className="pointer-events-none absolute left-2.5 inline-block size-2.5 rounded-full"
                      style={{ backgroundColor: identity.color }}
                    />
                    <input
                      id="collab-nickname-input"
                      ref={nameInputRef}
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      maxLength={24}
                      className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-2.5 pl-7 text-xs text-slate-900 outline-none focus:border-indigo-500 focus:bg-white dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={!nameDraft.trim() || nameDraft.trim() === identity.name}
                    className="shrink-0 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-700 disabled:opacity-40"
                  >
                    변경
                  </button>
                </div>
              </form>

              {/* Active Peer List */}
              <ul className="mt-3 max-h-44 space-y-1 overflow-y-auto border-t border-slate-100 pt-2.5 dark:border-zinc-800">
                {presences.map((peer) => {
                  const isMe = peer.clientID === clientID;
                  const peerName = peer.presence?.name || (isMe ? identity.name : '참여자');
                  const peerColor = peer.presence?.color || (isMe ? identity.color : '#4f46e5');
                  return (
                    <li
                      key={peer.clientID}
                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs text-slate-700 dark:text-zinc-200"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className="inline-block size-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: peerColor }}
                        />
                        <span className="truncate font-medium">{peerName}</span>
                      </span>
                      {isMe && (
                        <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-zinc-800 dark:text-zinc-400">
                          나
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Popover 2: Overflow Document Actions Menu (⋯) */}
          {activePopover === 'menu' && (
            <div
              role="menu"
              aria-label="문서 작업 메뉴"
              className="absolute top-full right-3 z-40 mt-1.5 w-56 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-slate-200 bg-white p-1.5 shadow-lg sm:right-5 dark:border-zinc-700/90 dark:bg-zinc-900"
            >
              <button
                type="button"
                role="menuitem"
                onClick={handleCopyContent}
                className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <span>{copiedText ? '전체 내용 복사됨 ✓' : '전체 내용 복사'}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={handleDownloadTxt}
                className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <span>.txt 파일로 저장</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setActivePopover('participants');
                  window.setTimeout(() => nameInputRef.current?.focus(), 20);
                }}
                className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <span>내 표시 이름 변경</span>
              </button>

              <div className="my-1 border-t border-slate-100 dark:border-zinc-800" />

              {!confirmingDelete ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setConfirmingDelete(true)}
                  className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium text-rose-600 transition hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                >
                  <span>문서 삭제</span>
                </button>
              ) : (
                <div className="rounded-xl bg-rose-50/80 p-2.5 dark:bg-rose-500/10">
                  <p className="text-[11px] font-medium text-rose-800 dark:text-rose-200">
                    이 문서를 영구 삭제할까요?
                  </p>
                  <div className="mt-2 flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setConfirmingDelete(false)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                    >
                      취소
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={handleDeleteDoc}
                      className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {deleting ? '삭제 중…' : '삭제'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Main Editor Body */}
      {loading ? (
        <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col p-3 sm:px-5 sm:py-4">
          <div className="flex-1 animate-pulse rounded-2xl border border-slate-200/80 bg-white/70 dark:border-zinc-800 dark:bg-zinc-900/60" />
        </div>
      ) : error ? (
        <div className="mx-auto w-full max-w-5xl p-4 sm:px-5 sm:py-6">
          <div className="rounded-2xl border border-red-200 bg-red-50 p-5 text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
            <p className="text-sm font-semibold">에디터 연결 중 오류가 발생했어요</p>
            <p className="mt-1 text-xs leading-relaxed">{error.message}</p>
            <button
              type="button"
              onClick={retry}
              className="mt-3 inline-flex items-center rounded-xl bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
            >
              다시 연결 시도
            </button>
          </div>
        </div>
      ) : (
        <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col sm:px-5 sm:py-4">
          <div className="relative flex flex-1 flex-col border-b border-slate-200/80 bg-white sm:rounded-2xl sm:border sm:shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
            {/* Editor Canvas (no padding on relative wrapper so RemoteCursorsOverlay inset-0 aligns 1:1 with textarea) */}
            <div className="relative flex flex-1 flex-col">
              <RemoteCursorsOverlay
                textareaRef={textareaRef}
                text={mirrorText}
                cursors={remoteCursors}
                scrollVersion={scrollVersion}
              />
              <textarea
                ref={textareaRef}
                aria-label="실시간 협업 텍스트 에디터"
                className="relative z-10 min-h-[calc(100dvh-7.5rem)] w-full flex-1 resize-none border-0 bg-transparent p-4 text-base leading-7 text-slate-900 placeholder-slate-400 outline-none focus:outline-none sm:min-h-[68vh] sm:p-6 dark:text-zinc-100 dark:placeholder-zinc-500"
                placeholder="여기에 자유롭게 작성해 보세요. 링크를 공유하면 여러 기기에서 커서 깨짐 없이 동시에 편집할 수 있어요."
                onInput={handleInput}
                onPaste={handlePaste}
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

            {/* Floating Length Limit Toast */}
            {limitToast && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-none absolute right-3 bottom-11 left-3 z-30 flex justify-center"
              >
                <div className="rounded-full border border-amber-300/80 bg-amber-50/95 px-3.5 py-1.5 text-xs font-medium text-amber-900 shadow-sm backdrop-blur-xs dark:border-amber-500/30 dark:bg-zinc-800/95 dark:text-amber-200">
                  {limitToast}
                </div>
              </div>
            )}

            {/* Compact Single-Line Footer Status Bar */}
            <footer className="flex items-center justify-between gap-2 border-t border-slate-100 px-3.5 py-2 text-[11px] text-slate-500 tabular-nums select-none sm:px-5 dark:border-zinc-800/90 dark:text-zinc-400">
              <div className="flex min-w-0 items-center gap-2.5 truncate">
                <span>
                  줄 {metrics.line.toLocaleString()}, 열 {metrics.column.toLocaleString()}
                </span>
                {metrics.selectedLength > 0 && (
                  <span className="font-medium text-indigo-600 dark:text-indigo-400">
                    {metrics.selectedLength.toLocaleString()}자 선택
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2.5">
                <span className="hidden sm:inline">{metrics.lineCount.toLocaleString()}줄</span>
                <span className="hidden sm:inline">{metrics.wordCount.toLocaleString()}단어</span>
                <span
                  className={
                    isAtLengthLimit
                      ? 'font-semibold text-rose-600 dark:text-rose-400'
                      : isNearLengthLimit
                        ? 'font-medium text-amber-600 dark:text-amber-400'
                        : ''
                  }
                  title={`문서 최대 길이: ${maxDocLength.toLocaleString()}자`}
                >
                  {metrics.charCount.toLocaleString()} / {maxDocLength.toLocaleString()}자
                </span>
              </div>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
