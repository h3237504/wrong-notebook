/**
 * WebDAV 自动备份的执行与调度。
 *
 * 服务端常驻时定时检查所有启用了自动备份的用户，到期逐个生成备份并上传到其网盘；
 * 安卓单机版服务端只在 App 打开时运行，检查在 App 打开期间进行（设置页文案已说明）。
 * 单个用户失败不影响其他用户；同一用户手动与自动备份互斥，避免并发上传。
 */

import "server-only";

import { prisma } from "@/lib/prisma";
import { createLogger } from "@/lib/logger";
import { getAppTimeZone } from "@/lib/config";
import { formatDateTime } from "@/lib/date-time";
import { collectUserBackupGzip } from "@/lib/backup/export-data";
import { decryptWebDavPassword } from "@/lib/backup/webdav-config";
import { isWebDavBackupDue, WebDavBackupClient, WebDavError, webDavBackupFileName } from "@/lib/backup/webdav";

export { isWebDavBackupDue };

const logger = createLogger('backup:webdav');

/** 定时检查间隔：30 分钟，足够覆盖每天/每周粒度，又不频繁打扰网盘 */
const CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** 启动后先等两分钟，避开启动迁移，并让单机版打开 App 后很快补上到期备份 */
const FIRST_CHECK_DELAY_MS = 2 * 60 * 1000;

const scheduler = globalThis as typeof globalThis & { __webDavBackupSchedulerStarted?: boolean };
/** 正在备份的用户，防止手动「立即备份」与定时任务并发 */
const runningUsers = new Set<string>();

export interface WebDavBackupResult {
    ok: boolean;
    fileName?: string;
    prunedCount?: number;
    errorCode?: string;
}

function errorCodeOf(error: unknown): string {
    if (error instanceof WebDavError) return error.code;
    return "unknown";
}

/**
 * 为某位用户执行一次 WebDAV 备份：生成备份文件 → 上传 → 按保留份数清理。
 * 结果写入配置的上次状态；失败只记录错误码，不抛给调度循环。
 */
export async function runWebDavBackup(userId: string): Promise<WebDavBackupResult> {
    if (runningUsers.has(userId)) {
        return { ok: false, errorCode: "already_running" };
    }
    runningUsers.add(userId);
    const attemptedAt = new Date();
    try {
        const config = await prisma.webDavBackupConfig.findUnique({ where: { userId } });
        if (!config) return { ok: false, errorCode: "not_configured" };
        const password = decryptWebDavPassword(config.passwordEncrypted);
        if (!config.username || !password) {
            await recordResult(userId, attemptedAt, false, "not_configured");
            return { ok: false, errorCode: "not_configured" };
        }
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user || !user.isActive) return { ok: false, errorCode: "user_inactive" };

        const client = new WebDavBackupClient({
            url: config.url,
            username: config.username,
            password,
            folder: config.folder,
        });
        await client.assertUrlSafe();

        const data = await collectUserBackupGzip(user);
        const timestamp = formatDateTime(attemptedAt, 'yyyyMMdd-HHmmss', getAppTimeZone());
        const fileName = webDavBackupFileName(timestamp);
        await client.upload(fileName, data);
        const pruned = await client.prune(config.retainCount);

        await recordResult(userId, attemptedAt, true, null);
        logger.info({ userId, fileName, sizeBytes: data.byteLength, prunedCount: pruned.length }, 'WebDAV backup uploaded');
        return { ok: true, fileName, prunedCount: pruned.length };
    } catch (error) {
        const errorCode = errorCodeOf(error);
        logger.warn({ userId, errorCode }, 'WebDAV backup failed');
        await recordResult(userId, attemptedAt, false, errorCode).catch(() => undefined);
        return { ok: false, errorCode };
    } finally {
        runningUsers.delete(userId);
    }
}

async function recordResult(userId: string, attemptedAt: Date, success: boolean, errorCode: string | null): Promise<void> {
    await prisma.webDavBackupConfig.update({
        where: { userId },
        data: {
            lastAttemptAt: attemptedAt,
            lastStatus: success ? "success" : "failed",
            lastError: errorCode,
            ...(success ? { lastSuccessAt: attemptedAt } : {}),
        },
    });
}

/** 检查所有启用自动备份的用户，到期的逐个执行；单个失败不影响其他用户 */
export async function runDueWebDavBackups(now = new Date()): Promise<number> {
    const configs = await prisma.webDavBackupConfig.findMany({
        where: { enabled: true },
        select: { userId: true, enabled: true, intervalDays: true, lastAttemptAt: true, lastSuccessAt: true, lastStatus: true },
    });
    let ran = 0;
    for (const config of configs) {
        if (!isWebDavBackupDue(config, now)) continue;
        ran += 1;
        await runWebDavBackup(config.userId).catch(() => undefined);
    }
    return ran;
}

/** 常驻进程中启动 WebDAV 自动备份的定期检查 */
export function startWebDavBackupScheduler(): void {
    if (scheduler.__webDavBackupSchedulerStarted) return;
    scheduler.__webDavBackupSchedulerStarted = true;
    const check = () => {
        void runDueWebDavBackups().catch((error: unknown) => {
            logger.warn({ error }, 'WebDAV backup scheduler check failed');
        });
    };
    setTimeout(() => {
        check();
        setInterval(check, CHECK_INTERVAL_MS).unref();
    }, FIRST_CHECK_DELAY_MS).unref();
}
