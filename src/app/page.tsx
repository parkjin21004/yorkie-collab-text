'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { isValidDocKey, sanitizeDocKey } from '@/lib/text-sync';
import {
  generateRandomDocKey,
  getRecentDocs,
  removeRecentDoc,
  type RecentDocEntry,
} from '@/lib/user-identity';

export default function Home() {
  const router = useRouter();
  const [name, setName] = useState('');
  const [recentDocs, setRecentDocs] = useState<RecentDocEntry[]>([]);

  useEffect(() => {
    setRecentDocs(getRecentDocs());
  }, []);

  const trimmed = name.trim();
  const sanitized = useMemo(() => sanitizeDocKey(name), [name]);
  const isInvalidInput = trimmed.length > 0 && !isValidDocKey(trimmed);

  const openDoc = (key: string) => {
    const clean = key.trim();
    if (!clean || !isValidDocKey(clean)) return;
    router.push(`/doc/${encodeURIComponent(clean)}`);
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmed) return;
    if (isValidDocKey(trimmed)) {
      openDoc(trimmed);
      return;
    }
    if (sanitized) {
      openDoc(sanitized);
    }
  };

  const handleRandomDoc = () => {
    openDoc(generateRandomDocKey());
  };

  const handleRemoveRecent = (key: string) => {
    setRecentDocs(removeRecentDoc(key));
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-gray-50 p-6 dark:bg-zinc-950">
      <div className="w-full max-w-xl rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:p-8 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-[-0.01em] sm:text-3xl">
              Yorkie Collab Text
            </h1>
            <p className="mt-2 text-sm text-gray-600 sm:text-base dark:text-zinc-300">
              문서 이름을 입력해 새 문서를 만들거나 기존 문서를 열어 함께 편집해 보세요.
            </p>
          </div>
        </div>

        <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-2 sm:flex-row">
          <input
            className="flex-1 rounded-xl border border-gray-300 bg-white px-4 py-3 text-base text-gray-900 placeholder-gray-400 caret-indigo-600 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/50 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:placeholder-zinc-500 dark:caret-indigo-400"
            placeholder="예: team-notes, sprint-2026, my-doc"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            aria-label="문서 이름"
            autoComplete="off"
          />
          <button
            type="submit"
            disabled={!trimmed || (!isValidDocKey(trimmed) && !sanitized)}
            className="rounded-xl bg-indigo-600 px-5 py-3 font-medium text-white transition hover:bg-indigo-700 focus:ring-2 focus:ring-indigo-500/50 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-indigo-500/90"
            aria-label="문서 열기"
          >
            열기
          </button>
        </form>

        {isInvalidInput && (
          <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
            문서 키에는 영문, 숫자, <code>-</code>, <code>_</code>, <code>.</code>, <code>~</code>만
            사용할 수 있어요.
            {sanitized ? (
              <>
                {' '}
                열기를 누르면{' '}
                <button
                  type="button"
                  onClick={() => openDoc(sanitized)}
                  className="font-semibold underline underline-offset-2"
                >
                  {sanitized}
                </button>
                (으)로 이동합니다.
              </>
            ) : null}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-zinc-400">
          <span>생성된 URL을 공유하면 여러 세션에서 동시에 편집할 수 있어요.</span>
          <button
            type="button"
            onClick={handleRandomDoc}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1.5 font-medium text-gray-700 transition hover:bg-gray-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <span>+ 새 랜덤 문서</span>
          </button>
        </div>

        {recentDocs.length > 0 && (
          <section className="mt-6 border-t border-gray-100 pt-5 dark:border-zinc-800">
            <h2 className="text-xs font-semibold tracking-wide text-gray-500 uppercase dark:text-zinc-400">
              최근 연 문서
            </h2>
            <ul className="mt-2.5 flex flex-wrap gap-2">
              {recentDocs.map((entry) => (
                <li
                  key={entry.key}
                  className="inline-flex items-center rounded-lg border border-gray-200 bg-gray-50 text-xs text-gray-700 dark:border-zinc-700/80 dark:bg-zinc-800/60 dark:text-zinc-200"
                >
                  <Link
                    href={`/doc/${encodeURIComponent(entry.key)}`}
                    className="px-2.5 py-1.5 font-medium hover:text-indigo-600 dark:hover:text-indigo-400"
                  >
                    /doc/{entry.key}
                  </Link>
                  <button
                    type="button"
                    onClick={() => handleRemoveRecent(entry.key)}
                    aria-label={`${entry.key} 최근 목록에서 제거`}
                    className="border-l border-gray-200 px-1.5 py-1.5 text-gray-400 hover:text-gray-700 dark:border-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
