import { NextResponse } from "next/server";
import { z } from "zod";
import { withUser } from "@/lib/api-handler";
import type { AuthenticatedContext } from "@/lib/api-handler";
import { badRequest, validationError } from "@/lib/api-errors";
import { createLogger } from "@/lib/logger";
import { getWebDavBackupConfig, saveWebDavBackupConfig, toWebDavConfigView } from "@/lib/backup/webdav-config";
import { WebDavError } from "@/lib/backup/webdav";

const logger = createLogger('api:user:webdav-backup');

const configSchema = z.object({
    enabled: z.boolean(),
    url: z.string().trim().min(1).max(500),
    username: z.string().trim().max(200),
    // 留空表示沿用已保存的应用密码；响应永不回显密码
    password: z.string().max(500).optional(),
    folder: z.string().trim().min(1).max(200),
    intervalDays: z.union([z.literal(1), z.literal(7)]),
    retainCount: z.number().int().min(1).max(100),
});

/** GET /api/user/webdav-backup：读取当前用户的 WebDAV 自动备份配置（不含密码） */
export const GET = withUser(async (_req: Request, { user }: AuthenticatedContext) => {
    const config = await getWebDavBackupConfig(user.id);
    return NextResponse.json(toWebDavConfigView(config));
});

/** PUT /api/user/webdav-backup：保存配置；启用时必须已填写账号与应用密码 */
export const PUT = withUser(async (req: Request, { user }: AuthenticatedContext) => {
    const parsed = configSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        return validationError("Invalid WebDAV backup configuration", parsed.error.issues);
    }
    const input = parsed.data;
    try {
        const existing = await getWebDavBackupConfig(user.id);
        const view = toWebDavConfigView(existing);
        if (input.enabled && (!input.username || (!input.password && !view.hasPassword))) {
            return badRequest("Username and app password are required to enable WebDAV backup");
        }
        const saved = await saveWebDavBackupConfig(user.id, input);
        logger.info({ userId: user.id, enabled: saved.enabled }, 'WebDAV backup configuration saved');
        return NextResponse.json(toWebDavConfigView(saved));
    } catch (error) {
        if (error instanceof WebDavError) {
            return badRequest(error.message);
        }
        throw error;
    }
});
