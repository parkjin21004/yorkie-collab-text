export const DEFAULT_MAX_DOC_COUNT = 50;
export const DEFAULT_MAX_DOC_LENGTH = 50_000;

/**
 * Reserved Yorkie document key used as a lightweight real-time lobby & room registry.
 * User-created rooms cannot use this exact key.
 */
export const LOBBY_DOC_KEY = '--collab-lobby-v1--';

export interface AppLimits {
  maxDocCount: number;
  maxDocLength: number;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

/**
 * Resolves server/client document limits from environment variables with safe defaults:
 * - `MAX_DOC_COUNT` / `NEXT_PUBLIC_MAX_DOC_COUNT`: default 50 rooms (range 1..500)
 * - `MAX_DOC_LENGTH` / `NEXT_PUBLIC_MAX_DOC_LENGTH`: default 50,000 chars (range 500..500,000)
 */
export function resolveAppLimits(): AppLimits {
  const rawCount = process.env.MAX_DOC_COUNT || process.env.NEXT_PUBLIC_MAX_DOC_COUNT;
  const rawLength = process.env.MAX_DOC_LENGTH || process.env.NEXT_PUBLIC_MAX_DOC_LENGTH;

  return {
    maxDocCount: parsePositiveInt(rawCount, DEFAULT_MAX_DOC_COUNT, 1, 500),
    maxDocLength: parsePositiveInt(rawLength, DEFAULT_MAX_DOC_LENGTH, 500, 500_000),
  };
}

export interface LobbyRoomRecord {
  key: string;
  createdAt: number;
  updatedAt: number;
  charCount: number;
}

export type LobbyDocRoot = {
  rooms: Record<string, LobbyRoomRecord>;
};

export type LobbyPresence = {
  roomKey: string | null;
  name: string;
  color: string;
  joinedAt: number;
};

export interface LobbyParticipant {
  clientID: string;
  name: string;
  color: string;
  joinedAt: number;
}

export interface RoomSummary {
  key: string;
  activeCount: number;
  participants: LobbyParticipant[];
  charCount: number;
  updatedAt: number;
  createdAt: number;
  isLive: boolean;
}

/** Empty (0-char) rooms without any active participants expire after this grace window. */
export const EMPTY_ROOM_GRACE_MS = 30_000;

/**
 * Combines live Yorkie lobby presences with stored room metadata into sorted lists of:
 * - `openRooms`: rooms with at least 1 active connected participant right now ("지금 열려있는 방")
 * - `savedRooms`: persisted non-empty rooms that currently have 0 connected participants
 * - `trackedKeys`: set of all active or non-empty room keys counted toward `maxDocCount`
 * - `staleEmptyKeys`: abandoned 0-char room keys safe to prune from `lobbyDoc.rooms`
 */
export function aggregateLobbyRooms(
  roomsMap: Record<string, LobbyRoomRecord> | undefined | null,
  presences: ReadonlyArray<{ clientID: string; presence: Partial<LobbyPresence> | undefined }>,
  now = Date.now(),
  excludeClientID?: string | null,
): {
  openRooms: RoomSummary[];
  savedRooms: RoomSummary[];
  trackedKeys: Set<string>;
  staleEmptyKeys: string[];
} {
  const liveByRoom = new Map<string, LobbyParticipant[]>();

  for (const entry of presences) {
    if (excludeClientID && entry.clientID === excludeClientID) continue;
    const p = entry.presence;
    const roomKey = typeof p?.roomKey === 'string' ? p.roomKey.trim() : '';
    if (!roomKey || roomKey === LOBBY_DOC_KEY) continue;

    let list = liveByRoom.get(roomKey);
    if (!list) {
      list = [];
      liveByRoom.set(roomKey, list);
    }
    list.push({
      clientID: entry.clientID,
      name: typeof p?.name === 'string' && p.name.trim() ? p.name.trim() : '참여자',
      color: typeof p?.color === 'string' && p.color.trim() ? p.color.trim() : '#4f46e5',
      joinedAt: typeof p?.joinedAt === 'number' ? p.joinedAt : now,
    });
  }

  const safeRooms = roomsMap && typeof roomsMap === 'object' ? roomsMap : {};
  const allKeys = new Set<string>([...Object.keys(safeRooms), ...liveByRoom.keys()]);

  const openRooms: RoomSummary[] = [];
  const savedRooms: RoomSummary[] = [];
  const trackedKeys = new Set<string>();
  const staleEmptyKeys: string[] = [];

  for (const key of allKeys) {
    if (!key || key === LOBBY_DOC_KEY) continue;
    const record = safeRooms[key];
    const participants = liveByRoom.get(key) ?? [];
    participants.sort((a, b) => a.joinedAt - b.joinedAt);

    const activeCount = participants.length;
    const charCount =
      record && typeof record.charCount === 'number' && Number.isFinite(record.charCount)
        ? Math.max(0, record.charCount)
        : 0;
    const createdAt =
      record && typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
        ? record.createdAt
        : (participants[0]?.joinedAt ?? now);
    const updatedAt =
      record && typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : (participants[participants.length - 1]?.joinedAt ?? now);

    if (activeCount > 0) {
      trackedKeys.add(key);
      openRooms.push({
        key,
        activeCount,
        participants,
        charCount,
        updatedAt,
        createdAt,
        isLive: true,
      });
    } else if (charCount > 0) {
      trackedKeys.add(key);
      savedRooms.push({
        key,
        activeCount: 0,
        participants: [],
        charCount,
        updatedAt,
        createdAt,
        isLive: false,
      });
    } else if (record) {
      if (now - updatedAt >= EMPTY_ROOM_GRACE_MS) {
        staleEmptyKeys.push(key);
      }
    }
  }

  openRooms.sort((a, b) => {
    if (b.activeCount !== a.activeCount) return b.activeCount - a.activeCount;
    return b.updatedAt - a.updatedAt;
  });

  savedRooms.sort((a, b) => b.updatedAt - a.updatedAt);

  return { openRooms, savedRooms, trackedKeys, staleEmptyKeys };
}
