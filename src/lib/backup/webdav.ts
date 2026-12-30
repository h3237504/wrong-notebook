/**
 * WebDAV 备份客户端：把备份文件上传到用户自己的网盘（如坚果云），并按保留份数清理旧备份。
 *
 * 只实现备份需要的最小子集：PROPFIND（探活/列目录）、MKCOL（建文件夹）、PUT（上传）、DELETE（清理）。
 * 鉴权用 Basic Auth（坚果云需填「应用密码」，不是登录密码）。
 * 请求不跟随重定向，避免凭据被带到其他主机；响应体设大小上限，错误只暴露状态码分类，不带密码。
 */

import "server-only";

import { assertSafeExternalUrl } from "@/lib/outbound-url";

/** 坚果云 WebDAV 地址，设置页默认值 */
export const DEFAULT_WEBDAV_URL = "https://dav.jianguoyun.com/dav/";
export const DEFAULT_WEBDAV_FOLDER = "wrong-notebook-backup";

/** 本应用备份文件命名：wrong-notebook-backup-20261230-113045.json（gzip 压缩的 JSON，与手动导出一致） */
export const WEBDAV_BACKUP_FILE_PATTERN = /^wrong-notebook-backup-\d{8}-\d{6}\.json$/;

const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
/** PROPFIND 目录列表的响应上限，目录里文件再多也不该超过这个体积 */
const MAX_LIST_RESPONSE_BYTES = 2 * 1024 * 1024;

export type WebDavErrorCode =
    | "invalid_url"
    | "auth_failed"
    | "not_found"
    | "quota_exceeded"
    | "http_error"
    | "network_error"
    | "timeout";

export class WebDavError extends Error {
    readonly code: WebDavErrorCode;
    readonly status?: number;

    constructor(code: WebDavErrorCode, message: string, status?: number) {
        super(message);
        this.name = "WebDavError";
        this.code = code;
        this.status = status;
    }
}

export interface WebDavCredentials {
    url: string;
    username: string;
    password: string;
    folder: string;
}

/** 备份文件名：时间戳取应用时区，词典序即时间序，清理旧备份时可直接按名排序 */
export function webDavBackupFileName(timestamp: string): string {
    return `wrong-notebook-backup-${timestamp}.json`;
}

/**
 * 校验并规范化用户填写的 WebDAV 地址与文件夹名。
 * 地址只接受 http/https、拒绝内嵌凭据与片段；文件夹拒绝 .. 等路径穿越片段。
 * 返回规范化后的地址（保证以 / 结尾）与文件夹相对路径（可含子目录，如 a/b）。
 */
export function normalizeWebDavTarget(rawUrl: string, rawFolder: string): { url: string; folder: string } {
    let url: URL;
    try {
        url = new URL(rawUrl.trim());
    } catch {
        throw new WebDavError("invalid_url", "WebDAV address is not a valid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new WebDavError("invalid_url", "WebDAV address must start with http:// or https://");
    }
    if (url.username || url.password) {
        throw new WebDavError("invalid_url", "WebDAV address must not contain a username or password");
    }
    url.hash = "";
    url.search = "";
    if (!url.pathname.endsWith("/")) url.pathname += "/";

    const segments = rawFolder.trim().split("/").map((segment) => segment.trim()).filter(Boolean);
    if (segments.length === 0 || segments.some((segment) => segment === "." || segment === ".." || segment.includes("\\"))) {
        throw new WebDavError("invalid_url", "Backup folder name is invalid");
    }
    return { url: url.toString(), folder: segments.join("/") };
}

function encodePath(path: string): string {
    return path.split("/").map(encodeURIComponent).join("/");
}

/** 从 PROPFIND 的 XML 响应中提取子项名称（命名空间前缀不固定，按 href 标签匹配） */
export function parsePropfindNames(xml: string, folderUrl: string): string[] {
    const names: string[] = [];
    const folderPath = new URL(folderUrl).pathname.replace(/\/+$/, "");
    for (const match of xml.matchAll(/<(?:[A-Za-z0-9_-]+:)?href>([^<]+)<\/(?:[A-Za-z0-9_-]+:)?href>/g)) {
        let href = match[1].trim();
        try {
            href = decodeURIComponent(href);
        } catch {
            // 个别服务端返回未编码的 href，原样使用
        }
        const path = href.startsWith("http://") || href.startsWith("https://")
            ? new URL(href).pathname
            : href;
        const trimmed = path.replace(/\/+$/, "");
        if (!trimmed || trimmed === folderPath) continue;
        const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
        if (name) names.push(name);
    }
    return names;
}

/** 按保留份数挑出应删除的旧备份：只认本应用命名规则的文件，最新 retainCount 份保留 */
export function selectBackupsToPrune(names: string[], retainCount: number): string[] {
    const backups = names.filter((name) => WEBDAV_BACKUP_FILE_PATTERN.test(name)).sort().reverse();
    return backups.slice(Math.max(retainCount, 0));
}


const DAY_MS = 24 * 60 * 60 * 1000;
/** 备份失败后的最短重试间隔，避免配置错误时每轮检查都重试、消耗网盘流量 */
const FAILURE_RETRY_MS = 6 * 60 * 60 * 1000;

/**
 * 判断某份配置现在是否到期应自动备份：
 * 从未成功过则到期；距上次成功达到间隔天数则到期；
 * 上次尝试失败且未过重试间隔时不重试（手动备份不受此限）。
 */
export function isWebDavBackupDue(
    config: {
        enabled: boolean;
        intervalDays: number;
        lastAttemptAt: Date | null;
        lastSuccessAt: Date | null;
        lastStatus: string | null;
    },
    now: Date,
): boolean {
    if (!config.enabled) return false;
    if (
        config.lastStatus === "failed"
        && config.lastAttemptAt
        && now.getTime() - config.lastAttemptAt.getTime() < FAILURE_RETRY_MS
    ) {
        return false;
    }
    if (!config.lastSuccessAt) return true;
    return now.getTime() - config.lastSuccessAt.getTime() >= config.intervalDays * DAY_MS;
}

type FetchImpl = typeof fetch;

export class WebDavBackupClient {
    private readonly baseUrl: string;
    private readonly folder: string;
    private readonly authorization: string;
    private readonly fetchImpl: FetchImpl;

    constructor(credentials: WebDavCredentials, fetchImpl: FetchImpl = fetch) {
        const target = normalizeWebDavTarget(credentials.url, credentials.folder);
        this.baseUrl = target.url;
        this.folder = target.folder;
        this.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64")}`;
        this.fetchImpl = fetchImpl;
    }

    private folderUrl(): string {
        return `${this.baseUrl}${encodePath(this.folder)}/`;
    }

    private async request(method: string, url: string, options: { body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
        let response: Response;
        try {
            response = await this.fetchImpl(url, {
                method,
                headers: { Authorization: this.authorization, ...options.headers },
                body: options.body,
                redirect: "manual",
                signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
            });
        } catch (error) {
            if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
                throw new WebDavError("timeout", `WebDAV ${method} timed out`);
            }
            throw new WebDavError("network_error", `WebDAV ${method} failed: network error`);
        }
        if (response.status === 401 || response.status === 403) {
            throw new WebDavError("auth_failed", `WebDAV authentication failed (${response.status})`, response.status);
        }
        if (response.status === 507) {
            throw new WebDavError("quota_exceeded", "WebDAV storage quota exceeded (507)", response.status);
        }
        return response;
    }

    private async readBodyCapped(response: Response, maxBytes: number): Promise<string> {
        const reader = response.body?.getReader();
        if (!reader) return "";
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new WebDavError("http_error", "WebDAV response is too large");
            }
            chunks.push(value);
        }
        return Buffer.concat(chunks).toString("utf8");
    }

    /** 校验地址安全性（SSRF 防护）：与用户自填 AI 接口地址一致，允许局域网 NAS，拦截链路本地与云元数据地址 */
    async assertUrlSafe(): Promise<void> {
        try {
            await assertSafeExternalUrl(this.baseUrl, { allowPrivateAddresses: true });
        } catch (error) {
            throw new WebDavError("invalid_url", error instanceof Error ? error.message : "Unsafe WebDAV address");
        }
    }

    /** 探活：对备份文件夹做 PROPFIND；文件夹不存在时先创建，顺带验证写权限 */
    async testConnection(): Promise<void> {
        await this.assertUrlSafe();
        await this.ensureFolder();
        const response = await this.request("PROPFIND", this.folderUrl(), {
            headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
        });
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok && response.status !== 207) {
            throw new WebDavError("http_error", `WebDAV PROPFIND failed (${response.status})`, response.status);
        }
    }

    /** 逐级创建备份文件夹；已存在时服务端返回 405，视为成功 */
    async ensureFolder(): Promise<void> {
        const segments = this.folder.split("/");
        let current = this.baseUrl;
        for (const segment of segments) {
            current = `${current}${encodeURIComponent(segment)}/`;
            const response = await this.request("MKCOL", current);
            await response.body?.cancel().catch(() => undefined);
            if (response.status === 201 || response.status === 405 || response.status === 301) continue;
            if (response.status === 404 || response.status === 409) {
                throw new WebDavError("not_found", `WebDAV folder parent not found (${response.status})`, response.status);
            }
            throw new WebDavError("http_error", `WebDAV MKCOL failed (${response.status})`, response.status);
        }
    }

    /** 上传一份备份文件（同名覆盖） */
    async upload(fileName: string, data: Buffer): Promise<void> {
        await this.ensureFolder();
        const response = await this.request("PUT", `${this.folderUrl()}${encodeURIComponent(fileName)}`, {
            body: new Uint8Array(data),
            headers: { "Content-Type": "application/json" },
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok) {
            throw new WebDavError("http_error", `WebDAV upload failed (${response.status})`, response.status);
        }
    }

    /** 列出备份文件夹中的子项名称 */
    async listNames(): Promise<string[]> {
        const response = await this.request("PROPFIND", this.folderUrl(), {
            headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
        });
        if (response.status === 404) return [];
        if (!response.ok && response.status !== 207) {
            throw new WebDavError("http_error", `WebDAV PROPFIND failed (${response.status})`, response.status);
        }
        const xml = await this.readBodyCapped(response, MAX_LIST_RESPONSE_BYTES);
        return parsePropfindNames(xml, this.folderUrl());
    }

    /** 删除备份文件夹中的一个文件 */
    async remove(fileName: string): Promise<void> {
        const response = await this.request("DELETE", `${this.folderUrl()}${encodeURIComponent(fileName)}`);
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok && response.status !== 404) {
            throw new WebDavError("http_error", `WebDAV DELETE failed (${response.status})`, response.status);
        }
    }

    /** 上传后清理：只保留最新 retainCount 份本应用备份，其余删除；返回删除的文件名 */
    async prune(retainCount: number): Promise<string[]> {
        const stale = selectBackupsToPrune(await this.listNames(), retainCount);
        for (const name of stale) {
            await this.remove(name);
        }
        return stale;
    }
}
