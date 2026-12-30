import { LOBBY_DOC_KEY } from './limits';

export type SelectionDirection = 'forward' | 'backward' | 'none';

export interface SelectionRange {
  start: number;
  end: number;
  direction: SelectionDirection;
}

export interface TextEdit {
  from: number;
  to: number;
  inserted: string;
}

export interface TextEditOp {
  from: number;
  to: number;
  insertedLen: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/**
 * Computes the minimal single replacement edit `(from, to, inserted)` that transforms `prev` into `curr`.
 *
 * When repeated characters make the edit location ambiguous (e.g., inserting `"a"` into `"aaa"`),
 * `caretAfter` (the caret index immediately after the local edit) disambiguates the exact site.
 * Also avoids splitting UTF-16 surrogate pairs so emoji/astral characters are always edited atomically.
 */
export function computeMinimalEdit(
  prev: string,
  curr: string,
  caretAfter?: number,
): TextEdit | null {
  if (prev === curr) {
    return null;
  }

  const prevLen = prev.length;
  const currLen = curr.length;
  const minLen = Math.min(prevLen, currLen);

  let maxPrefix = 0;
  while (maxPrefix < minLen && prev.charCodeAt(maxPrefix) === curr.charCodeAt(maxPrefix)) {
    maxPrefix++;
  }

  let maxSuffix = 0;
  while (
    maxSuffix < minLen &&
    prev.charCodeAt(prevLen - 1 - maxSuffix) === curr.charCodeAt(currLen - 1 - maxSuffix)
  ) {
    maxSuffix++;
  }

  let prefix: number;
  let suffix: number;

  if (maxPrefix + maxSuffix <= minLen) {
    // Unique non-overlapping diff
    prefix = maxPrefix;
    suffix = maxSuffix;
  } else {
    // Overlapping repeated characters: use caretAfter to place the edit right before the caret
    const effectiveCaret =
      typeof caretAfter === 'number' && Number.isFinite(caretAfter)
        ? clamp(caretAfter, 0, currLen)
        : currLen;
    const preferredSuffix = currLen - effectiveCaret;
    const minSuffix = Math.max(0, minLen - maxPrefix);
    suffix = clamp(preferredSuffix, minSuffix, maxSuffix);
    prefix = Math.min(maxPrefix, prevLen - suffix, currLen - suffix);
  }

  // Never split a UTF-16 surrogate pair at the edit boundary
  if (prefix > 0 && isHighSurrogate(prev.charCodeAt(prefix - 1))) {
    prefix--;
  }
  if (suffix > 0 && isLowSurrogate(prev.charCodeAt(prevLen - suffix))) {
    suffix--;
  }

  // Ensure prefix + suffix never exceeds minLen after boundary adjustment
  if (prefix + suffix > minLen) {
    suffix = Math.max(0, minLen - prefix);
  }

  const from = prefix;
  const to = prevLen - suffix;
  const inserted = curr.slice(prefix, currLen - suffix);

  return { from, to, inserted };
}

/**
 * Maps a single character index across an edit operation `[from, to)` -> `insertedLen` characters.
 *
 * `assoc = -1` (left-gravity): sticks to the character before the index (default for collapsed carets
 * and selection end, so remote inserts at the exact caret do not drag the user's cursor away).
 * `assoc = +1` (right-gravity): sticks to the character after the index (used for selection start
 * when non-collapsed, so remote inserts right before the selection do not expand the selection).
 */
export function mapPosition(
  pos: number,
  from: number,
  to: number,
  insertedLen: number,
  assoc: -1 | 1 = -1,
): number {
  const delta = insertedLen - (to - from);

  if (from === to) {
    if (pos < from) return pos;
    if (pos > from) return pos + insertedLen;
    return assoc > 0 ? pos + insertedLen : pos;
  }

  if (pos <= from) return pos;
  if (pos >= to) return pos + delta;
  // Strictly inside the deleted/replaced range (from < pos < to)
  return assoc > 0 ? from + insertedLen : from;
}

/**
 * Transforms a selection (or collapsed cursor) across a single edit operation while preserving
 * selection direction and guaranteeing `0 <= start <= end`.
 */
export function transformSelectionByOp(selection: SelectionRange, op: TextEditOp): SelectionRange {
  const { start, end, direction } = selection;
  const { from, to, insertedLen } = op;

  if (start === end) {
    const mapped = Math.max(0, mapPosition(start, from, to, insertedLen, -1));
    return { start: mapped, end: mapped, direction: 'none' };
  }

  // Entire selection fell inside the deleted/replaced span -> collapse to the edit start
  if (from < to && start >= from && end <= to) {
    const collapsed = Math.max(0, from);
    return { start: collapsed, end: collapsed, direction: 'none' };
  }

  const newStart = Math.max(0, mapPosition(start, from, to, insertedLen, 1));
  const newEnd = Math.max(0, mapPosition(end, from, to, insertedLen, -1));

  if (newStart >= newEnd) {
    return { start: newStart, end: newStart, direction: 'none' };
  }

  return { start: newStart, end: newEnd, direction };
}

/**
 * Transforms a selection sequentially through a list of remote edit operations and clamps to `maxLength`.
 */
export function transformSelectionByOps(
  selection: SelectionRange,
  ops: ReadonlyArray<TextEditOp>,
  maxLength?: number,
): SelectionRange {
  let current = selection;
  for (const op of ops) {
    current = transformSelectionByOp(current, op);
  }
  if (typeof maxLength === 'number') {
    return clampSelection(current, maxLength);
  }
  return current;
}

/**
 * Transforms a pending local edit range `[from, to]` (e.g., accumulated during IME composition)
 * through remote edit operations that arrived before the local edit was committed.
 */
export function transformEditRangeByOps(
  from: number,
  to: number,
  ops: ReadonlyArray<TextEditOp>,
  maxLength: number,
): [number, number] {
  let mappedFrom = from;
  let mappedTo = to;

  for (const op of ops) {
    if (mappedFrom === mappedTo) {
      // Point insertion (e.g., typing Korean without replacing selected text):
      // Shift right when remote inserts strictly before OR at the composition anchor?
      // Using right-gravity (`+1`) for pure insert at `mappedFrom` ensures remote text inserted
      // at the exact same spot stays ahead rather than splitting/reordering unexpectedly,
      // while strictly-after remote inserts leave `mappedFrom` untouched.
      const next = mapPosition(mappedFrom, op.from, op.to, op.insertedLen, -1);
      mappedFrom = next;
      mappedTo = next;
    } else if (op.from < op.to && mappedFrom >= op.from && mappedTo <= op.to) {
      // The entire replaced range was already deleted remotely; turn into an insertion at op.from
      mappedFrom = op.from;
      mappedTo = op.from;
    } else {
      mappedFrom = mapPosition(mappedFrom, op.from, op.to, op.insertedLen, 1);
      mappedTo = mapPosition(mappedTo, op.from, op.to, op.insertedLen, -1);
      if (mappedFrom > mappedTo) {
        mappedTo = mappedFrom;
      }
    }
  }

  const clampedFrom = clamp(mappedFrom, 0, maxLength);
  const clampedTo = clamp(mappedTo, clampedFrom, maxLength);
  return [clampedFrom, clampedTo];
}

export function clampSelection(selection: SelectionRange, maxLength: number): SelectionRange {
  const safeMax = Math.max(0, maxLength);
  const start = clamp(selection.start, 0, safeMax);
  const end = clamp(selection.end, start, safeMax);
  return {
    start,
    end,
    direction: start === end ? 'none' : selection.direction,
  };
}

/**
 * Computes 1-based line and column numbers for a character index in `text`.
 */
export function getLineAndColumn(text: string, index: number): { line: number; column: number } {
  const safeIndex = clamp(index, 0, text.length);
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < safeIndex; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: safeIndex - lastNewline };
}

/**
 * Truncates `text` to at most `maxLength` UTF-16 code units without ever leaving an orphaned
 * high surrogate at the end (protecting emoji and astral characters).
 */
export function truncateSurrogateSafe(
  text: string,
  maxLength: number,
): { text: string; truncated: boolean } {
  const safeMax = Math.max(0, Math.floor(maxLength));
  if (text.length <= safeMax) {
    return { text, truncated: false };
  }
  let end = safeMax;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
    end--;
  }
  return { text: text.slice(0, end), truncated: true };
}

/**
 * Clamps a candidate replacement `(from, to, inserted)` on a string of `baseLength` so that
 * the resulting document length never exceeds `maxLength` (except pure deletions, which are
 * always allowed even if concurrent edits temporarily exceeded `maxLength`).
 */
export function clampEditToMaxLength(
  baseLength: number,
  from: number,
  to: number,
  inserted: string,
  maxLength: number,
): { inserted: string; truncated: boolean } {
  if (inserted.length === 0) {
    return { inserted: '', truncated: false };
  }
  const safeBase = Math.max(0, baseLength);
  const safeFrom = clamp(from, 0, safeBase);
  const safeTo = clamp(to, safeFrom, safeBase);
  const deletedLen = safeTo - safeFrom;
  const remainingLen = safeBase - deletedLen;
  const allowedInsertLen = Math.max(0, Math.floor(maxLength) - remainingLen);

  if (inserted.length <= allowedInsertLen) {
    return { inserted, truncated: false };
  }

  const sliced = truncateSurrogateSafe(inserted, allowedInsertLen);
  return { inserted: sliced.text, truncated: true };
}

/**
 * Validates whether a document key is safe and accepted by Yorkie servers.
 * Yorkie document keys allow URL-safe slug characters (alphanumeric, `.`, `_`, `~`, `-`) up to 120 chars.
 */
export const DOC_KEY_PATTERN = /^[a-zA-Z0-9._~-]{1,120}$/;

export function isValidDocKey(key: string): boolean {
  return key !== LOBBY_DOC_KEY && DOC_KEY_PATTERN.test(key);
}

export function sanitizeDocKey(input: string): string {
  const cleaned = input
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._~-]/g, '')
    .slice(0, 120);
  return cleaned === LOBBY_DOC_KEY ? '' : cleaned;
}
