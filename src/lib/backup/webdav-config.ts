/**
 * WebDAV 自动备份配置的存取与应用密码加密。
 *
 * 配置按用户隔离存放在 WebDavBackupConfig 表；应用密码用 AES-256-GCM 加密后落库，
 * 密钥由 NEXTAUTH_SECRET 派生（部署时自动生成并持久化，见 packaging/runtime/launcher.js）。
 * 密码不回显、不进备份导出、不写日志；NEXTAUTH_SECRET 更换后旧密文无法解开，
 * 此时按「未填写」处理，提示用户重新填写。
 */

import "server-only";

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { WebDavBackupConfig } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { DEFAULT_WEBDAV_FOLDER, DEFAULT_WEBDAV_URL, normalizeWebDavTarget } from "@/lib/backup/webdav";

const CIPHER_PREFIX = "v1";

function encryptionKey(): Buffer {
    const secret = process.env.NEXTAUTH_SECRET?.trim();
    if (!secret) {
        throw new Error("NEXTAUTH_SECRET is not configured; cannot store WebDAV password");
    }
    return createHash("sha256").update(`wrong-notebook:webdav-backup:${secret}`).digest();
}

/** 加密应用密码，格式 v1:<iv>:<authTag>:<ciphertext>（base64url） */
export function encryptWebDavPassword(password: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [CIPHER_PREFIX, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(":");
}

/** 解密应用密码；密文损坏或密钥已更换时返回 null（按未填写处理） */
export function decryptWebDavPassword(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    const parts = encrypted.split(":");
    if (parts.length !== 4 || parts[0] !== CIPHER_PREFIX) return null;
    try {
        const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(parts[1], "base64url"));
        decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
        return Buffer.concat([
            decipher.update(Buffer.from(parts[3], "base64url")),
            decipher.final(),
        ]).toString("utf8");
    } catch {
        return null;
    }
}

/** 返回给前端的配置视图：不含密码，只告知是否已保存 */
export interface WebDavBackupConfigView {
    enabled: boolean;
    url: string;
    username: string;
    hasPassword: boolean;
    folder: string;
    intervalDays: number;
    retainCount: number;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastStatus: string | null;
    lastError: string | null;
}

export function toWebDavConfigView(config: WebDavBackupConfig | null): WebDavBackupConfigView {
    return {
        enabled: config?.enabled ?? false,
        url: config?.url ?? DEFAULT_WEBDAV_URL,
        username: config?.username ?? "",
        hasPassword: !!decryptWebDavPassword(config?.passwordEncrypted),
        folder: config?.folder ?? DEFAULT_WEBDAV_FOLDER,
        intervalDays: config?.intervalDays ?? 1,
        retainCount: config?.retainCount ?? 5,
        lastAttemptAt: config?.lastAttemptAt?.toISOString() ?? null,
        lastSuccessAt: config?.lastSuccessAt?.toISOString() ?? null,
        lastStatus: config?.lastStatus ?? null,
        lastError: config?.lastError ?? null,
    };
}

export interface WebDavBackupConfigInput {
    enabled: boolean;
    url: string;
    username: string;
    /** 留空表示沿用已保存的密码 */
    password?: string;
    folder: string;
    intervalDays: number;
    retainCount: number;
}

/** 保存配置：地址与文件夹先规范化校验；密码为空时沿用旧值 */
export async function saveWebDavBackupConfig(userId: string, input: WebDavBackupConfigInput): Promise<WebDavBackupConfig> {
    const target = normalizeWebDavTarget(input.url, input.folder);
    const passwordEncrypted = input.password ? encryptWebDavPassword(input.password) : undefined;
    const data = {
        enabled: input.enabled,
        url: target.url,
        username: input.username.trim(),
        folder: target.folder,
        intervalDays: input.intervalDays,
        retainCount: input.retainCount,
        ...(passwordEncrypted ? { passwordEncrypted } : {}),
    };
    return prisma.webDavBackupConfig.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
    });
}

export async function getWebDavBackupConfig(userId: string): Promise<WebDavBackupConfig | null> {
    return prisma.webDavBackupConfig.findUnique({ where: { userId } });
}
