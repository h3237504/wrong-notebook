// @vitest-environment node
/**
 * WebDAV 自动备份：客户端协议行为（本地 mock WebDAV）、旧备份清理范围、
 * 地址校验、到期判定与应用密码加解密。不访问任何真实网盘。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import {
    isWebDavBackupDue,
    normalizeWebDavTarget,
    parsePropfindNames,
    selectBackupsToPrune,
    WebDavBackupClient,
    WebDavError,
    webDavBackupFileName,
} from '@/lib/backup/webdav';
import { decryptWebDavPassword, encryptWebDavPassword } from '@/lib/backup/webdav-config';

const DAY = 24 * 60 * 60 * 1000;

/** 内存版 mock WebDAV：文件夹集合 + 文件表，校验 Basic Auth */
function createMockWebDav(options: { username?: string; password?: string } = {}) {
    const folders = new Set<string>(['/dav/']);
    const files = new Map<string, Uint8Array>();
    const expectedAuth = `Basic ${Buffer.from(`${options.username ?? 'user@example.com'}:${options.password ?? 'app-password'}`).toString('base64')}`;
    const requests: Array<{ method: string; path: string }> = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const path = decodeURIComponent(url.pathname);
        const method = init?.method ?? 'GET';
        requests.push({ method, path });
        const headers = new Headers(init?.headers);
        if (headers.get('Authorization') !== expectedAuth) {
            return new Response('Unauthorized', { status: 401 });
        }
        if (method === 'MKCOL') {
            if (folders.has(path)) return new Response(null, { status: 405 });
            const parent = path.slice(0, path.slice(0, -1).lastIndexOf('/') + 1);
            if (!folders.has(parent)) return new Response(null, { status: 409 });
            folders.add(path);
            return new Response(null, { status: 201 });
        }
        if (method === 'PUT') {
            const parent = path.slice(0, path.lastIndexOf('/') + 1);
            if (!folders.has(parent)) return new Response(null, { status: 409 });
            files.set(path, new Uint8Array(init?.body as Uint8Array));
            return new Response(null, { status: 201 });
        }
        if (method === 'PROPFIND') {
            const depth = headers.get('Depth');
            if (files.has(path)) {
                return new Response(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href></d:response></d:multistatus>`, { status: 207 });
            }
            if (!folders.has(path)) return new Response(null, { status: 404 });
            const hrefs = [path];
            if (depth === '1') {
                for (const folder of folders) {
                    if (folder !== path && folder.startsWith(path)) hrefs.push(folder);
                }
                for (const file of files.keys()) {
                    if (file.startsWith(path)) hrefs.push(file);
                }
            }
            const xml = `<d:multistatus xmlns:d="DAV:">${hrefs.map((href) => `<d:response><d:href>${encodeURI(href)}</d:href></d:response>`).join('')}</d:multistatus>`;
            return new Response(xml, { status: 207, headers: { 'Content-Type': 'application/xml' } });
        }
        if (method === 'DELETE') {
            if (!files.delete(path)) return new Response(null, { status: 404 });
            return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 405 });
    }) as typeof fetch;

    return { fetchImpl, folders, files, requests };
}

function createClient(fetchImpl: typeof fetch, overrides: Partial<{ url: string; username: string; password: string; folder: string }> = {}) {
    return new WebDavBackupClient({
        url: 'https://dav.jianguoyun.com/dav/',
        username: 'user@example.com',
        password: 'app-password',
        folder: 'wrong-notebook-backup',
        ...overrides,
    }, fetchImpl);
}

describe('WebDavBackupClient', () => {
    it('测试连接会创建备份文件夹并探活', async () => {
        const mock = createMockWebDav();
        await createClient(mock.fetchImpl).testConnection();
        expect(mock.folders.has('/dav/wrong-notebook-backup/')).toBe(true);
    });

    it('上传备份后按保留份数清理，只删本应用命名的旧备份', async () => {
        const mock = createMockWebDav();
        const client = createClient(mock.fetchImpl);
        for (const stamp of ['20261201-080000', '20261208-080000', '20261215-080000', '20261222-080000']) {
            await client.upload(webDavBackupFileName(stamp), Buffer.from(`backup-${stamp}`));
        }
        // 用户自己放在同一文件夹的文件不能被清理
        await client.upload('家庭照片说明.txt', Buffer.from('keep me'));
        await client.upload('wrong-notebook-export.json', Buffer.from('manual export'));

        await client.upload(webDavBackupFileName('20261229-080000'), Buffer.from('latest'));
        const pruned = await client.prune(3);

        expect(pruned).toEqual([
            'wrong-notebook-backup-20261208-080000.json',
            'wrong-notebook-backup-20261201-080000.json',
        ]);
        const remaining = [...mock.files.keys()].map((path) => path.split('/').pop()).sort();
        expect(remaining).toEqual([
            'wrong-notebook-backup-20261215-080000.json',
            'wrong-notebook-backup-20261222-080000.json',
            'wrong-notebook-backup-20261229-080000.json',
            'wrong-notebook-export.json',
            '家庭照片说明.txt',
        ]);
    });

    it('嵌套文件夹逐级创建', async () => {
        const mock = createMockWebDav();
        const client = createClient(mock.fetchImpl, { folder: '备份/错题本' });
        await client.upload(webDavBackupFileName('20261230-080000'), Buffer.from('x'));
        expect(mock.files.has('/dav/备份/错题本/wrong-notebook-backup-20261230-080000.json')).toBe(true);
    });

    it('应用密码错误时报 auth_failed 且不泄露密码', async () => {
        const mock = createMockWebDav();
        const client = createClient(mock.fetchImpl, { password: 'wrong-secret-value' });
        const error = await client.testConnection().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(WebDavError);
        expect((error as WebDavError).code).toBe('auth_failed');
        expect((error as Error).message).not.toContain('wrong-secret-value');
    });

    it('网络失败归类为 network_error', async () => {
        const failing = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
        const error = await createClient(failing).upload('a.json', Buffer.from('x')).catch((e: unknown) => e);
        expect((error as WebDavError).code).toBe('network_error');
    });
});

describe('normalizeWebDavTarget', () => {
    it('补齐尾部斜杠并保留子路径', () => {
        expect(normalizeWebDavTarget('https://dav.jianguoyun.com/dav', 'wrong-notebook-backup'))
            .toEqual({ url: 'https://dav.jianguoyun.com/dav/', folder: 'wrong-notebook-backup' });
    });

    it('拒绝非 http/https、内嵌凭据与路径穿越', () => {
        expect(() => normalizeWebDavTarget('ftp://example.com/dav/', 'backup')).toThrow(WebDavError);
        expect(() => normalizeWebDavTarget('https://user:pass@example.com/dav/', 'backup')).toThrow(WebDavError);
        expect(() => normalizeWebDavTarget('https://example.com/dav/', '../etc')).toThrow(WebDavError);
        expect(() => normalizeWebDavTarget('不是地址', 'backup')).toThrow(WebDavError);
    });
});

describe('parsePropfindNames / selectBackupsToPrune', () => {
    it('解析不同命名空间前缀的 href 并排除文件夹自身', () => {
        const xml = `<?xml version="1.0"?>
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/dav/wrong-notebook-backup/</D:href></D:response>
              <D:response><D:href>/dav/wrong-notebook-backup/wrong-notebook-backup-20261230-080000.json</D:href></D:response>
              <response><href>https://dav.jianguoyun.com/dav/wrong-notebook-backup/other.txt</href></response>
            </D:multistatus>`;
        expect(parsePropfindNames(xml, 'https://dav.jianguoyun.com/dav/wrong-notebook-backup/'))
            .toEqual(['wrong-notebook-backup-20261230-080000.json', 'other.txt']);
    });

    it('保留份数大于现有份数时不删任何文件', () => {
        expect(selectBackupsToPrune(['wrong-notebook-backup-20261230-080000.json'], 5)).toEqual([]);
    });
});

describe('isWebDavBackupDue', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const base = { enabled: true, intervalDays: 1, lastAttemptAt: null, lastSuccessAt: null, lastStatus: null };

    it('未启用或从未成功：未启用不到期，从未成功到期', () => {
        expect(isWebDavBackupDue({ ...base, enabled: false }, now)).toBe(false);
        expect(isWebDavBackupDue(base, now)).toBe(true);
    });

    it('每天间隔：满 24 小时才到期', () => {
        const lastSuccessAt = new Date(now.getTime() - DAY + 60_000);
        expect(isWebDavBackupDue({ ...base, lastSuccessAt, lastStatus: 'success' }, now)).toBe(false);
        expect(isWebDavBackupDue({ ...base, lastSuccessAt: new Date(now.getTime() - DAY), lastStatus: 'success' }, now)).toBe(true);
    });

    it('每周间隔按 7 天判定', () => {
        const lastSuccessAt = new Date(now.getTime() - 6 * DAY);
        expect(isWebDavBackupDue({ ...base, intervalDays: 7, lastSuccessAt, lastStatus: 'success' }, now)).toBe(false);
        expect(isWebDavBackupDue({ ...base, intervalDays: 7, lastSuccessAt: new Date(now.getTime() - 7 * DAY), lastStatus: 'success' }, now)).toBe(true);
    });

    it('失败后 6 小时内不自动重试，过后重试', () => {
        const failed = { ...base, lastStatus: 'failed', lastAttemptAt: new Date(now.getTime() - 60_000) };
        expect(isWebDavBackupDue(failed, now)).toBe(false);
        expect(isWebDavBackupDue({ ...failed, lastAttemptAt: new Date(now.getTime() - 6 * 60 * 60 * 1000) }, now)).toBe(true);
    });
});

describe('应用密码加解密', () => {
    const original = process.env.NEXTAUTH_SECRET;
    beforeEach(() => { process.env.NEXTAUTH_SECRET = 'test-secret-for-webdav'; });
    afterEach(() => {
        if (original === undefined) delete process.env.NEXTAUTH_SECRET;
        else process.env.NEXTAUTH_SECRET = original;
    });

    it('加密后不含明文且可解回', () => {
        const encrypted = encryptWebDavPassword('my-app-password');
        expect(encrypted).not.toContain('my-app-password');
        expect(decryptWebDavPassword(encrypted)).toBe('my-app-password');
    });

    it('密钥更换或密文损坏时返回 null', () => {
        const encrypted = encryptWebDavPassword('my-app-password');
        process.env.NEXTAUTH_SECRET = 'another-secret';
        expect(decryptWebDavPassword(encrypted)).toBeNull();
        expect(decryptWebDavPassword('garbage')).toBeNull();
        expect(decryptWebDavPassword(null)).toBeNull();
    });
});
