export interface UserIdentity {
  name: string;
  color: string;
}

const PALETTE = [
  '#4f46e5', // indigo
  '#0891b2', // cyan
  '#059669', // emerald
  '#d97706', // amber
  '#e11d48', // rose
  '#7c3aed', // violet
  '#2563eb', // blue
  '#ea580c', // orange
  '#0d9488', // teal
  '#c026d3', // fuchsia
] as const;

const ADJECTIVES = [
  '빠른',
  '차분한',
  '명랑한',
  '반짝이는',
  '부지런한',
  '꼼꼼한',
  '따뜻한',
  '씩씩한',
  '영리한',
  '유쾌한',
] as const;

const ANIMALS = [
  '여우',
  '수달',
  '고양이',
  '다람쥐',
  '부엉이',
  '펭귄',
  '돌고래',
  '판다',
  '토끼',
  '코알라',
] as const;

const SESSION_KEY = 'yorkie-collab-user-identity-v1';
const RECENT_DOCS_KEY = 'yorkie-collab-recent-docs-v1';
const MAX_RECENT_DOCS = 8;

function randomInt(max: number): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] % max;
  }
  return Math.floor(Math.random() * max);
}

export function createRandomIdentity(): UserIdentity {
  const adj = ADJECTIVES[randomInt(ADJECTIVES.length)];
  const animal = ANIMALS[randomInt(ANIMALS.length)];
  const color = PALETTE[randomInt(PALETTE.length)];
  return {
    name: `${adj} ${animal}`,
    color,
  };
}

/**
 * Loads or generates a per-tab identity using `sessionStorage`, so opening multiple tabs
 * in the same browser automatically gives distinct identities and cursor colors.
 */
export function getOrCreateSessionIdentity(): UserIdentity {
  if (typeof window === 'undefined') {
    return { name: '편집자', color: PALETTE[0] };
  }
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UserIdentity>;
      if (
        typeof parsed.name === 'string' &&
        parsed.name.trim() &&
        typeof parsed.color === 'string'
      ) {
        return { name: parsed.name.trim().slice(0, 24), color: parsed.color };
      }
    }
  } catch {
    // Ignore storage access errors (private mode, etc.)
  }
  const identity = createRandomIdentity();
  saveSessionIdentity(identity);
  return identity;
}

export function saveSessionIdentity(identity: UserIdentity): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(identity));
  } catch {
    // Ignore storage quota/access errors
  }
}

export interface RecentDocEntry {
  key: string;
  visitedAt: number;
}

export function getRecentDocs(): RecentDocEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_DOCS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RecentDocEntry =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.key === 'string' &&
        typeof item.visitedAt === 'number',
    );
  } catch {
    return [];
  }
}

export function recordRecentDoc(key: string): void {
  if (typeof window === 'undefined' || !key) return;
  try {
    const prev = getRecentDocs().filter((item) => item.key !== key);
    const next: RecentDocEntry[] = [{ key, visitedAt: Date.now() }, ...prev].slice(
      0,
      MAX_RECENT_DOCS,
    );
    window.localStorage.setItem(RECENT_DOCS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
}

export function removeRecentDoc(key: string): RecentDocEntry[] {
  if (typeof window === 'undefined') return [];
  const next = getRecentDocs().filter((item) => item.key !== key);
  try {
    window.localStorage.setItem(RECENT_DOCS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function generateRandomDocKey(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars[randomInt(chars.length)];
  }
  return `doc-${suffix}`;
}
