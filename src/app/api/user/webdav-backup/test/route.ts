import { NextResponse } from "next/server";
import { z } from "zod";
import { withUser } from "@/lib/api-handler";
import type { AuthenticatedContext } from "@/lib/api-handler";
import { badRequest, validationError } from "@/lib/api-errors";
import { decryptWebDavPassword, getWebDavBackupConfig } from "@/lib/backup/webdav-config";
import { WebDavBackupClient, WebDavError } from "@/lib/backup/webdav";

const testSchema = z.object({
    url: z.string().trim().min(1).max(500),
    username: z.string().trim().min(1).max(200),
    // 留空表示用已保存的应用密码测试
    password: z.string().max(500).optional(),
    folder: z.string().trim().min(1).max(200),
});

/**
 * POST /api/user/webdav-backup/test
 * 用表单当前填写（或已保存）的凭据测试连接：创建备份文件夹并探活，验证地址、账号与写权限。
 */
export const POST = withUser(async (req: Request, { user }: AuthenticatedContext) => {
    const parsed = testSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
        return validationError("Invalid WebDAV connection parameters", parsed.error.issues);
    }
    const { url, username, folder } = parsed.data;
    let password = parsed.data.password;
    if (!password) {
        const existing = await getWebDavBackupConfig(user.id);
        password = decryptWebDavPassword(existing?.passwordEncrypted) ?? undefined;
    }
    if (!password) {
        return badRequest("App password is required");
    }
    try {
        const client = new WebDavBackupClient({ url, username, password, folder });
        await client.testConnection();
        return NextResponse.json({ ok: true });
    } catch (error) {
        if (error instanceof WebDavError) {
            return NextResponse.json({ ok: false, code: error.code, message: error.message });
        }
        throw error;
    }
});
