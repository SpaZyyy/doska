import type { BoardImagePreview, BoardRecordsDiff, RoomBootstrap } from '../../shared/protocol';

interface BoardSnapshot {
  records: Record<string, unknown>;
  previews: readonly BoardImagePreview[];
  readOnly: boolean;
}

interface BoardChange {
  changes: BoardRecordsDiff;
  imagePreviews?: BoardImagePreview[];
}

interface BoardListener {
  replace: (snapshot: BoardSnapshot) => void;
  apply: (update: BoardChange) => void;
}

export function createRoomBoard() {
  let snapshot: BoardSnapshot | undefined;
  let listener: BoardListener | undefined;

  return {
    replace(next: BoardSnapshot) {
      snapshot = { ...next, records: { ...next.records } };
      listener?.replace(snapshot);
    },

    apply(update: BoardChange) {
      if (!snapshot) return;
      const { added, updated, removed } = update.changes;
      Object.assign(snapshot.records, added);
      for (const [id, pair] of Object.entries(updated)) snapshot.records[id] = pair[1];
      for (const id of Object.keys(removed)) delete snapshot.records[id];
      if (update.imagePreviews?.length) {
        snapshot.previews = [...update.imagePreviews, ...snapshot.previews].slice(0, 8);
      }
      listener?.apply(update);
    },

    subscribe(next: BoardListener) {
      listener = next;
      if (snapshot) listener.replace(snapshot);
      return () => { if (listener === next) listener = undefined; };
    },
  };
}

export type RoomBoard = ReturnType<typeof createRoomBoard>;

export function readRoomBootstrap(roomId: string): RoomBootstrap | null {
  const element = document.getElementById('room-bootstrap');
  if (!element?.textContent) return null;
  try {
    const room = JSON.parse(element.textContent) as RoomBootstrap;
    return room.roomId === roomId ? room : null;
  } catch {
    return null;
  } finally {
    element.remove();
  }
}
