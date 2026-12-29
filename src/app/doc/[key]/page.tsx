import type { Metadata } from 'next';
import Link from 'next/link';
import CopyUrlButton from '@/app/doc/[key]/_components/copy-url-button';
import TextEditor from '@/app/doc/[key]/_components/text-editor';
import { isValidDocKey } from '@/lib/text-sync';

function decodeDocKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey || '').trim();
  } catch {
    return '';
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ key: string }>;
}): Promise<Metadata> {
  const { key } = await params;
  const docKey = decodeDocKey(key);
  return {
    title: docKey ? `/doc/${docKey}` : '문서',
  };
}

export default async function DocPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const docKey = decodeDocKey(key);
  const apiKey = (
    process.env.YORKIE_API_KEY ||
    process.env.NEXT_PUBLIC_YORKIE_API_KEY ||
    ''
  ).trim();
  const rpcAddr = (
    process.env.YORKIE_RPC_ADDR ||
    process.env.NEXT_PUBLIC_YORKIE_RPC_ADDR ||
    'https://api.yorkie.dev'
  ).trim();

  if (!docKey || !isValidDocKey(docKey)) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-gray-50 p-6 dark:bg-zinc-950">
        <div className="w-full max-w-lg rounded-2xl border border-gray-200 bg-white p-6 text-center shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <p className="text-lg font-semibold text-gray-900 dark:text-zinc-100">
            {!docKey ? '문서 키가 비어 있어요.' : '유효하지 않은 문서 키예요.'}
          </p>
          <p className="mt-2 text-sm text-gray-600 dark:text-zinc-400">
            문서 키에는 영문, 숫자, <code>-</code>, <code>_</code>, <code>.</code>, <code>~</code>만
            사용할 수 있으며 최대 120자까지 가능합니다.
          </p>
          <Link
            href="/"
            className="mt-4 inline-flex items-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
          >
            홈으로 돌아가기
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-dvh bg-gray-50 p-4 sm:p-8 dark:bg-zinc-950">
      <header className="mx-auto mb-5 flex max-w-5xl flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-[-0.01em] break-all sm:text-3xl">
            /doc/{docKey}
          </h1>
          <p className="mt-1 text-sm text-gray-600 dark:text-zinc-300">
            이 URL을 공유하면 여러 세션에서 같은 문서를 동시에 편집할 수 있어요.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <CopyUrlButton />
          <Link
            href="/"
            aria-label="돌아가기"
            className="inline-flex items-center gap-2 rounded-xl border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 shadow-xs transition hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800/80"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              className="size-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="M12.5 4.5L6 10l6.5 5.5M6 10h8" />
            </svg>
            <span>돌아가기</span>
          </Link>
        </div>
      </header>

      <TextEditor docKey={docKey} apiKey={apiKey} rpcAddr={rpcAddr} />
    </main>
  );
}
