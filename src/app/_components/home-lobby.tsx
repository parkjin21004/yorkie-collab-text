'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useYorkieLobby } from '@/hooks/use-yorkie-lobby';
import { isValidDocKey, sanitizeDocKey } from '@/lib/text-sync';
import {
  generateRandomDocKey,
  getRecentDocs,
  removeRecentDoc,
  type RecentDocEntry,
} from '@/lib/user-identity';

interface HomeLobbyProps {
  apiKey: string;
  rpcAddr: string;
  maxDocCount: number;
  maxDocLength: number;
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 45) return '방금 전';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}시간 전`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}일 전`;
  return new Date(timestamp).toLocaleDateString('ko-KR');
}

export default function HomeLobby({ apiKey, rpcAddr, maxDocCount, maxDocLength }: HomeLobbyProps) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [recentDocs, setRecentDocs] = useState<RecentDocEntry[]>([]);

  const {
    openRooms,
    savedRooms,
    trackedDocCount,
    connected,
    loading,
    missingApiKey,
    error,
    retry,
  } = useYorkieLobby({ apiKey, rpcAddr });

  useEffect(() => {
    setRecentDocs(getRecentDocs());
  }, []);

  const trimmed = name.trim();
  const sanitized = useMemo(() => sanitizeDocKey(name), [name]);
  const targetKey = isValidDocKey(trimmed) ? trimmed : sanitized;
  const isInvalidInput = trimmed.length > 0 && !isValidDocKey(trimmed);

  const knownExistingKeys = useMemo(() => {
    const set = new Set<string>();
    for (const r of openRooms) set.add(r.key);
    for (const r of savedRooms) set.add(r.key);
    return set;
  }, [openRooms, savedRooms]);

  const isAtDocCap = !loading && connected && trackedDocCount >= maxDocCount;
  const isTargetBlockedByCap = Boolean(
    isAtDocCap && targetKey && !knownExistingKeys.has(targetKey),
  );

  const openDoc = (key: string) => {
    const clean = key.trim();
    if (!clean || !isValidDocKey(clean)) return;
    if (isAtDocCap && !knownExistingKeys.has(clean)) return;
    router.push(`/doc/${encodeURIComponent(clean)}`);
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetKey || isTargetBlockedByCap) return;
    openDoc(targetKey);
  };

  const handleRandomDoc = () => {
    if (isAtDocCap) return;
    let candidate = generateRandomDocKey();
    let guard = 0;
    while (knownExistingKeys.has(candidate) && guard < 10) {
      candidate = generateRandomDocKey();
      guard++;
    }
    openDoc(candidate);
  };

  const handleRemoveRecent = (key: string) => {
    setRecentDocs(removeRecentDoc(key));
  };

  const totalLiveParticipants = useMemo(
    () => openRooms.reduce((sum, room) => sum + room.activeCount, 0),
    [openRooms],
  );

  return (
    <main className="min-h-dvh bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-100">
      {/* Subtle top ambient gradient */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 h-64 bg-gradient-to-b from-indigo-500/[0.06] via-indigo-500/[0.02] to-transparent dark:from-indigo-500/[0.09]"
      />

      <div className="relative mx-auto max-w-2xl px-4 py-6 sm:px-6 sm:py-12">
        {/* Header */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="inline-flex items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-xs">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  className="size-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                >
                  <path d="M4.5 5.5h11M4.5 10h7.5M4.5 14.5h9" strokeLinecap="round" />
                </svg>
              </span>
              <h1 className="text-xl font-bold tracking-tight sm:text-2xl">Yorkie Collab Text</h1>
            </div>
            <p className="mt-1.5 text-sm text-slate-600 dark:text-zinc-400">
              방 이름을 입력해 바로 열거나, 지금 열려있는 방에 참여해 실시간으로 함께 편집하세요.
            </p>
          </div>

          {/* Capacity & limit summary pill */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium ${
                isAtDocCap
                  ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300'
                  : 'border-slate-200/80 bg-white/80 text-slate-600 dark:border-zinc-800 dark:bg-zinc-900/80 dark:text-zinc-300'
              }`}
              title="생성 가능한 최대 문서(방) 개수"
            >
              <span>문서</span>
              <span className="font-semibold tabular-nums">
                {connected ? trackedDocCount : '–'}/{maxDocCount}
              </span>
            </span>
            <span
              className="inline-flex items-center rounded-full border border-slate-200/80 bg-white/80 px-2.5 py-1 text-slate-500 dark:border-zinc-800 dark:bg-zinc-900/80 dark:text-zinc-400"
              title="문서당 최대 글자 수"
            >
              최대 {maxDocLength.toLocaleString()}자
            </span>
          </div>
        </header>

        {/* Quick Open / Create Card */}
        <section className="mt-5 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <form onSubmit={onSubmit} className="flex flex-col gap-2.5 sm:flex-row">
            <div className="relative flex flex-1 items-center">
              <span className="pointer-events-none absolute left-3.5 text-sm font-medium text-slate-400 select-none dark:text-zinc-500">
                /doc/
              </span>
              <input
                className="w-full rounded-xl border border-slate-200 bg-slate-50/60 py-2.5 pr-3.5 pl-13 text-base text-slate-900 placeholder-slate-400 caret-indigo-600 transition focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 focus:outline-none dark:border-zinc-700/80 dark:bg-zinc-950/60 dark:text-zinc-100 dark:placeholder-zinc-500 dark:caret-indigo-400 dark:focus:border-indigo-400 dark:focus:bg-zinc-950"
                placeholder="team-notes, sprint-2026"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={120}
                aria-label="문서 방 이름"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </div>

            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={!targetKey || isTargetBlockedByCap}
                className="flex-1 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 focus:ring-2 focus:ring-indigo-500/40 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 sm:flex-none sm:px-5 dark:hover:bg-indigo-500"
              >
                {targetKey && knownExistingKeys.has(targetKey) ? '참여하기' : '방 열기'}
              </button>
              <button
                type="button"
                onClick={handleRandomDoc}
                disabled={isAtDocCap}
                title={
                  isAtDocCap
                    ? `최대 문서 개수(${maxDocCount}개)에 도달했습니다`
                    : '랜덤 이름으로 새 방 만들기'
                }
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 focus:ring-2 focus:ring-indigo-500/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  className="size-4 text-indigo-600 dark:text-indigo-400"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                >
                  <path d="M10 4.25v11.5M4.25 10h11.5" strokeLinecap="round" />
                </svg>
                <span>랜덤 방</span>
              </button>
            </div>
          </form>

          {isInvalidInput && (
            <div className="mt-2.5 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
              방 이름에는 영문, 숫자, <code>-</code>, <code>_</code>, <code>.</code>, <code>~</code>
              만 사용할 수 있어요.
              {sanitized ? (
                <>
                  {' '}
                  계속 진행하면{' '}
                  <button
                    type="button"
                    onClick={() => openDoc(sanitized)}
                    disabled={isAtDocCap && !knownExistingKeys.has(sanitized)}
                    className="font-semibold underline underline-offset-2 disabled:no-underline disabled:opacity-60"
                  >
                    {sanitized}
                  </button>
                  (으)로 열립니다.
                </>
              ) : null}
            </div>
          )}

          {isAtDocCap && (
            <div className="mt-2.5 rounded-xl border border-amber-200/80 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
              최대 문서 개수(<strong>{maxDocCount}개</strong>)에 도달해 새 방을 추가로 만들 수
              없어요. 아래에 열려있는 방이나 기존 문서에 입장하거나, 사용하지 않는 문서를 방
              메뉴에서 삭제해 주세요.
            </div>
          )}
        </section>

        {/* Live Open Rooms ("지금 열려있는 방") */}
        <section className="mt-5 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="relative flex size-2.5">
                {connected && openRooms.length > 0 && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                )}
                <span
                  className={`relative inline-flex size-2.5 rounded-full ${
                    connected
                      ? openRooms.length > 0
                        ? 'bg-emerald-500'
                        : 'bg-slate-300 dark:bg-zinc-600'
                      : 'bg-amber-400'
                  }`}
                />
              </span>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                지금 열려있는 방
              </h2>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                {openRooms.length}
              </span>
            </div>

            {connected && totalLiveParticipants > 0 && (
              <span className="text-xs text-emerald-700 dark:text-emerald-400">
                총 {totalLiveParticipants}명 접속 중
              </span>
            )}
          </div>

          {missingApiKey ? (
            <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-3.5 py-4 text-xs text-slate-500 dark:border-zinc-800 dark:bg-zinc-950/40 dark:text-zinc-400">
              <code>YORKIE_API_KEY</code> 환경 변수가 설정되면 현재 실시간으로 열려있는 방 목록이
              이곳에 표시됩니다.
            </div>
          ) : error ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-red-200/80 bg-red-50/70 px-3.5 py-3 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300">
              <span>실시간 방 목록을 불러오지 못했어요.</span>
              <button
                type="button"
                onClick={retry}
                className="shrink-0 rounded-lg bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700"
              >
                재시도
              </button>
            </div>
          ) : loading ? (
            <div className="mt-3 space-y-2">
              <div className="h-14 animate-pulse rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
              <div className="h-14 animate-pulse rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
            </div>
          ) : openRooms.length === 0 ? (
            <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-4 py-6 text-center dark:border-zinc-800 dark:bg-zinc-950/40">
              <p className="text-sm font-medium text-slate-700 dark:text-zinc-300">
                현재 열려있는 방이 없어요
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
                누군가 문서에 들어가면 참여 중인 방이 이곳에 실시간으로 나타납니다.
              </p>
            </div>
          ) : (
            <ul className="mt-3 divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200/80 dark:divide-zinc-800/80 dark:border-zinc-800">
              {openRooms.map((room) => {
                const previewNames = room.participants
                  .slice(0, 3)
                  .map((p) => p.name)
                  .join(', ');
                const extraNames =
                  room.participants.length > 3 ? ` 외 ${room.participants.length - 3}명` : '';

                return (
                  <li key={room.key}>
                    <Link
                      href={`/doc/${encodeURIComponent(room.key)}`}
                      className="group flex items-center justify-between gap-3 bg-white px-3.5 py-3 transition hover:bg-indigo-50/40 dark:bg-zinc-900 dark:hover:bg-zinc-800/60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold text-slate-900 group-hover:text-indigo-600 dark:text-zinc-100 dark:group-hover:text-indigo-400">
                            {room.key}
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                            <span className="size-1.5 rounded-full bg-emerald-500" />
                            {room.activeCount}명
                          </span>
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                          {/* Participant color dots */}
                          <div className="flex -space-x-1">
                            {room.participants.slice(0, 4).map((p) => (
                              <span
                                key={p.clientID}
                                className="inline-block size-3 rounded-full ring-2 ring-white dark:ring-zinc-900"
                                style={{ backgroundColor: p.color }}
                                title={p.name}
                              />
                            ))}
                          </div>
                          <span className="truncate">
                            {previewNames}
                            {extraNames}
                          </span>
                          {room.charCount > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="shrink-0 tabular-nums">
                                {room.charCount.toLocaleString()}자
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition group-hover:border-indigo-200 group-hover:bg-indigo-600 group-hover:text-white dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:group-hover:border-indigo-500 dark:group-hover:bg-indigo-500">
                        <span>참여</span>
                        <span aria-hidden="true">→</span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Saved Documents on Server (0 currently active users, non-empty) */}
        {savedRooms.length > 0 && (
          <section className="mt-4 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold tracking-wide text-slate-500 uppercase dark:text-zinc-400">
                저장된 문서 ({savedRooms.length})
              </h2>
              <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                현재 접속자 없음
              </span>
            </div>
            <ul className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {savedRooms.slice(0, 16).map((room) => (
                <li key={room.key}>
                  <Link
                    href={`/doc/${encodeURIComponent(room.key)}`}
                    className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/50 px-3 py-2 text-xs transition hover:border-indigo-300 hover:bg-white dark:border-zinc-800 dark:bg-zinc-950/40 dark:hover:border-indigo-500/50 dark:hover:bg-zinc-800/60"
                  >
                    <span className="truncate font-medium text-slate-800 dark:text-zinc-200">
                      {room.key}
                    </span>
                    <span className="shrink-0 text-[11px] text-slate-400 tabular-nums dark:text-zinc-500">
                      {room.charCount.toLocaleString()}자 · {formatRelativeTime(room.updatedAt)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Recent Visited Docs (Browser localStorage) */}
        {recentDocs.length > 0 && (
          <section className="mt-4 px-1">
            <h2 className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              내가 최근 방문한 방
            </h2>
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {recentDocs.map((entry) => {
                const blocked = isAtDocCap && !knownExistingKeys.has(entry.key);
                return (
                  <li
                    key={entry.key}
                    className="inline-flex max-w-full items-center rounded-lg border border-slate-200 bg-white text-xs text-slate-700 shadow-2xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                  >
                    {blocked ? (
                      <span
                        title="최대 문서 개수 제한으로 새 문서를 열 수 없습니다"
                        className="truncate px-2.5 py-1 text-slate-400 line-through dark:text-zinc-600"
                      >
                        {entry.key}
                      </span>
                    ) : (
                      <Link
                        href={`/doc/${encodeURIComponent(entry.key)}`}
                        className="truncate px-2.5 py-1 font-medium transition hover:text-indigo-600 dark:hover:text-indigo-400"
                      >
                        {entry.key}
                      </Link>
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveRecent(entry.key)}
                      aria-label={`${entry.key} 최근 목록에서 제거`}
                      className="border-l border-slate-200 px-1.5 py-1 text-slate-400 transition hover:text-slate-700 dark:border-zinc-800 dark:text-zinc-500 dark:hover:text-zinc-200"
                    >
                      ×
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
