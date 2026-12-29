'use client';

import { useState } from 'react';

export default function CopyUrlButton() {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback for non-secure contexts
      const input = document.createElement('input');
      input.value = window.location.href;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1.5 rounded-xl border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 shadow-xs transition hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800/80"
    >
      {copied ? (
        <>
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className="size-4 text-emerald-600 dark:text-emerald-400"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
          >
            <path d="M4.5 10.5l3.5 3.5 7.5-8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="text-emerald-700 dark:text-emerald-300">복사됨</span>
        </>
      ) : (
        <>
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className="size-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <path
              d="M8.5 11.5l3-3m-4.25 4.75l-1.5 1.5a2.5 2.5 0 01-3.54-3.54l1.5-1.5m7.54-1.46l1.5-1.5a2.5 2.5 0 013.54 3.54l-1.5 1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>링크 복사</span>
        </>
      )}
    </button>
  );
}
