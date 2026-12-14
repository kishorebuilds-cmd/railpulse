import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const COOKIE_NAME = 'irctc_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Zero-dependency user store and HMAC-signed cookie session manager.
 */
export class AuthManager {
  constructor(options = {}) {
    const defaultDir =
      process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME
        ? path.join(os.tmpdir(), 'railpulse-data')
        : path.join(process.cwd(), 'data');
    const dataDir = options.dataDir ?? defaultDir;
    this.usersPath = options.usersPath ?? path.join(dataDir, 'users.json');
    this.secretPath = options.secretPath ?? path.join(dataDir, '.session-secret');
    this.secret = options.secret ?? this.#loadOrCreateSecret();
    this.users = this.#loadUsers();
  }

  #loadOrCreateSecret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    try {
      if (fs.existsSync(this.secretPath)) {
        return fs.readFileSync(this.secretPath, 'utf8').trim();
      }
    } catch {
      // fall through and regenerate
    }
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(path.dirname(this.secretPath), { recursive: true });
      fs.writeFileSync(this.secretPath, generated, 'utf8');
    } catch {
      // Read-only serverless filesystem fallback (set SESSION_SECRET env var in production)
    }
    return generated;
  }

  #loadUsers() {
    try {
      if (fs.existsSync(this.usersPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.usersPath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      // start fresh on unreadable file
    }
    return [];
  }

  #saveUsers() {
    try {
      fs.mkdirSync(path.dirname(this.usersPath), { recursive: true });
      fs.writeFileSync(this.usersPath, JSON.stringify(this.users, null, 2), 'utf8');
    } catch {
      // Ephemeral fallback on read-only serverless environments
    }
  }

  #hashPassword(password, salt) {
    return crypto.scryptSync(password, salt, 64).toString('hex');
  }

  #sanitizeUser(user) {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      createdAt: user.createdAt,
    };
  }

  signup({ name = '', email, password }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '');
    const cleanName = String(name || '').trim() || cleanEmail.split('@')[0];

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error('Please enter a valid email address.');
    }
    if (cleanPassword.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }
    if (this.users.some((u) => u.email === cleanEmail)) {
      throw new Error('An account with this email already exists. Please sign in.');
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: crypto.randomUUID(),
      name: cleanName,
      email: cleanEmail,
      salt,
      passwordHash: this.#hashPassword(cleanPassword, salt),
      createdAt: new Date().toISOString(),
    };

    this.users.push(user);
    this.#saveUsers();

    const safeUser = this.#sanitizeUser(user);
    return { user: safeUser, token: this.createToken(safeUser) };
  }

  signin({ email, password }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '');

    const user = this.users.find((u) => u.email === cleanEmail);
    if (!user) {
      throw new Error('Invalid email or password.');
    }

    const candidateHash = Buffer.from(this.#hashPassword(cleanPassword, user.salt), 'hex');
    const storedHash = Buffer.from(user.passwordHash, 'hex');
    if (
      candidateHash.length !== storedHash.length ||
      !crypto.timingSafeEqual(candidateHash, storedHash)
    ) {
      throw new Error('Invalid email or password.');
    }

    const safeUser = this.#sanitizeUser(user);
    return { user: safeUser, token: this.createToken(safeUser) };
  }

  verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;

    const expectedSig = crypto
      .createHmac('sha256', this.secret)
      .update(payload)
      .digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data.sub || !data.exp || Date.now() > data.exp) return null;
      if (data.email && data.provider === 'supabase') {
        return {
          id: data.sub,
          name: data.name || data.email.split('@')[0],
          email: data.email,
          provider: 'supabase',
        };
      }
      const user = this.users.find((u) => u.id === data.sub);
      return user ? this.#sanitizeUser(user) : null;
    } catch {
      return null;
    }
  }

  createToken(user) {
    const payload = Buffer.from(
      JSON.stringify({
        sub: user.id,
        email: user.email,
        name: user.name,
        provider: user.provider || 'local',
        exp: Date.now() + SESSION_TTL_MS,
      })
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.secret)
      .update(payload)
      .digest('base64url');
    return `${payload}.${sig}`;
  }

  /**
   * Verify a Supabase access_token against /auth/v1/user and mint a local HttpOnly session.
   */
  async verifySupabaseAccessToken(accessToken, config, fetchFn = globalThis.fetch) {
    if (!config.supabaseUrl || !config.supabaseAnonKey) {
      throw new Error('Supabase Auth is not configured on this server.');
    }
    if (!accessToken || typeof accessToken !== 'string') {
      throw new Error('Supabase accessToken is required.');
    }

    const res = await fetchFn(`${config.supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!res.ok) {
      throw new Error('Invalid or expired Supabase session token.');
    }

    const sbUser = await res.json();
    const email = String(sbUser?.email || '').trim().toLowerCase();
    if (!email) {
      throw new Error('Supabase account did not return an email address.');
    }

    const name =
      sbUser.user_metadata?.full_name ||
      sbUser.user_metadata?.name ||
      email.split('@')[0];

    const user = {
      id: sbUser.id,
      name,
      email,
      provider: 'supabase',
    };

    return { user, token: this.createToken(user) };
  }

  getUserFromRequest(req) {
    const cookieHeader = req.headers?.cookie || '';
    for (const part of cookieHeader.split(';')) {
      const [rawKey, ...rest] = part.trim().split('=');
      if (rawKey === COOKIE_NAME) {
        return this.verifyToken(decodeURIComponent(rest.join('=')));
      }
    }
    return null;
  }

  buildSessionCookieHeader(token) {
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
  }

  buildClearCookieHeader() {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }
}
