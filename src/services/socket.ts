import { io, type Socket } from 'socket.io-client';

export function createRoomSocket(): Socket {
  const configuredUrl = import.meta.env.VITE_SOCKET_URL?.trim();
  const targetUrl = configuredUrl || window.location.origin;

  return io(targetUrl, {
    transports: ['websocket', 'polling'],
    withCredentials: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 4000,
  });
}
