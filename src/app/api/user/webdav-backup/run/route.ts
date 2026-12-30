import { NextResponse } from "next/server";
import { withUser } from "@/lib/api-handler";
import type { AuthenticatedContext } from "@/lib/api-handler";
import { getWebDavBackupConfig, toWebDavConfigView } from "@/lib/backup/webdav-config";
import { runWebDavBackup } from "@/lib/backup/webdav-backup";

/**
 * POST /api/user/webdav-backup/run
 * 立即为当前用户执行一次 WebDAV 备份（使用已保存的配置），返回结果与最新状态。
 */
export const POST = withUser(async (_req: Request, { user }: AuthenticatedContext) => {
    const result = await runWebDavBackup(user.id);
    const config = await getWebDavBackupConfig(user.id);
    return NextResponse.json({ ...result, config: toWebDavConfigView(config) });
});
