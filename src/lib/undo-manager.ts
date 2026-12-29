import { mapPosition, type TextEditOp } from './text-sync';

export interface HistoryEntry {
  /** Start index of the range in the current document that this action will replace. */
  from: number;
  /** End index of the range in the current document that this action will replace. */
  to: number;
  /** Expected text currently occupying `[from, to)` (verified before applying so remote edits are never corrupted). */
  expected: string;
  /** Replacement text to restore when applying this undo/redo step. */
  replacement: string;
  /** Caret position to place after applying this entry. */
  caretAfter: number;
  /** Timestamp for coalescing rapid consecutive single-character typing. */
  timestamp: number;
  /** Whether this entry can coalesce with the next contiguous insert/delete. */
  coalesceKind: 'insert' | 'delete' | 'none';
}

const MAX_HISTORY = 200;
const COALESCE_WINDOW_MS = 600;

/**
 * Collaborative-safe local Undo/Redo stack.
 *
 * Unlike native `<textarea>` undo (which breaks whenever `textarea.value` is updated by remote edits),
 * this manager tracks only local edits, transforms their ranges across incoming remote operations,
 * and validates expected text before reverting so other users' concurrent edits are never overwritten.
 */
export class CollabUndoManager {
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];

  recordLocalEdit(
    from: number,
    to: number,
    deleted: string,
    inserted: string,
    now = Date.now(),
  ): void {
    if (deleted === inserted) return;

    this.redoStack = [];

    const isSingleInsert = deleted.length === 0 && inserted.length > 0 && inserted.length <= 4;
    const isSingleDelete = inserted.length === 0 && deleted.length > 0 && deleted.length <= 4;
    const coalesceKind: HistoryEntry['coalesceKind'] = isSingleInsert
      ? 'insert'
      : isSingleDelete
        ? 'delete'
        : 'none';

    const top = this.undoStack[this.undoStack.length - 1];

    // Coalesce contiguous typing (e.g., "h" + "e" + "l" + "l" + "o") within COALESCE_WINDOW_MS
    if (
      top &&
      coalesceKind === 'insert' &&
      top.coalesceKind === 'insert' &&
      now - top.timestamp <= COALESCE_WINDOW_MS &&
      from === top.to &&
      !inserted.includes('\n') &&
      !top.expected.includes('\n')
    ) {
      top.to += inserted.length;
      top.expected += inserted;
      top.timestamp = now;
      return;
    }

    // Coalesce contiguous backspacing within COALESCE_WINDOW_MS
    if (
      top &&
      coalesceKind === 'delete' &&
      top.coalesceKind === 'delete' &&
      now - top.timestamp <= COALESCE_WINDOW_MS &&
      to === top.from &&
      !deleted.includes('\n') &&
      !top.replacement.includes('\n')
    ) {
      top.from = from;
      top.to = from;
      top.replacement = deleted + top.replacement;
      top.caretAfter = from + top.replacement.length;
      top.timestamp = now;
      return;
    }

    this.undoStack.push({
      from,
      to: from + inserted.length,
      expected: inserted,
      replacement: deleted,
      caretAfter: from + deleted.length,
      timestamp: now,
      coalesceKind,
    });

    if (this.undoStack.length > MAX_HISTORY) {
      this.undoStack.shift();
    }
  }

  /**
   * Transforms stored undo/redo ranges across incoming remote edit operations.
   * Any entry whose target text was directly modified by a remote edit is dropped so undo
   * never destroys another user's edits.
   */
  transformByRemoteOps(ops: ReadonlyArray<TextEditOp>): void {
    if (ops.length === 0) return;
    this.undoStack = this.transformStack(this.undoStack, ops);
    this.redoStack = this.transformStack(this.redoStack, ops);
  }

  private transformStack(stack: HistoryEntry[], ops: ReadonlyArray<TextEditOp>): HistoryEntry[] {
    const surviving: HistoryEntry[] = [];

    for (const entry of stack) {
      let { from, to, caretAfter } = entry;
      let invalidated = false;

      for (const op of ops) {
        // Check whether the remote edit strictly intersects the text we would undo/redo
        if (from < to) {
          const touchesInside =
            op.from === op.to ? op.from > from && op.from < to : op.from < to && op.to > from;
          if (touchesInside) {
            invalidated = true;
            break;
          }
          from = mapPosition(from, op.from, op.to, op.insertedLen, 1);
          to = mapPosition(to, op.from, op.to, op.insertedLen, -1);
          caretAfter = mapPosition(caretAfter, op.from, op.to, op.insertedLen, -1);
        } else {
          // Point insertion undo (restoring deleted text at `from`):
          // If remote deleted across `from`, drop to avoid re-inserting stale text in a deleted block
          if (op.from < from && op.to > from) {
            invalidated = true;
            break;
          }
          const delta = op.insertedLen - (op.to - op.from);
          const nextFrom = mapPosition(from, op.from, op.to, op.insertedLen, -1);
          from = nextFrom;
          to = nextFrom;
          // Preserve relative offset of caretAfter
          caretAfter = Math.max(nextFrom, caretAfter + (op.from < entry.from ? delta : 0));
        }
      }

      if (!invalidated && from <= to && from >= 0) {
        surviving.push({
          ...entry,
          from,
          to,
          caretAfter: from + entry.replacement.length,
          coalesceKind: 'none', // Never coalesce across remote edits
        });
      }
    }

    return surviving;
  }

  popUndo(
    currentText: string,
  ): { from: number; to: number; replacement: string; caretAfter: number } | null {
    while (this.undoStack.length > 0) {
      const entry = this.undoStack.pop()!;
      if (
        entry.from >= 0 &&
        entry.to <= currentText.length &&
        currentText.slice(entry.from, entry.to) === entry.expected
      ) {
        this.redoStack.push({
          from: entry.from,
          to: entry.from + entry.replacement.length,
          expected: entry.replacement,
          replacement: entry.expected,
          caretAfter: entry.from + entry.expected.length,
          timestamp: Date.now(),
          coalesceKind: 'none',
        });
        return {
          from: entry.from,
          to: entry.to,
          replacement: entry.replacement,
          caretAfter: entry.from + entry.replacement.length,
        };
      }
    }
    return null;
  }

  popRedo(
    currentText: string,
  ): { from: number; to: number; replacement: string; caretAfter: number } | null {
    while (this.redoStack.length > 0) {
      const entry = this.redoStack.pop()!;
      if (
        entry.from >= 0 &&
        entry.to <= currentText.length &&
        currentText.slice(entry.from, entry.to) === entry.expected
      ) {
        this.undoStack.push({
          from: entry.from,
          to: entry.from + entry.replacement.length,
          expected: entry.replacement,
          replacement: entry.expected,
          caretAfter: entry.from + entry.expected.length,
          timestamp: Date.now(),
          coalesceKind: 'none',
        });
        return {
          from: entry.from,
          to: entry.to,
          replacement: entry.replacement,
          caretAfter: entry.from + entry.replacement.length,
        };
      }
    }
    return null;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}
