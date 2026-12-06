import { io, type Socket } from 'socket.io-client';

export function getBoardServerUrl(): string {
  return import.meta.env.VITE_SOCKET_URL?.trim() || window.location.origin;
}

export function createRoomSocket(getRoom: () => { roomId: string; name: string | null; bootstrapRevision?: string }): Socket {
  return io(getBoardServerUrl(), {
    autoConnect: false,
    auth: (send) => send(getRoom()),
    transports: ['websocket', 'polling'],
    withCredentials: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 4000,
  });
}
