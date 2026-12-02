import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, LockKeyhole, LogOut, RefreshCw, Square } from 'lucide-react';
import type { AdminBan, AdminRoomSummary, RoomPermission } from '../../shared/protocol';

type View = 'loading' | 'login' | 'dashboard' | 'unavailable';

const actionClass =
  'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 hover:border-slate-500 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-45';

const permissionLabels: ReadonlyArray<[RoomPermission, string]> = [
  ['draw', 'Рисовать'],
  ['editCode', 'Редактировать код'],
  ['runCode', 'Запускать Python'],
];

const activityDate = new Intl.DateTimeFormat('ru', {
  dateStyle: 'short',
  timeStyle: 'short',
});

function adminRequest(path: string, options: RequestInit = {}) {
  return fetch(`/api/admin${path}`, {
    cache: 'no-store',
    ...options,
    headers: { 'X-Doska-Admin': '1', 'Content-Type': 'application/json' },
  });
}

async function responseError(response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => null) as { message?: string } | null;
  return body?.message ?? fallback;
}

export default function AdminPanel() {
  const [view, setView] = useState<View>('loading');
  const [rooms, setRooms] = useState<AdminRoomSummary[]>([]);
  const [bans, setBans] = useState<AdminBan[]>([]);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [pendingPermission, setPendingPermission] = useState<{ field: string; allowed: boolean } | null>(null);
  const currentRead = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    currentRead.current?.abort();
    const request = new AbortController();
    currentRead.current = request;

    try {
      const response = await adminRequest('/rooms', { signal: request.signal });
      if (request.signal.aborted) return;
      if (response.status === 401) {
        setRooms([]);
        setBans([]);
        setView('login');
        return;
      }
      if (!response.ok) {
        throw new Error(await responseError(response, 'Не удалось загрузить комнаты.'));
      }
      const data = await response.json() as { rooms: AdminRoomSummary[]; bans: AdminBan[] };
      if (request.signal.aborted) return;
      setRooms(data.rooms);
      setBans(data.bans ?? []);
      setView('dashboard');
      setError('');
    } catch (problem) {
      if (request.signal.aborted) return;
      setView((current) => current === 'dashboard' ? current : 'unavailable');
      setError(problem instanceof TypeError ? 'Нет связи с сервером.' : (problem as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => currentRead.current?.abort();
  }, [refresh]);

  useEffect(() => {
    if (view !== 'dashboard' || pending) return;
    const timer = window.setInterval(() => { void refresh(); }, 5000);
    return () => window.clearInterval(timer);
  }, [pending, refresh, view]);

  const mutate = async (path: string, options: RequestInit, onSuccess: () => void | Promise<void>) => {
    if (pending) return;

    currentRead.current?.abort();
    setPending(true);
    setError('');
    try {
      const response = await adminRequest(path, options);
      if (response.status === 401 && path !== '/login') {
        setView('login');
        setRooms([]);
        setBans([]);
      }
      if (!response.ok) throw new Error(await responseError(response, 'Не удалось выполнить действие.'));
      await onSuccess();
    } catch (problem) {
      setError(problem instanceof TypeError ? 'Нет связи с сервером.' : (problem as Error).message);
    } finally {
      setPending(false);
    }
  };

  const login = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void mutate('/login', { method: 'POST', body: JSON.stringify({ key: key.trim() }) }, async () => {
      setKey('');
      await refresh();
    });
  };

  const logout = () => {
    void mutate('/logout', { method: 'POST' }, () => {
      setRooms([]);
      setBans([]);
      setView('login');
    });
  };

  const participantsCount = new Set(rooms.flatMap((room) =>
    room.participants.filter((participant) => participant.connectionCount > 0).map((participant) => participant.userId),
  )).size;
  const runsCount = rooms.filter((room) => room.isRunning).length;

  return (
    <div className="h-dvh overflow-y-auto bg-[#0e141f] text-slate-100">
      <header className="border-b border-slate-800 bg-[#111a28]">
        <div className="mx-auto flex min-h-16 max-w-6xl items-center justify-between gap-4 px-5 sm:px-8">
          <a href="/" className="flex items-center gap-2 text-sm font-semibold text-slate-300 hover:text-white">
            КодДоска <ArrowUpRight className="size-4" aria-hidden="true" />
          </a>
          {view === 'dashboard' && (
            <button className={actionClass} onClick={logout} disabled={pending} type="button">
              <LogOut className="size-4" aria-hidden="true" /> Выйти
            </button>
          )}
        </div>
      </header>

      {view !== 'dashboard' ? (
        <main className="mx-auto mt-[min(12vh,7rem)] w-full max-w-lg px-5 pb-10">
          <div className="rounded-2xl border border-slate-800 bg-[#151f2e] p-6 shadow-xl shadow-black/20 sm:p-9">
            <LockKeyhole className="mb-5 size-7 text-sky-400" aria-hidden="true" />
            <h1 className="text-2xl font-semibold">Админ-панель</h1>
            {view === 'loading' && <p className="mt-4 text-sm text-slate-300" role="status">Проверяю доступ…</p>}
            {error && <p className="mt-4 text-sm text-rose-300" role="alert">{error}</p>}
            {view === 'login' && (
              <form className="mt-6 space-y-4" onSubmit={login}>
                <label className="block text-sm font-medium">
                  Ключ доступа
                  <input
                    className="mt-2 block min-h-11 w-full rounded-lg border border-slate-600 bg-[#0d1522] px-3 py-2 font-mono text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                    type="password"
                    name="key"
                    autoComplete="current-password"
                    required
                    maxLength={64}
                    value={key}
                    onChange={(event) => setKey(event.target.value)}
                  />
                </label>
                <button
                  className="min-h-11 w-full rounded-lg bg-sky-400 px-4 font-semibold text-slate-950 hover:bg-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-45"
                  type="submit"
                  disabled={pending}
                >
                  Войти
                </button>
              </form>
            )}
            {view === 'unavailable' && (
              <button className={`${actionClass} mt-5`} type="button" onClick={() => { void refresh(); }}>
                Повторить
              </button>
            )}
          </div>
        </main>
      ) : (
        <main className="mx-auto max-w-6xl px-5 py-8 sm:px-8 sm:py-12">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Админ-панель</h1>
            <button className={actionClass} type="button" disabled={pending} onClick={() => { void refresh(); }}>
              <RefreshCw className="size-4" aria-hidden="true" /> Обновить
            </button>
          </div>

          <dl className="mt-7 grid grid-cols-3 divide-x divide-slate-800 rounded-xl border border-slate-800 bg-[#151f2e]">
            {[
              ['Комнаты', rooms.length],
              ['Участники', participantsCount],
              ['Запуски Python', runsCount],
            ].map(([label, count]) => (
              <div key={label} className="flex flex-col-reverse gap-2 p-3.5 sm:p-5">
                <dt className="text-xs font-medium text-slate-300 sm:text-sm">{label}</dt>
                <dd className="text-2xl font-semibold tabular-nums sm:text-3xl">{count}</dd>
              </div>
            ))}
          </dl>

          {error && <p className="mt-5 rounded-lg border border-rose-900 bg-rose-950/40 p-3 text-sm text-rose-200" role="alert">{error}</p>}

          <section aria-labelledby="admin-rooms-title" className="mt-8">
            <h2 id="admin-rooms-title" className="text-xl font-semibold">Комнаты</h2>
            {rooms.length === 0 ? (
              <p className="mt-4 rounded-xl border border-slate-800 bg-[#151f2e] p-6 text-sm text-slate-300">
                Пока нет комнат.
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-slate-800 overflow-hidden rounded-xl border border-slate-800 bg-[#151f2e]">
                {rooms.map((room) => {
                  const path = `/rooms/${encodeURIComponent(room.roomId)}`;
                  return (
                    <li key={room.roomId} className="p-4 sm:p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <a
                            href={`/?room=${encodeURIComponent(room.roomId)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex max-w-full items-center gap-1.5 font-mono text-sm font-semibold text-sky-300 hover:underline"
                          >
                            <span className="break-all">{room.roomId}</span>
                            <ArrowUpRight className="size-4 shrink-0" aria-hidden="true" />
                          </a>
                          <p className="mt-1 text-xs text-slate-400">
                            Активность <time dateTime={new Date(room.lastActivityAt).toISOString()}>
                              {activityDate.format(room.lastActivityAt)}
                            </time>
                          </p>
                        </div>
                        {room.hasRoom && (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={`mr-1 text-xs font-medium ${room.admissionLocked ? 'text-amber-300' : 'text-emerald-300'}`}>
                              {room.admissionLocked ? 'Вход закрыт' : 'Вход открыт'}
                            </span>
                            <button
                              className={actionClass}
                              type="button"
                              disabled={pending}
                              onClick={() => { void mutate(path, {
                                method: 'PATCH',
                                body: JSON.stringify({ admissionLocked: !room.admissionLocked }),
                              }, refresh); }}
                            >
                              {room.admissionLocked ? 'Разрешить вход' : 'Запретить вход'}
                            </button>
                            {room.isRunning && (
                              <button
                                className={actionClass}
                                type="button"
                                disabled={pending}
                                onClick={() => { void mutate(`${path}/stop`, { method: 'POST' }, refresh); }}
                              >
                                <Square className="size-3.5" aria-hidden="true" /> Остановить Python
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      {room.participants.length === 0 ? (
                        <p className="mt-4 text-sm text-slate-400">Нет подключений</p>
                      ) : (
                        <ul className="mt-4 divide-y divide-slate-800 rounded-lg border border-slate-800">
                          {room.participants.map((participant) => {
                            const memberPath = `${path}/participants/${encodeURIComponent(participant.userId)}`;
                            return (
                              <li key={participant.userId} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                <div className="min-w-0">
                                  <p className="break-all text-sm font-semibold">{participant.name}</p>
                                  <p className="mt-0.5 text-xs text-slate-400">
                                    {participant.connectionCount > 0 ? `Подключений: ${participant.connectionCount}` : 'Не в сети'}
                                    {' · '}{participant.userId.slice(0, 8)}
                                  </p>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  {permissionLabels.map(([permission, label]) => {
                                    const field = `${memberPath}:${permission}`;
                                    const allowed = pendingPermission?.field === field
                                      ? pendingPermission.allowed
                                      : participant.permissions[permission];
                                    return (
                                      <label key={permission} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-slate-700 px-3 text-sm">
                                        <input
                                          type="checkbox"
                                          aria-label={`${participant.name}: ${label}`}
                                          className="size-4 accent-sky-400"
                                          checked={allowed}
                                          disabled={pending}
                                          onChange={(event) => {
                                            const allowed = event.target.checked;
                                            setPendingPermission({ field, allowed });
                                            void mutate(memberPath, {
                                              method: 'PATCH',
                                              body: JSON.stringify({ permission, allowed }),
                                            }, refresh).finally(() => setPendingPermission(null));
                                          }}
                                        />
                                        {label}
                                      </label>
                                    );
                                  })}
                                  <button
                                    type="button"
                                    className={`${actionClass} text-rose-300`}
                                    aria-label={`Заблокировать ${participant.name}`}
                                    disabled={pending}
                                    onClick={() => {
                                      if (!window.confirm(`Заблокировать профиль «${participant.name}» во всех комнатах?`)) return;
                                      void mutate('/bans', {
                                        method: 'POST',
                                        body: JSON.stringify({ roomId: room.roomId, userId: participant.userId }),
                                      }, refresh);
                                    }}
                                  >
                                    Заблокировать
                                  </button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section aria-labelledby="admin-bans-title" className="mt-8">
            <h2 id="admin-bans-title" className="text-xl font-semibold">Заблокированные профили</h2>
            {bans.length === 0 ? (
              <p className="mt-3 text-sm text-slate-400">Активных блокировок нет.</p>
            ) : (
              <ul className="mt-4 divide-y divide-slate-800 rounded-xl border border-slate-800 bg-[#151f2e]">
                {bans.map(({ userId, name, bannedAt }) => (
                  <li key={userId} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="min-w-0">
                      <p className="break-all text-sm font-semibold">{name}</p>
                      <p className="mt-0.5 text-xs text-slate-400">{activityDate.format(bannedAt)} · {userId.slice(0, 8)}</p>
                    </div>
                    <button
                      className={actionClass}
                      type="button"
                      aria-label={`Разблокировать ${name}`}
                      disabled={pending}
                      onClick={() => { void mutate(`/bans/${encodeURIComponent(userId)}`, { method: 'DELETE' }, refresh); }}
                    >
                      Разблокировать
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </main>
      )}
    </div>
  );
}
