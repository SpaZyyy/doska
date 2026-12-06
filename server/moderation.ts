import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  DEFAULT_ROOM_PERMISSIONS,
  isValidRoomId,
  type AdminBan,
  type RoomPermission,
  type RoomPermissions,
} from '../shared/protocol.ts';

const COOKIE_NAME = 'doska_participant';
export const PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

interface Restriction {
  roomId: string;
  userId: string;
  name: string;
  permissions: RoomPermissions;
  updatedAt: number;
}

interface ModerationData {
  version: 1;
  signingKey: string;
  bans: AdminBan[];
  restrictions: Restriction[];
  premiumRooms?: string[];
}

function restrictionKey(roomId: string, userId: string): string {
  return `${roomId}:${userId}`;
}

export class ModerationStore {
  private readonly filename = process.env.MODERATION_STATE_FILE?.trim();
  private readonly signingKey: Buffer;
  private bans: Map<string, AdminBan>;
  private restrictions: Map<string, Restriction>;
  private premiumRooms: Set<string>;

  constructor() {
    const state = this.load();
    this.signingKey = Buffer.from(state.signingKey, 'hex');
    this.bans = new Map(state.bans.map((ban) => [ban.userId, ban]));
    this.restrictions = new Map(state.restrictions.map((rule) => [restrictionKey(rule.roomId, rule.userId), rule]));
    this.premiumRooms = new Set(state.premiumRooms ?? []);
  }

  private load(): ModerationData {
    const fresh: ModerationData = { version: 1, signingKey: randomBytes(32).toString('hex'), bans: [], restrictions: [] };
    if (!this.filename) return fresh;
    try {
      const saved = JSON.parse(readFileSync(this.filename, 'utf8')) as Partial<ModerationData>;
      if (saved.version !== 1 || typeof saved.signingKey !== 'string' ||
          !/^[a-f0-9]{64}$/i.test(saved.signingKey) || !Array.isArray(saved.bans) || !Array.isArray(saved.restrictions) ||
          (saved.premiumRooms !== undefined && (!Array.isArray(saved.premiumRooms) || !saved.premiumRooms.every(isValidRoomId)))) {
        throw new Error('Invalid saved moderation state.');
      }
      return saved as ModerationData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      writeFileSync(this.filename, JSON.stringify(fresh), { mode: 0o600, flag: 'wx' });
      return fresh;
    }
  }

  private save(
    bans: Map<string, AdminBan>,
    restrictions: Map<string, Restriction>,
    premiumRooms = this.premiumRooms,
  ): void {
    if (this.filename) {
      const temporary = `${this.filename}.${randomBytes(8).toString('hex')}.tmp`;
      const data: ModerationData = {
        version: 1,
        signingKey: this.signingKey.toString('hex'),
        bans: Array.from(bans.values()),
        restrictions: Array.from(restrictions.values()),
        premiumRooms: Array.from(premiumRooms),
      };
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(data));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(temporary, this.filename);
      } catch (error) {
        unlinkSync(temporary);
        throw error;
      }
    }
    this.bans = bans;
    this.restrictions = restrictions;
    this.premiumRooms = premiumRooms;
  }

  isPremiumRoom(roomId: string): boolean {
    return this.premiumRooms.has(roomId);
  }

  listPremiumRooms(): string[] {
    return Array.from(this.premiumRooms);
  }

  setPremiumRoom(roomId: string, premium: boolean): void {
    if (this.isPremiumRoom(roomId) === premium) return;
    const updated = new Set(this.premiumRooms);
    if (premium) updated.add(roomId);
    else updated.delete(roomId);
    this.save(this.bans, this.restrictions, updated);
  }

  createParticipantId(): string {
    return randomBytes(16).toString('base64url');
  }

  private sign(id: string): string {
    return createHmac('sha256', this.signingKey).update(id).digest('base64url');
  }

  readIdentity(cookieHeader?: string): string | null {
    const prefix = COOKIE_NAME + '=';
    const value = cookieHeader?.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix));
    const parts = /^([\w-]{22})\.([\w-]{43})$/.exec(value?.slice(prefix.length) ?? '');
    if (!parts) return null;
    const [, id, signature] = parts;
    return timingSafeEqual(Buffer.from(this.sign(id)), Buffer.from(signature)) ? id : null;
  }

  identityCookie(id: string): string {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return `${COOKIE_NAME}=${id}.${this.sign(id)}; Path=/socket.io; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`;
  }

  isBanned(userId: string): boolean {
    return this.bans.has(userId);
  }

  listBans(): AdminBan[] {
    return Array.from(this.bans.values()).sort((a, b) => b.bannedAt - a.bannedAt);
  }

  listRestrictions(): Restriction[] {
    return Array.from(this.restrictions.values());
  }

  ban(userId: string, name: string): void {
    if (this.bans.has(userId)) return;
    const bans = new Map(this.bans);
    bans.set(userId, { userId, name, bannedAt: Date.now() });
    this.save(bans, this.restrictions);
  }

  unban(userId: string): boolean {
    const bans = new Map(this.bans);
    if (!bans.delete(userId)) return false;
    this.save(bans, this.restrictions);
    return true;
  }

  permissionsFor(roomId: string, userId: string): RoomPermissions {
    return this.restrictions.get(restrictionKey(roomId, userId))?.permissions ?? DEFAULT_ROOM_PERMISSIONS;
  }

  changePermission(roomId: string, userId: string, name: string, permission: RoomPermission, allowed: boolean): RoomPermissions {
    const key = restrictionKey(roomId, userId);
    const permissions = { ...this.permissionsFor(roomId, userId), [permission]: allowed };
    const restrictions = new Map(this.restrictions);
    if (Object.values(permissions).every(Boolean)) restrictions.delete(key);
    else restrictions.set(key, { roomId, userId, name, permissions, updatedAt: Date.now() });
    this.save(this.bans, restrictions);
    return permissions;
  }
}
