"use client";

import { useCallback, useEffect, useState } from "react";
import { CloudUpload, Loader2, PlugZap, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useLanguage } from "@/contexts/LanguageContext";
import { apiClient } from "@/lib/api-client";
import { toast } from "@/lib/feedback";
import { frontendLogger } from "@/lib/frontend-logger";
import type { Translations } from "@/lib/translations";

interface WebDavConfigView {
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

interface RunResult {
    ok: boolean;
    errorCode?: string;
    config: WebDavConfigView;
}

function errorText(code: string | undefined, t: Translations): string {
    const w = t.settings.webdavBackup;
    switch (code) {
        case "auth_failed": return w.errorAuthFailed;
        case "not_found": return w.errorNotFound;
        case "quota_exceeded": return w.errorQuotaExceeded;
        case "timeout": return w.errorTimeout;
        case "network_error": return w.errorNetwork;
        case "invalid_url": return w.errorInvalidUrl;
        case "not_configured": return w.errorNotConfigured;
        case "already_running": return w.errorAlreadyRunning;
        default: return w.errorUnknown;
    }
}

/** WebDAV 自动备份设置：地址、账号、应用密码（不回显）、间隔与保留份数，附测试连接与立即备份 */
export function WebDavBackupSettings() {
    const { t, language } = useLanguage();
    const w = t.settings.webdavBackup;
    const [loaded, setLoaded] = useState(false);
    const [enabled, setEnabled] = useState(false);
    const [url, setUrl] = useState("");
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [hasPassword, setHasPassword] = useState(false);
    const [folder, setFolder] = useState("");
    const [intervalDays, setIntervalDays] = useState(1);
    const [retainCount, setRetainCount] = useState(5);
    const [status, setStatus] = useState<Pick<WebDavConfigView, "lastAttemptAt" | "lastSuccessAt" | "lastStatus" | "lastError"> | null>(null);
    const [busy, setBusy] = useState<"save" | "test" | "run" | null>(null);

    const applyView = useCallback((view: WebDavConfigView) => {
        setEnabled(view.enabled ?? false);
        setUrl(view.url ?? "");
        setUsername(view.username ?? "");
        setHasPassword(view.hasPassword ?? false);
        setPassword("");
        setFolder(view.folder ?? "");
        setIntervalDays(view.intervalDays ?? 1);
        setRetainCount(view.retainCount ?? 5);
        setStatus(view);
    }, []);

    useEffect(() => {
        apiClient.get<WebDavConfigView>("/api/user/webdav-backup")
            .then(applyView)
            .catch((error) => frontendLogger.error('[WebDavBackupSettings]', 'Failed to load config', { error }))
            .finally(() => setLoaded(true));
    }, [applyView]);

    const handleSave = async () => {
        setBusy("save");
        try {
            const view = await apiClient.put<WebDavConfigView, Record<string, unknown>>("/api/user/webdav-backup", {
                enabled, url, username, password: password || undefined, folder, intervalDays, retainCount,
            });
            applyView(view);
            toast.success(w.saved);
        } catch (error) {
            frontendLogger.error('[WebDavBackupSettings]', 'Failed to save config', { error });
            toast.error(w.saveFailed);
        } finally {
            setBusy(null);
        }
    };

    const handleTest = async () => {
        setBusy("test");
        try {
            const result = await apiClient.post<{ ok: boolean; code?: string }, Record<string, unknown>>(
                "/api/user/webdav-backup/test",
                { url, username, password: password || undefined, folder },
                { timeout: 60000 },
            );
            if (result.ok) {
                toast.success(w.testSuccess);
            } else {
                toast.error(`${w.testFailed}：${errorText(result.code, t)}`);
            }
        } catch (error) {
            frontendLogger.error('[WebDavBackupSettings]', 'Connection test failed', { error });
            toast.error(w.testFailed);
        } finally {
            setBusy(null);
        }
    };

    const handleRun = async () => {
        setBusy("run");
        try {
            const result = await apiClient.post<RunResult, Record<string, never>>(
                "/api/user/webdav-backup/run",
                {},
                { timeout: 300000 },
            );
            applyView(result.config);
            if (result.ok) {
                toast.success(w.runSuccess);
            } else {
                toast.error(`${w.runFailed}：${errorText(result.errorCode, t)}`);
            }
        } catch (error) {
            frontendLogger.error('[WebDavBackupSettings]', 'Manual backup failed', { error });
            toast.error(w.runFailed);
        } finally {
            setBusy(null);
        }
    };

    const formatTime = (iso: string) => new Date(iso).toLocaleString(language === "en" ? "en-US" : "zh-CN");
    const statusText = !status || (!status.lastSuccessAt && !status.lastAttemptAt)
        ? w.neverRun
        : status.lastStatus === "failed" && status.lastAttemptAt
            ? `${w.lastFailed.replace("{time}", formatTime(status.lastAttemptAt))}（${errorText(status.lastError ?? undefined, t)}）`
            : status.lastSuccessAt
                ? w.lastSuccess.replace("{time}", formatTime(status.lastSuccessAt))
                : w.neverRun;

    const inputClass = "bg-white/70 dark:bg-blue-950/60 border-blue-300 dark:border-blue-800";
    const buttonClass = "bg-blue-100 dark:bg-blue-900/40 hover:bg-blue-200 dark:hover:bg-blue-900/60 text-blue-900 dark:text-blue-200 border-blue-300 dark:border-blue-800";

    return (
        <div className="mt-4 pt-4 border-t border-blue-200 dark:border-blue-900">
            <div className="flex items-center justify-between gap-4 mb-2">
                <span className="text-sm text-blue-800 dark:text-blue-200 font-medium">{w.title}</span>
                <div className="flex items-center gap-2">
                    <Label htmlFor="webdav-enabled" className="text-xs text-blue-700 dark:text-blue-300">{w.enabled}</Label>
                    <Switch id="webdav-enabled" checked={enabled} onCheckedChange={setEnabled} disabled={!loaded} />
                </div>
            </div>
            <p className="text-xs text-blue-700 dark:text-blue-300 mb-1">{w.desc}</p>
            <p className="text-xs text-blue-700/80 dark:text-blue-300/80 mb-3">{w.standaloneHint}</p>

            <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="webdav-url" className="text-xs">{w.url}</Label>
                    <Input id="webdav-url" value={url} onChange={(e) => setUrl(e.target.value)} disabled={!loaded} className={inputClass} autoComplete="off" />
                </div>
                <div className="space-y-1">
                    <Label htmlFor="webdav-username" className="text-xs">{w.username}</Label>
                    <Input id="webdav-username" value={username} onChange={(e) => setUsername(e.target.value)} disabled={!loaded} placeholder={w.usernamePlaceholder} className={inputClass} autoComplete="username" />
                </div>
                <div className="space-y-1">
                    <Label htmlFor="webdav-password" className="text-xs">{w.password}</Label>
                    <Input
                        id="webdav-password"
                        type="password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        disabled={!loaded}
                        placeholder={hasPassword ? w.passwordSavedPlaceholder : w.passwordPlaceholder}
                        className={inputClass}
                        autoComplete="new-password"
                    />
                </div>
                <div className="space-y-1">
                    <Label htmlFor="webdav-folder" className="text-xs">{w.folder}</Label>
                    <Input id="webdav-folder" value={folder} onChange={(e) => setFolder(e.target.value)} disabled={!loaded} className={inputClass} autoComplete="off" />
                </div>
                <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                        <Label htmlFor="webdav-interval" className="text-xs">{w.interval}</Label>
                        <select
                            id="webdav-interval"
                            value={intervalDays}
                            onChange={(e) => setIntervalDays(Number(e.target.value))}
                            disabled={!loaded}
                            className={`h-9 w-full rounded-md border px-2 text-sm ${inputClass}`}
                        >
                            <option value={1}>{w.intervalDaily}</option>
                            <option value={7}>{w.intervalWeekly}</option>
                        </select>
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="webdav-retain" className="text-xs">{w.retainCount}</Label>
                        <Input
                            id="webdav-retain"
                            type="number"
                            min={1}
                            max={100}
                            value={retainCount}
                            onChange={(e) => setRetainCount(Math.min(100, Math.max(1, Number(e.target.value) || 1)))}
                            disabled={!loaded}
                            className={inputClass}
                        />
                    </div>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 mt-3">
                <Button variant="outline" size="sm" onClick={handleSave} disabled={!loaded || busy !== null} className={buttonClass}>
                    {busy === "save" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                    {w.save}
                </Button>
                <Button variant="outline" size="sm" onClick={handleTest} disabled={!loaded || busy !== null} className={buttonClass}>
                    {busy === "test" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <PlugZap className="mr-2 h-4 w-4" />}
                    {w.testConnection}
                </Button>
                <Button variant="outline" size="sm" onClick={handleRun} disabled={!loaded || busy !== null} className={buttonClass}>
                    {busy === "run" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <CloudUpload className="mr-2 h-4 w-4" />}
                    {w.runNow}
                </Button>
                <span className="text-xs text-blue-700 dark:text-blue-300">{statusText}</span>
            </div>
        </div>
    );
}
