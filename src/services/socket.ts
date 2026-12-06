import { io, type Socket } from 'socket.io-client';

export function getBoardServerUrl(): string {
  return import.meta.env.VITE_SOCKET_URL?.trim() || window.location.origin;
}

export function createRoomSocket(): Socket {
  return io(getBoardServerUrl(), {
    transports: ['websocket', 'polling'],
    withCredentials: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 4000,
  });
}
