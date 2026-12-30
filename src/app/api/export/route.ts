import { NextResponse } from "next/server";
import { createGzip } from "node:zlib";
import { Readable, pipeline } from "node:stream";
import { internalError, forbidden } from "@/lib/api-errors";
import { createLogger } from "@/lib/logger";
import { withUser } from "@/lib/api-handler";
import type { AuthenticatedContext } from "@/lib/api-handler";
import { getAppTimeZone } from "@/lib/config";
import { formatDateTime } from "@/lib/date-time";
import { buildBackupZipArchive } from "@/lib/backup/zip-archive";
import { createBackupSource, streamBackupData } from "@/lib/backup/export-data";

const logger = createLogger('api:export');

/**
 * GET /api/export
 * 导出备份文件：默认当前用户数据，管理员加 ?all=true 导出全部用户；
 * ?compress=gzip 输出 gzip 压缩的 JSON（文件名仍为 .json），?format=zip 输出带媒体文件的 zip。
 * 备份内容组装见 src/lib/backup/export-data.ts，与 WebDAV 自动备份共用。
 */
export const GET = withUser(async (req: Request, { user, session }: AuthenticatedContext) => {
    const { searchParams } = new URL(req.url);
    const exportAll = searchParams.get('all') === 'true';
    // 备份含题目原图与云端语音，网页导出默认请求 gzip 压缩，导入时自动解压
    const compress = searchParams.get('compress') === 'gzip';
    const format = searchParams.get('format') === 'zip' ? 'zip' : 'json';
    const includeMedia = searchParams.get('includeMedia') !== 'false';

    // 只有管理员可以导出全部数据
    if (exportAll && session.user.role !== 'admin') {
        return forbidden("Admin role required");
    }

    try {
        const mediaFiles = format === 'zip' ? new Map<string, Uint8Array>() : undefined;
        const source = await createBackupSource({
            user,
            exportAll,
            includeMedia,
            mediaFiles,
            sessionUserId: session.user.id,
        });

        const dateStr = formatDateTime(new Date(), 'yyyy-MM-dd', getAppTimeZone());
        if (format === 'zip') {
            const jsonParts: Buffer[] = [];
            for await (const chunk of streamBackupData(source)) {
                jsonParts.push(Buffer.from(chunk, 'utf8'));
            }
            const zipBytes = buildBackupZipArchive(Buffer.concat(jsonParts), mediaFiles ?? new Map());
            const zipFilename = exportAll
                ? `wrong-notebook-export-all-${dateStr}.zip`
                : `wrong-notebook-export-${dateStr}.zip`;
            return new NextResponse(Buffer.from(zipBytes), {
                headers: {
                    'Content-Type': 'application/zip',
                    'Content-Disposition': `attachment; filename="${zipFilename}"`,
                },
            });
        }

        const filename = exportAll
            ? `wrong-notebook-export-all-${dateStr}.json`
            : `wrong-notebook-export-${dateStr}.json`;

        // 响应体按字节读取，先把 JSON 片段编码为 Buffer，再交给压缩流
        const bytes = (async function* () {
            for await (const chunk of streamBackupData(source)) yield Buffer.from(chunk, 'utf8');
        })();
        const chunks = Readable.from(bytes);
        // 异步流式压缩，不阻塞事件循环；不输出缩进，减少序列化开销
        // Node 的 toWeb 与 DOM ReadableStream 运行时同构，仅类型声明来源不同
        // pipeline 把读取失败转给压缩流并销毁两端，响应流随之报错；裸 pipe 不转发 'error'，
        // 源流出错会变成未捕获异常，压缩流也永远不会结束
        const gzip = compress ? createGzip() : null;
        if (gzip) pipeline(chunks, gzip, () => { /* 错误已通过销毁压缩流传给响应流 */ });
        const body = Readable.toWeb(gzip ?? chunks) as unknown as ReadableStream;

        return new NextResponse(body, {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': `attachment; filename="${filename}"`,
            },
        });
    } catch (error) {
        logger.error({ error, userId: user.id }, 'Export failed');
        return internalError("Failed to export data", { error, scope: "api:export" });
    }
});
