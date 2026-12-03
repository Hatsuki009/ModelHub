// modelhub/test/vault.test.mjs —— 静态加密保险库、旧明文迁移、防 DNS Rebinding 与本地主密码登录测试

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  decryptSecret,
  encryptSecret,
  getVaultStatus,
  hashPassword,
  isEncryptedValue,
  verifyPassword,
} from '../src/vault.mjs';
import {
  loadProviders,
  loadSettings,
  providersPath,
  settingsPath,
  updateSettings,
  upsertProvider,
} from '../src/store.mjs';
import { createModelHubServer } from '../src/server.mjs';

function httpRequest(port, { method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('AES-256-GCM 静态加密、主密钥保护与旧明文配置自动透明迁移', () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-vault-'));
  try {
    const secret = 'sk-super-secret-value-9988776655';
    const enc = encryptSecret(dir, secret);
    assert.ok(isEncryptedValue(enc), '加密结果应带 enc:v1: 前缀');
    assert.ok(!enc.includes(secret), '密文绝不能包含原始明文');
    assert.equal(decryptSecret(dir, enc), secret);

    const vs = getVaultStatus(dir);
    assert.equal(vs.encrypted, true);
    assert.equal(vs.algorithm, 'AES-256-GCM');
    assert.equal(vs.keyFileExists, true);
    if (process.platform === 'win32') {
      assert.equal(vs.protection, 'dpapi');
    }

    // 写入供应商密钥与本地令牌后，磁盘文件绝不能包含明文
    upsertProvider(dir, {
      id: 'sec-test',
      name: '加密测试商',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-never-plaintext-on-disk-123456',
      models: ['m1'],
    });
    updateSettings(dir, {
      localTokens: [{ label: 'cursor', token: 'mh-cursor-token-secret-xyz' }],
    });

    const rawProviders = readFileSync(providersPath(dir), 'utf8');
    const rawSettings = readFileSync(settingsPath(dir), 'utf8');
    assert.ok(!rawProviders.includes('sk-never-plaintext-on-disk-123456'), 'providers.json 不应含明文 apiKey');
    assert.ok(rawProviders.includes('enc:v1:'), 'providers.json 应为密文');
    assert.ok(!rawSettings.includes('mh-cursor-token-secret-xyz'), 'settings.json 不应含明文 token');
    assert.ok(rawSettings.includes('enc:v1:'), 'settings.json 应为密文');

    // 读取回内存应能自动解密
    const loadedProv = loadProviders(dir).find((p) => p.id === 'sec-test');
    assert.equal(loadedProv.apiKey, 'sk-never-plaintext-on-disk-123456');
    const loadedSet = loadSettings(dir);
    assert.equal(loadedSet.localTokens[0].token, 'mh-cursor-token-secret-xyz');

    // 模拟旧版明文文件，读取一次后应自动迁移为密文落盘
    writeFileSync(providersPath(dir), JSON.stringify([
      {
        id: 'legacy-p',
        name: '旧明文商',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'sk-legacy-plaintext-999999',
        enabled: true,
        models: ['m1'],
      },
    ], null, 2));
    const migrated = loadProviders(dir);
    assert.equal(migrated[0].apiKey, 'sk-legacy-plaintext-999999');
    const rawAfterMigrate = readFileSync(providersPath(dir), 'utf8');
    assert.ok(!rawAfterMigrate.includes('sk-legacy-plaintext-999999'), '旧明文应已自动迁移为密文');
    assert.ok(rawAfterMigrate.includes('enc:v1:'));

    // 密码哈希校验
    const pwHash = hashPassword('MyPass!2026');
    assert.ok(pwHash.startsWith('scrypt:v1:'));
    assert.equal(verifyPassword('MyPass!2026', pwHash), true);
    assert.equal(verifyPassword('wrong-pass', pwHash), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Host 头防 DNS Rebinding 校验与本地主密码登录完整生命周期', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'modelhub-auth-'));
  const srv = createModelHubServer({ host: '127.0.0.1', port: 0, dataDir: dir });
  const { port } = await srv.start();
  try {
    // 1. 非法 Host 头被拒绝（防 DNS Rebinding）
    const rebindRes = await httpRequest(port, {
      path: '/api/health',
      headers: { host: 'evil.attacker.com:3738' },
    });
    assert.equal(rebindRes.status, 403);

    // 2. 初始状态未开启密码保护
    const st0 = await httpRequest(port, { path: '/api/auth/status' });
    assert.equal(st0.status, 200);
    assert.equal(st0.json.enabled, false);
    assert.equal(st0.json.authenticated, true);

    // 3. 设置主密码
    const setupRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/auth/setup',
      headers: { 'content-type': 'application/json' },
      body: { password: 'pass-alpha-2026' },
    });
    assert.equal(setupRes.status, 200);
    assert.equal(setupRes.json.enabled, true);
    const setCookie1 = setupRes.headers['set-cookie']?.[0] || '';
    assert.ok(setCookie1.includes('mh_admin_sid='));
    assert.ok(setCookie1.includes('HttpOnly'));
    assert.ok(setCookie1.includes('SameSite=Strict'));

    // 4. 不带 Cookie 访问管理接口返回 401，但 /api/health、/api/bindings/resolve、/v1/models 仍正常放行
    const unauthState = await httpRequest(port, { path: '/api/state' });
    assert.equal(unauthState.status, 401);
    assert.equal(unauthState.json.authRequired, true);

    const healthOk = await httpRequest(port, { path: '/api/health' });
    assert.equal(healthOk.status, 200);
    const resolveOk = await httpRequest(port, { path: '/api/bindings/resolve?client=dsh' });
    assert.equal(resolveOk.status, 200);
    const modelsOk = await httpRequest(port, { path: '/v1/models' });
    assert.equal(modelsOk.status, 200);

    // 5. 带有效 Cookie 访问管理接口返回 200
    const sidCookie1 = setCookie1.split(';')[0];
    const authState = await httpRequest(port, {
      path: '/api/state',
      headers: { cookie: sidCookie1 },
    });
    assert.equal(authState.status, 200);
    assert.equal(authState.json.settings.adminAuth.enabled, true);
    assert.equal(authState.json.settings.adminAuth.passwordHash, undefined, '前端视图绝不能泄露 passwordHash');

    // 6. 登出后原 Cookie 失效
    await httpRequest(port, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { cookie: sidCookie1 },
    });
    const afterLogout = await httpRequest(port, {
      path: '/api/state',
      headers: { cookie: sidCookie1 },
    });
    assert.equal(afterLogout.status, 401);

    // 7. 用正确密码重新登录，修改密码，然后关闭密码保护
    const loginOk = await httpRequest(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { password: 'pass-alpha-2026', remember: true },
    });
    assert.equal(loginOk.status, 200);
    const sidCookie2 = (loginOk.headers['set-cookie']?.[0] || '').split(';')[0];

    const chRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/auth/change-password',
      headers: { 'content-type': 'application/json', cookie: sidCookie2 },
      body: { currentPassword: 'pass-alpha-2026', newPassword: 'pass-beta-2026' },
    });
    assert.equal(chRes.status, 200);
    const sidCookie3 = (chRes.headers['set-cookie']?.[0] || '').split(';')[0];

    // 连续错误 5 次触发防爆破锁定（第 6 次返回 429）
    for (let i = 0; i < 5; i += 1) {
      const bad = await httpRequest(port, {
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        body: { password: 'wrong-password' },
      });
      assert.equal(bad.status, 401);
    }
    const locked = await httpRequest(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      body: { password: 'pass-beta-2026' },
    });
    assert.equal(locked.status, 429);

    // 使用当前有效会话关闭主密码保护
    const disRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/auth/disable',
      headers: { 'content-type': 'application/json', cookie: sidCookie3 },
      body: { currentPassword: 'pass-beta-2026' },
    });
    assert.equal(disRes.status, 200);
    assert.equal(disRes.json.enabled, false);

    // 关闭后不带 Cookie 恢复可直接访问
    const openAgain = await httpRequest(port, { path: '/api/state' });
    assert.equal(openAgain.status, 200);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
