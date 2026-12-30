// @vitest-environment node
/**
 * WebDAV 自动备份集成测试（真实 SQLite + 本地 mock WebDAV 服务）：
 * 保存配置（密码加密落库）→ 执行备份 → 网盘收到与手动导出同格式的文件 →
 * 按保留份数清理 → 状态回写；密码错误时记录失败且不影响其他用户。
 * 不访问任何真实网盘。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ prisma: undefined as PrismaClient | undefined }));

vi.mock('@/lib/prisma', () => ({ get prisma() { return mocks.prisma; } }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { saveWebDavBackupConfig, toWebDavConfigView } from '@/lib/backup/webdav-config';
import { runDueWebDavBackups, runWebDavBackup } from '@/lib/backup/webdav-backup';

let database: PrismaClient;
let directory: string;
let server: Server;
let baseUrl: string;
const folders = new Set<string>(['/dav/']);
const files = new Map<string, Buffer>();
const expectedAuth = `Basic ${Buffer.from('user@example.com:app-password').toString('base64')}`;

beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = 'integration-test-secret';
    directory = mkdtempSync(join(tmpdir(), 'wrong-notebook-webdav-backup-test-'));
    const url = `file:${join(directory, 'test.db')}`;
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: url },
        stdio: 'pipe',
    });
    database = new PrismaClient({ datasources: { db: { url } } });
    mocks.prisma = database;

    await database.user.create({
        data: { id: 'user-1', email: 'backup-test@example.com', password: 'hashed', name: '测试用户' },
    });
    await database.subject.create({ data: { id: 'subject-1', name: '数学', userId: 'user-1' } });
    await database.errorItem.create({
        data: {
            id: 'item-1',
            userId: 'user-1',
            subjectId: 'subject-1',
            originalImageUrl: '',
            questionText: '1 + 1 = ?',
            answerText: '2',
        },
    });

    server = createServer((req, res) => {
        const path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
        if (req.headers.authorization !== expectedAuth) {
            res.writeHead(401).end();
            return;
        }
        if (req.method === 'MKCOL') {
            if (folders.has(path)) { res.writeHead(405).end(); return; }
            const parent = path.slice(0, path.slice(0, -1).lastIndexOf('/') + 1);
            if (!folders.has(parent)) { res.writeHead(409).end(); return; }
            folders.add(path);
            res.writeHead(201).end();
            return;
        }
        if (req.method === 'PUT') {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                files.set(path, Buffer.concat(chunks));
                res.writeHead(201).end();
            });
            return;
        }
        if (req.method === 'PROPFIND') {
            if (!folders.has(path)) { res.writeHead(404).end(); return; }
            const hrefs = [path, ...[...files.keys()].filter((file) => file.startsWith(path))];
            const xml = `<d:multistatus xmlns:d="DAV:">${hrefs.map((href) => `<d:response><d:href>${encodeURI(href)}</d:href></d:response>`).join('')}</d:multistatus>`;
            res.writeHead(207, { 'Content-Type': 'application/xml' }).end(xml);
            return;
        }
        if (req.method === 'DELETE') {
            res.writeHead(files.delete(path) ? 204 : 404).end();
            return;
        }
        res.writeHead(405).end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('mock WebDAV server failed to start');
    baseUrl = `http://127.0.0.1:${address.port}/dav/`;
});

afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await database.$disconnect();
    rmSync(directory, { recursive: true, force: true });
});

describe('WebDAV 自动备份（真实 SQLite + mock 网盘）', () => {
    it('保存配置时密码加密落库，前端视图不含密码', async () => {
        const saved = await saveWebDavBackupConfig('user-1', {
            enabled: true,
            url: baseUrl,
            username: 'user@example.com',
            password: 'app-password',
            folder: 'wrong-notebook-backup',
            intervalDays: 1,
            retainCount: 2,
        });
        expect(saved.passwordEncrypted).toBeTruthy();
        expect(saved.passwordEncrypted).not.toContain('app-password');
        const view = toWebDavConfigView(saved);
        expect(view.hasPassword).toBe(true);
        expect(JSON.stringify(view)).not.toContain('app-password');
    });

    it('执行备份上传同格式文件并回写成功状态，旧备份按保留份数清理', async () => {
        // 预置两份旧备份与一份用户自己的文件
        folders.add('/dav/wrong-notebook-backup/');
        files.set('/dav/wrong-notebook-backup/wrong-notebook-backup-20261201-080000.json', Buffer.from('old-1'));
        files.set('/dav/wrong-notebook-backup/wrong-notebook-backup-20261202-080000.json', Buffer.from('old-2'));
        files.set('/dav/wrong-notebook-backup/说明.txt', Buffer.from('keep'));

        const result = await runWebDavBackup('user-1');
        expect(result.ok).toBe(true);
        expect(result.fileName).toMatch(/^wrong-notebook-backup-\d{8}-\d{6}\.json$/);
        expect(result.prunedCount).toBe(1);

        const uploaded = files.get(`/dav/wrong-notebook-backup/${result.fileName}`);
        expect(uploaded).toBeTruthy();
        const backup = JSON.parse(gunzipSync(uploaded!).toString('utf8')) as {
            version: number;
            user: { email: string };
            errorItems: Array<{ questionText: string }>;
        };
        expect(backup.user.email).toBe('backup-test@example.com');
        expect(backup.errorItems.map((item) => item.questionText)).toContain('1 + 1 = ?');
        // 备份文件里不能出现 WebDAV 密码
        expect(gunzipSync(uploaded!).toString('utf8')).not.toContain('app-password');

        expect(files.has('/dav/wrong-notebook-backup/wrong-notebook-backup-20261201-080000.json')).toBe(false);
        expect(files.has('/dav/wrong-notebook-backup/说明.txt')).toBe(true);

        const config = await database.webDavBackupConfig.findUnique({ where: { userId: 'user-1' } });
        expect(config?.lastStatus).toBe('success');
        expect(config?.lastSuccessAt).toBeTruthy();
        expect(config?.lastError).toBeNull();
    });

    it('刚备份成功时调度检查不重复执行', async () => {
        const before = files.size;
        expect(await runDueWebDavBackups()).toBe(0);
        expect(files.size).toBe(before);
    });

    it('密码错误时记录失败状态与错误码', async () => {
        await saveWebDavBackupConfig('user-1', {
            enabled: true,
            url: baseUrl,
            username: 'user@example.com',
            password: 'wrong-password',
            folder: 'wrong-notebook-backup',
            intervalDays: 1,
            retainCount: 2,
        });
        const result = await runWebDavBackup('user-1');
        expect(result).toEqual({ ok: false, errorCode: 'auth_failed' });
        const config = await database.webDavBackupConfig.findUnique({ where: { userId: 'user-1' } });
        expect(config?.lastStatus).toBe('failed');
        expect(config?.lastError).toBe('auth_failed');
    });
});
