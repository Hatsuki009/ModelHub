// modelhub/src/vault.mjs —— 本地密钥保险库：AES-256-GCM 静态加密 + Windows DPAPI 主密钥保护 + 文件权限加固 + scrypt 主密码认证
//
// 设计原则：
//   1. 零第三方依赖，全部使用 Node 内置 node:crypto（AES-256-GCM + scrypt + timingSafeEqual）
//   2. Windows 下自动使用系统原生 DPAPI (CurrentUser) 封存 32 字节主密钥，拷走 data/ 目录也无法在他人账号或机器解密
//   3. POSIX 下强制目录 0700、敏感文件 0600；Windows 下异步收紧 NTFS ACL 为仅当前登录用户可读写
//   4. 100% 向后兼容旧版明文 JSON：读取时自动识别明文与 `enc:v1:...` 密文，写入时全部加密落盘

import { execFile, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

export const ENC_PREFIX = 'enc:v1:';
const SCRYPT_PREFIX = 'scrypt:v1:';

// 按 dataDir 缓存已解封的 32 字节主密钥，避免每次读写重复调用 DPAPI
const masterKeyCache = new Map(); // resolvedDataDir -> { key: Buffer, protection: 'env'|'dpapi'|'file' }
const aclHardenedSet = new Set();

export function isEncryptedValue(val) {
  return typeof val === 'string' && val.startsWith(ENC_PREFIX);
}

/**
 * 收紧敏感文件或目录权限（POSIX 0600/0700，Windows 异步 icacls 仅限当前用户）。
 */
export function hardenPathPermissions(targetPath, { isDir = false } = {}) {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) return;
  if (process.platform !== 'win32') {
    try {
      chmodSync(abs, isDir ? 0o700 : 0o600);
    } catch {
      // 某些虚拟文件系统可能不支持 chmod
    }
    return;
  }
  if (aclHardenedSet.has(abs)) return;
  aclHardenedSet.add(abs);
  const user = process.env.USERNAME;
  if (!user) return;
  const grant = isDir ? `${user}:(OI)(CI)(F)` : `${user}:(F)`;
  try {
    const child = execFile(
      'icacls.exe',
      [abs, '/inheritance:r', '/grant:r', grant],
      { windowsHide: true, timeout: 4000 },
      () => { /* 旁路收紧失败绝不阻断主流程 */ },
    );
    child.unref?.();
  } catch {
    // ignore
  }
}

function atomicWriteSensitive(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  hardenPathPermissions(dir, { isDir: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
  hardenPathPermissions(filePath, { isDir: false });
}

function dpapiProtectWin(plainBuf) {
  const b64 = plainBuf.toString('base64');
  const script = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${b64}'); $e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write([Convert]::ToBase64String($e))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 6000,
  });
  if (r.status !== 0 || !r.stdout?.trim()) {
    throw new Error(r.stderr?.trim() || 'DPAPI Protect 失败');
  }
  return r.stdout.trim();
}

function dpapiUnprotectWin(encB64) {
  if (!/^[A-Za-z0-9+/=]+$/.test(encB64)) throw new Error('非法 DPAPI 载荷');
  const script = `Add-Type -AssemblyName System.Security; $e=[Convert]::FromBase64String('${encB64}'); $b=[System.Security.Cryptography.ProtectedData]::Unprotect($e,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write([Convert]::ToBase64String($b))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 6000,
  });
  if (r.status !== 0 || !r.stdout?.trim()) {
    throw new Error(r.stderr?.trim() || 'DPAPI Unprotect 失败');
  }
  return Buffer.from(r.stdout.trim(), 'base64');
}

export function vaultKeyFilePath(dataDir) {
  return join(resolve(dataDir), '.vault.key');
}

/**
 * 获取或初始化指定 dataDir 的 32 字节 AES-256 主密钥。
 * 优先级：
 *   1. 环境变量 MODELHUB_VAULT_KEY（适合跨机便携部署）
 *   2. data/.vault.key（Windows 下优先用 DPAPI CurrentUser 封存，非 Windows 用 0600 权限文件）
 */
export function getMasterKey(dataDir, opts = {}) {
  const absDir = resolve(dataDir);
  const envPass = String(opts.envKey ?? process.env.MODELHUB_VAULT_KEY ?? '').trim();
  if (envPass) {
    const key = createHash('sha256').update(`modelhub-vault-env:${envPass}`).digest();
    return { key, protection: 'env' };
  }

  if (masterKeyCache.has(absDir)) {
    return masterKeyCache.get(absDir);
  }

  const keyFile = vaultKeyFilePath(absDir);
  if (existsSync(keyFile)) {
    const raw = readFileSync(keyFile, 'utf8').trim();
    if (raw.startsWith('dpapi:v1:')) {
      const key = dpapiUnprotectWin(raw.slice('dpapi:v1:'.length));
      if (key.length !== 32) throw new Error('DPAPI 解封主密钥长度异常');
      const entry = { key, protection: 'dpapi' };
      masterKeyCache.set(absDir, entry);
      return entry;
    }
    if (raw.startsWith('raw:v1:')) {
      const key = Buffer.from(raw.slice('raw:v1:'.length), 'base64');
      if (key.length !== 32) throw new Error('主密钥长度异常');
      const entry = { key, protection: 'file' };
      masterKeyCache.set(absDir, entry);
      return entry;
    }
    throw new Error('未知的 .vault.key 格式');
  }

  // 首次初始化：生成 32 字节随机主密钥
  const key = randomBytes(32);
  let protection = 'file';
  let serialized = `raw:v1:${key.toString('base64')}\n`;

  if (process.platform === 'win32' && opts.disableDpapi !== true) {
    try {
      const protectedB64 = dpapiProtectWin(key);
      serialized = `dpapi:v1:${protectedB64}\n`;
      protection = 'dpapi';
    } catch {
      // 极少数无 .NET 环境回退为 0600/ACL 文件保护
      protection = 'file';
    }
  }

  atomicWriteSensitive(keyFile, serialized);
  const entry = { key, protection };
  masterKeyCache.set(absDir, entry);
  return entry;
}

export function clearMasterKeyCache(dataDir) {
  if (dataDir) masterKeyCache.delete(resolve(dataDir));
  else masterKeyCache.clear();
}

/**
 * 使用 AES-256-GCM 加密敏感字符串（空字符串原样返回 ''，已加密字符串幂等返回）。
 */
export function encryptSecret(dataDir, plainText, opts = {}) {
  const s = String(plainText ?? '');
  if (!s) return '';
  if (isEncryptedValue(s)) return s;
  const { key } = getMasterKey(dataDir, opts);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

/**
 * 解密敏感字符串（自动兼容旧版未加密明文，实现平滑无损迁移）。
 */
export function decryptSecret(dataDir, storedText, opts = {}) {
  const s = String(storedText ?? '');
  if (!s) return '';
  if (!isEncryptedValue(s)) return s; // 兼容旧版明文
  const parts = s.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('密文格式损坏');
  const [ivHex, tagHex, dataHex] = parts;
  const { key } = getMasterKey(dataDir, opts);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return dec.toString('utf8');
}

export function getVaultStatus(dataDir) {
  try {
    const { protection } = getMasterKey(dataDir);
    return {
      encrypted: true,
      algorithm: 'AES-256-GCM',
      protection, // 'dpapi' | 'env' | 'file'
      keyFileExists: existsSync(vaultKeyFilePath(dataDir)),
    };
  } catch (err) {
    return {
      encrypted: false,
      algorithm: 'AES-256-GCM',
      protection: 'error',
      error: err?.message || String(err),
    };
  }
}

// ==================== 本地管理台主密码（scrypt 哈希 + 常量时间校验） ====================

export function hashPassword(plainPassword) {
  const pw = String(plainPassword ?? '');
  if (pw.length < 4) throw new Error('密码长度至少需要 4 位');
  const salt = randomBytes(16);
  const derived = scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `${SCRYPT_PREFIX}${salt.toString('hex')}:${derived.toString('hex')}`;
}

export function verifyPassword(plainPassword, storedHash) {
  const pw = String(plainPassword ?? '');
  const h = String(storedHash ?? '');
  if (!pw || !h.startsWith(SCRYPT_PREFIX)) return false;
  const parts = h.slice(SCRYPT_PREFIX.length).split(':');
  if (parts.length !== 2) return false;
  try {
    const salt = Buffer.from(parts[0], 'hex');
    const expected = Buffer.from(parts[1], 'hex');
    const actual = scryptSync(pw, salt, expected.length, { N: 16384, r: 8, p: 1 });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
