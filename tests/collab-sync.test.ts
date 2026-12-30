import test from 'node:test';
import assert from 'node:assert/strict';
import yorkie, { type Text as YorkieText } from '@yorkie-js/sdk';
import {
  clampEditToMaxLength,
  computeMinimalEdit,
  truncateSurrogateSafe,
  transformSelectionByOp,
  transformSelectionByOps,
  transformEditRangeByOps,
  getLineAndColumn,
  isValidDocKey,
  sanitizeDocKey,
  type SelectionRange,
  type TextEditOp,
} from '../src/lib/text-sync';
import { aggregateLobbyRooms, EMPTY_ROOM_GRACE_MS, LOBBY_DOC_KEY } from '../src/lib/limits';
import { CollabUndoManager } from '../src/lib/undo-manager';

function applyEdit(text: string, from: number, to: number, inserted: string): string {
  return text.slice(0, from) + inserted + text.slice(to);
}

test('computeMinimalEdit: basic insert, delete, replace', () => {
  assert.deepEqual(computeMinimalEdit('hello', 'hello world', 11), {
    from: 5,
    to: 5,
    inserted: ' world',
  });
  assert.deepEqual(computeMinimalEdit('hello world', 'hello', 5), {
    from: 5,
    to: 11,
    inserted: '',
  });
  assert.deepEqual(computeMinimalEdit('hello world', 'hello yorkie', 12), {
    from: 6,
    to: 11,
    inserted: 'yorkie',
  });
  assert.equal(computeMinimalEdit('same', 'same', 2), null);
});

test('computeMinimalEdit: disambiguates repeated characters using caretAfter', () => {
  // Insert 'a' at index 1 in "aaa" -> "aaaa", caret ends at 2
  const ins = computeMinimalEdit('aaa', 'aaaa', 2);
  assert.deepEqual(ins, { from: 1, to: 1, inserted: 'a' });
  assert.equal(applyEdit('aaa', ins!.from, ins!.to, ins!.inserted), 'aaaa');

  // Backspace at index 2 in "aaaa" -> "aaa", caret ends at 1
  const del = computeMinimalEdit('aaaa', 'aaa', 1);
  assert.deepEqual(del, { from: 1, to: 2, inserted: '' });
  assert.equal(applyEdit('aaaa', del!.from, del!.to, del!.inserted), 'aaa');

  // Insert newline between duplicate blank lines
  const nl = computeMinimalEdit('\n\n\n', '\n\n\n\n', 2);
  assert.deepEqual(nl, { from: 1, to: 1, inserted: '\n' });
});

test('computeMinimalEdit: never splits UTF-16 surrogate pairs (emoji)', () => {
  const edit = computeMinimalEdit('😀', '😁', 2);
  assert.deepEqual(edit, { from: 0, to: 2, inserted: '😁' });
  assert.equal(applyEdit('😀', edit!.from, edit!.to, edit!.inserted), '😁');

  const surrounded = computeMinimalEdit('안녕😀세계', '안녕😁세계', 4);
  assert.deepEqual(surrounded, { from: 2, to: 4, inserted: '😁' });
  assert.equal(
    applyEdit('안녕😀세계', surrounded!.from, surrounded!.to, surrounded!.inserted),
    '안녕😁세계',
  );
});

test('transformSelectionByOp: collapsed cursor across insert, delete, replace', () => {
  // Insert before cursor -> shifts right
  assert.deepEqual(
    transformSelectionByOp(
      { start: 6, end: 6, direction: 'none' },
      { from: 0, to: 0, insertedLen: 4 },
    ),
    { start: 10, end: 10, direction: 'none' },
  );

  // Insert at exact collapsed cursor -> stays (left-gravity: not dragged by remote typist)
  assert.deepEqual(
    transformSelectionByOp(
      { start: 5, end: 5, direction: 'none' },
      { from: 5, to: 5, insertedLen: 3 },
    ),
    { start: 5, end: 5, direction: 'none' },
  );

  // Insert after cursor -> untouched
  assert.deepEqual(
    transformSelectionByOp(
      { start: 2, end: 2, direction: 'none' },
      { from: 5, to: 5, insertedLen: 10 },
    ),
    { start: 2, end: 2, direction: 'none' },
  );

  // Deletion overlapping cursor -> collapses to deletion start (NOT 0!)
  assert.deepEqual(
    transformSelectionByOp(
      { start: 8, end: 8, direction: 'none' },
      { from: 5, to: 15, insertedLen: 0 },
    ),
    { start: 5, end: 5, direction: 'none' },
  );

  // Deletion strictly before cursor -> shifts left
  assert.deepEqual(
    transformSelectionByOp(
      { start: 12, end: 12, direction: 'none' },
      { from: 2, to: 7, insertedLen: 0 },
    ),
    { start: 7, end: 7, direction: 'none' },
  );

  // Replacement ending exactly at cursor -> shifts to end of replacement
  assert.deepEqual(
    transformSelectionByOp(
      { start: 9, end: 9, direction: 'none' },
      { from: 4, to: 9, insertedLen: 2 },
    ),
    { start: 6, end: 6, direction: 'none' },
  );
});

test('transformSelectionByOp: non-collapsed selection preserves selected text and direction', () => {
  // Backward selection of "world" in "hello world" ([6, 11])
  const sel: SelectionRange = { start: 6, end: 11, direction: 'backward' };

  // Remote insert right before selection start (index 6) -> selection moves right, does NOT include remote text
  assert.deepEqual(transformSelectionByOp(sel, { from: 6, to: 6, insertedLen: 3 }), {
    start: 9,
    end: 14,
    direction: 'backward',
  });

  // Remote insert right after selection end (index 11) -> selection stays [6, 11]
  assert.deepEqual(transformSelectionByOp(sel, { from: 11, to: 11, insertedLen: 3 }), {
    start: 6,
    end: 11,
    direction: 'backward',
  });

  // Remote insert strictly inside selection -> selection expands to include it
  assert.deepEqual(transformSelectionByOp(sel, { from: 8, to: 8, insertedLen: 2 }), {
    start: 6,
    end: 13,
    direction: 'backward',
  });

  // Remote replaces entire region containing selection -> collapses cleanly without inverting start > end
  assert.deepEqual(
    transformSelectionByOp(
      { start: 5, end: 8, direction: 'forward' },
      { from: 4, to: 9, insertedLen: 2 },
    ),
    { start: 4, end: 4, direction: 'none' },
  );

  // Remote replaces range overlapping left edge of selection -> selection starts right after replacement
  assert.deepEqual(
    transformSelectionByOp(
      { start: 6, end: 12, direction: 'forward' },
      { from: 4, to: 9, insertedLen: 2 },
    ),
    { start: 6, end: 9, direction: 'forward' },
  );
});

test('transformEditRangeByOps: IME composition anchor survives concurrent remote edits', () => {
  // User starts typing Korean at index 6 ("Hello |world") while remote inserts "ABC " at 0 and "!!!" at end
  const remoteOps: TextEditOp[] = [
    { from: 0, to: 0, insertedLen: 4 },
    { from: 15, to: 15, insertedLen: 3 },
  ];
  const [from, to] = transformEditRangeByOps(6, 6, remoteOps, 18);
  assert.deepEqual([from, to], [10, 10]);

  // User had selected "world" [6, 11] and started Korean IME while remote deleted "Hello " [0, 6]
  const [from2, to2] = transformEditRangeByOps(6, 11, [{ from: 0, to: 6, insertedLen: 0 }], 5);
  assert.deepEqual([from2, to2], [0, 5]);
});

test('CollabUndoManager: undoes only local edits after remote edits shift offsets', () => {
  const undo = new CollabUndoManager();
  let text = 'hello';

  // Local user types " world"
  undo.recordLocalEdit(5, 5, '', ' world', 1000);
  text = applyEdit(text, 5, 5, ' world'); // "hello world"

  // Remote user inserts "ABC " at start
  text = applyEdit(text, 0, 0, 'ABC '); // "ABC hello world"
  undo.transformByRemoteOps([{ from: 0, to: 0, insertedLen: 4 }]);

  // Local undo should remove ONLY " world", keeping remote's "ABC " intact
  const step = undo.popUndo(text);
  assert.ok(step);
  text = applyEdit(text, step.from, step.to, step.replacement);
  assert.equal(text, 'ABC hello');
  assert.equal(step.caretAfter, 9);

  // Redo should restore " world"
  const redoStep = undo.popRedo(text);
  assert.ok(redoStep);
  text = applyEdit(text, redoStep.from, redoStep.to, redoStep.replacement);
  assert.equal(text, 'ABC hello world');
  assert.equal(redoStep.caretAfter, 15);
});

test('CollabUndoManager: skips undo entry if remote modified the exact local text', () => {
  const undo = new CollabUndoManager();
  let text = 'hello';

  undo.recordLocalEdit(5, 5, '', ' world', 1000);
  text = applyEdit(text, 5, 5, ' world'); // "hello world"

  // Remote edits inside " world" (replaces "wor" at [6, 9) with "WOR")
  text = applyEdit(text, 6, 9, 'WOR'); // "hello WORld"
  undo.transformByRemoteOps([{ from: 6, to: 9, insertedLen: 3 }]);

  assert.equal(undo.canUndo(), false);
  assert.equal(undo.popUndo(text), null);
});

test('Multi-session Yorkie CRDT simulation: 3 concurrent sessions converge with exact cursors', () => {
  interface SimDoc {
    content: YorkieText;
  }

  // Create 3 independent Yorkie replicas simulating 3 browser tabs/users
  const docs = [
    new yorkie.Document<SimDoc>('shared-doc'),
    new yorkie.Document<SimDoc>('shared-doc'),
    new yorkie.Document<SimDoc>('shared-doc'),
  ];
  docs[0].setActor('000000000000000000000001');
  docs[1].setActor('000000000000000000000002');
  docs[2].setActor('000000000000000000000003');

  // Initial shared document created by client 0 and synced to 1 and 2
  docs[0].update((r) => {
    r.content = new yorkie.Text();
    r.content.edit(0, 0, '첫줄\n둘째줄\n셋째줄');
  });
  const initPack = docs[0].createChangePack();
  docs[1].applyChangePack(initPack);
  docs[2].applyChangePack(initPack);
  // Ack client 0's initial change
  const ackInit = Object.assign(Object.create(Object.getPrototypeOf(initPack)), initPack, {
    changes: [],
  });
  docs[0].applyChangePack(ackInit);

  // Track each session's textarea cursor independently via remote-change subscription
  const cursors: SelectionRange[] = [
    { start: 2, end: 2, direction: 'none' }, // Session 0 at end of "첫줄|"
    { start: 6, end: 6, direction: 'none' }, // Session 1 at end of "둘째줄|"
    { start: 10, end: 10, direction: 'none' }, // Session 2 at end of "셋째줄|"
  ];

  docs.forEach((doc, idx) => {
    doc.subscribe('$.content', (event) => {
      if (event.type !== 'remote-change') return;
      const ops: TextEditOp[] = [];
      for (const op of event.value.operations) {
        if (op.type === 'edit') {
          ops.push({
            from: op.from,
            to: op.to,
            insertedLen: op.value?.content?.length ?? 0,
          });
        }
      }
      const nextText = doc.getRoot().content.toString();
      cursors[idx] = transformSelectionByOps(cursors[idx], ops, nextText.length);
    });
  });

  // Helper to simulate local typing at session's cursor
  const typeAtCursor = (idx: number, str: string) => {
    const doc = docs[idx];
    const sel = cursors[idx];
    doc.update((r) => {
      r.content.edit(sel.start, sel.end, str);
    });
    const nextPos = sel.start + str.length;
    cursors[idx] = { start: nextPos, end: nextPos, direction: 'none' };
  };

  // All 3 sessions type concurrently BEFORE any sync!
  typeAtCursor(0, ' [A입력]');
  typeAtCursor(1, ' [B입력-한글😀]');
  typeAtCursor(2, ' [C입력]');

  // Capture each session's outgoing ChangePack before applying remote packs
  const packs = docs.map((d) => d.createChangePack());

  // Deliver remote packs in different orders to simulate real network interleaving
  docs[0].applyChangePack(packs[1]);
  docs[0].applyChangePack(packs[2]);

  docs[1].applyChangePack(packs[2]);
  docs[1].applyChangePack(packs[0]);

  docs[2].applyChangePack(packs[0]);
  docs[2].applyChangePack(packs[1]);

  const expected = '첫줄 [A입력]\n둘째줄 [B입력-한글😀]\n셋째줄 [C입력]';
  assert.equal(docs[0].getRoot().content.toString(), expected);
  assert.equal(docs[1].getRoot().content.toString(), expected);
  assert.equal(docs[2].getRoot().content.toString(), expected);

  // Verify EVERY session's cursor stayed right after its own typed text!
  assert.equal(expected.slice(0, cursors[0].start), '첫줄 [A입력]');
  assert.equal(expected.slice(0, cursors[1].start), '첫줄 [A입력]\n둘째줄 [B입력-한글😀]');
  assert.equal(expected.slice(0, cursors[2].start), expected);
});

test('getLineAndColumn and docKey helpers', () => {
  assert.deepEqual(getLineAndColumn('abc\ndef\nghi', 0), { line: 1, column: 1 });
  assert.deepEqual(getLineAndColumn('abc\ndef\nghi', 3), { line: 1, column: 4 });
  assert.deepEqual(getLineAndColumn('abc\ndef\nghi', 4), { line: 2, column: 1 });
  assert.deepEqual(getLineAndColumn('abc\ndef\nghi', 10), { line: 3, column: 3 });

  assert.equal(isValidDocKey('team-notes_2026.1'), true);
  assert.equal(isValidDocKey('has spaces'), false);
  assert.equal(isValidDocKey('한글키'), false);
  assert.equal(isValidDocKey(LOBBY_DOC_KEY), false);
  assert.equal(sanitizeDocKey('  My Team Notes!  '), 'My-Team-Notes');
  assert.equal(sanitizeDocKey(LOBBY_DOC_KEY), '');
});

test('truncateSurrogateSafe and clampEditToMaxLength enforce max document length safely', () => {
  // Fits within limit
  assert.deepEqual(clampEditToMaxLength(5, 5, 5, ' world', 20), {
    inserted: ' world',
    truncated: false,
  });

  // Partial truncation at exact character boundary
  assert.deepEqual(clampEditToMaxLength(8, 8, 8, '12345', 10), {
    inserted: '12',
    truncated: true,
  });

  // Replacement frees deleted characters before computing remaining capacity
  assert.deepEqual(clampEditToMaxLength(10, 4, 8, 'ABCDEF', 10), {
    inserted: 'ABCD',
    truncated: true,
  });

  // Pure deletion is always allowed even if concurrent edits momentarily exceeded maxLength
  assert.deepEqual(clampEditToMaxLength(15, 2, 7, '', 10), {
    inserted: '',
    truncated: false,
  });

  // Never leaves an orphaned UTF-16 high surrogate when truncating an emoji at the boundary
  // '😀' is 2 UTF-16 code units; with 1 unit remaining, it must truncate to '' rather than half-emoji
  const emojiCut = clampEditToMaxLength(9, 9, 9, '😀가', 10);
  assert.deepEqual(emojiCut, { inserted: '', truncated: true });

  // With 2 units remaining, the full emoji fits cleanly
  const emojiFits = clampEditToMaxLength(8, 8, 8, '😀가', 10);
  assert.deepEqual(emojiFits, { inserted: '😀', truncated: true });

  assert.deepEqual(truncateSurrogateSafe('안녕😀세계', 3), {
    text: '안녕',
    truncated: true,
  });
  assert.deepEqual(truncateSurrogateSafe('안녕😀세계', 4), {
    text: '안녕😀',
    truncated: true,
  });
});

test('aggregateLobbyRooms separates live open rooms, saved rooms, and stale empty rooms', () => {
  const now = 100_000;
  const rooms = {
    'sprint-notes': {
      key: 'sprint-notes',
      createdAt: 50_000,
      updatedAt: 95_000,
      charCount: 420,
    },
    'saved-memo': {
      key: 'saved-memo',
      createdAt: 40_000,
      updatedAt: 90_000,
      charCount: 128,
    },
    'abandoned-empty': {
      key: 'abandoned-empty',
      createdAt: 10_000,
      updatedAt: now - EMPTY_ROOM_GRACE_MS - 1000,
      charCount: 0,
    },
  };

  const presences = [
    {
      clientID: 'c1',
      presence: { roomKey: 'sprint-notes', name: '빠른 여우', color: '#4f46e5', joinedAt: 80_000 },
    },
    {
      clientID: 'c2',
      presence: {
        roomKey: 'sprint-notes',
        name: '차분한 수달',
        color: '#059669',
        joinedAt: 85_000,
      },
    },
    {
      clientID: 'c3',
      presence: {
        roomKey: 'ephemeral-live',
        name: '명랑한 판다',
        color: '#e11d48',
        joinedAt: 99_000,
      },
    },
    {
      clientID: 'lobby-viewer',
      presence: { roomKey: null, name: '구경꾼', color: '#0891b2', joinedAt: 99_500 },
    },
  ];

  const summary = aggregateLobbyRooms(rooms, presences, now);

  assert.deepEqual(
    summary.openRooms.map((r) => ({ key: r.key, activeCount: r.activeCount })),
    [
      { key: 'sprint-notes', activeCount: 2 },
      { key: 'ephemeral-live', activeCount: 1 },
    ],
  );
  assert.deepEqual(
    summary.savedRooms.map((r) => r.key),
    ['saved-memo'],
  );
  assert.deepEqual(Array.from(summary.trackedKeys).sort(), [
    'ephemeral-live',
    'saved-memo',
    'sprint-notes',
  ]);
  assert.deepEqual(summary.staleEmptyKeys, ['abandoned-empty']);
});

test('Multi-session randomized stress test: 4 concurrent sessions converge with valid cursors', () => {
  interface SimDoc {
    content: YorkieText;
  }

  const clientCount = 4;
  const docs = Array.from({ length: clientCount }, (_, i) => {
    const d = new yorkie.Document<SimDoc>('stress-doc');
    d.setActor(`00000000000000000000000${i + 1}`);
    return d;
  });

  docs[0].update((r) => {
    r.content = new yorkie.Text();
    r.content.edit(0, 0, '시작 문장입니다. Hello World!\n두 번째 줄입니다.');
  });
  const initPack = docs[0].createChangePack();
  for (let i = 1; i < clientCount; i++) {
    docs[i].applyChangePack(initPack);
  }
  const ackInit = Object.assign(Object.create(Object.getPrototypeOf(initPack)), initPack, {
    changes: [],
  });
  docs[0].applyChangePack(ackInit);

  const cursors: SelectionRange[] = [
    { start: 0, end: 0, direction: 'none' },
    { start: 5, end: 10, direction: 'forward' },
    { start: 18, end: 18, direction: 'none' },
    { start: 25, end: 29, direction: 'backward' },
  ];

  // Track each replica's synced text mirror (just like textarea.value)
  const mirrors = docs.map((d) => d.getRoot().content.toString());

  docs.forEach((doc, idx) => {
    doc.subscribe('$.content', (event) => {
      if (event.type !== 'remote-change') return;
      const ops: TextEditOp[] = [];
      for (const op of event.value.operations) {
        if (op.type === 'edit') {
          ops.push({
            from: op.from,
            to: op.to,
            insertedLen: op.value?.content?.length ?? 0,
          });
        }
      }
      const nextText = doc.getRoot().content.toString();
      mirrors[idx] = nextText;
      cursors[idx] = transformSelectionByOps(cursors[idx], ops, nextText.length);
    });
  });

  // Deterministic PRNG for reproducible stress testing
  let seed = 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const samples = ['가', '나', '다', '한글', 'A', 'bc', ' ', '\n', '😀', '123'];

  // Simulate 15 rounds where all 4 clients make concurrent edits before syncing
  for (let round = 0; round < 15; round++) {
    for (let i = 0; i < clientCount; i++) {
      const current = mirrors[i];
      const action = nextRand();
      if (action < 0.7 || current.length === 0) {
        // Insert at cursor (or replace current selection)
        const token = samples[Math.floor(nextRand() * samples.length)];
        const { start, end } = cursors[i];
        const nextVal = applyEdit(current, start, end, token);
        const edit = computeMinimalEdit(current, nextVal, start + token.length);
        assert.ok(edit);
        docs[i].update((r) => {
          r.content.edit(edit.from, edit.to, edit.inserted);
        });
        mirrors[i] = docs[i].getRoot().content.toString();
        assert.equal(mirrors[i], nextVal);
        const caret = start + token.length;
        cursors[i] = { start: caret, end: caret, direction: 'none' };
      } else {
        // Delete 1-2 chars (avoid splitting surrogate pair in simulated textarea backspace)
        const pos = cursors[i].start;
        if (pos > 0) {
          let delStart = pos - 1;
          const code = current.charCodeAt(delStart);
          if (code >= 0xdc00 && code <= 0xdfff && delStart > 0) {
            delStart--;
          }
          const nextVal = applyEdit(current, delStart, pos, '');
          const edit = computeMinimalEdit(current, nextVal, delStart);
          assert.ok(edit);
          docs[i].update((r) => {
            r.content.edit(edit.from, edit.to, edit.inserted);
          });
          mirrors[i] = docs[i].getRoot().content.toString();
          assert.equal(mirrors[i], nextVal);
          cursors[i] = { start: delStart, end: delStart, direction: 'none' };
        }
      }
    }

    // Exchange all change packs across all 4 replicas in shuffled order
    const packs = docs.map((d) => d.createChangePack());
    for (let i = 0; i < clientCount; i++) {
      // Ack own pack
      const ack = Object.assign(Object.create(Object.getPrototypeOf(packs[i])), packs[i], {
        changes: [],
      });
      docs[i].applyChangePack(ack);
    }
    for (let target = 0; target < clientCount; target++) {
      for (let offset = 1; offset < clientCount; offset++) {
        const src = (target + offset) % clientCount;
        docs[target].applyChangePack(packs[src]);
      }
    }

    // Verify full CRDT convergence and valid cursor bounds on every round
    const canonical = docs[0].getRoot().content.toString();
    for (let i = 0; i < clientCount; i++) {
      assert.equal(docs[i].getRoot().content.toString(), canonical);
      assert.equal(mirrors[i], canonical);
      assert.ok(cursors[i].start >= 0 && cursors[i].start <= canonical.length);
      assert.ok(cursors[i].end >= cursors[i].start && cursors[i].end <= canonical.length);
    }
  }
});
