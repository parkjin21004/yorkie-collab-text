import type { Metadata } from 'next';
import Link from 'next/link';
import TextEditor from '@/app/doc/[key]/_components/text-editor';
import { resolveAppLimits } from '@/lib/limits';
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
    title: docKey ? `${docKey}` : '문서',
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
  const { maxDocCount, maxDocLength } = resolveAppLimits();

  if (!docKey || !isValidDocKey(docKey)) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-slate-50 p-6 dark:bg-zinc-950">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <p className="text-base font-semibold text-slate-900 dark:text-zinc-100">
            {!docKey ? '문서 이름이 비어 있어요' : '유효하지 않은 문서 이름이에요'}
          </p>
          <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-zinc-400">
            문서 이름에는 영문, 숫자, <code>-</code>, <code>_</code>, <code>.</code>, <code>~</code>
            만 사용할 수 있으며 최대 120자까지 가능합니다.
          </p>
          <Link
            href="/"
            className="mt-4 inline-flex items-center rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-700"
          >
            방 목록으로 돌아가기
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-h-dvh flex-col bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-100">
      <TextEditor
        docKey={docKey}
        apiKey={apiKey}
        rpcAddr={rpcAddr}
        maxDocCount={maxDocCount}
        maxDocLength={maxDocLength}
      />
    </main>
  );
}
