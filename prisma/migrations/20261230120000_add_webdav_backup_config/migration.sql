-- WebDAV 自动备份配置（按用户隔离，应用密码加密保存，不进入备份导出）
CREATE TABLE "WebDavBackupConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "url" TEXT NOT NULL DEFAULT 'https://dav.jianguoyun.com/dav/',
    "username" TEXT NOT NULL DEFAULT '',
    "passwordEncrypted" TEXT,
    "folder" TEXT NOT NULL DEFAULT 'wrong-notebook-backup',
    "intervalDays" INTEGER NOT NULL DEFAULT 1,
    "retainCount" INTEGER NOT NULL DEFAULT 5,
    "lastAttemptAt" DATETIME,
    "lastSuccessAt" DATETIME,
    "lastStatus" TEXT,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WebDavBackupConfig_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "WebDavBackupConfig_userId_key" ON "WebDavBackupConfig"("userId");
CREATE INDEX "WebDavBackupConfig_enabled_idx" ON "WebDavBackupConfig"("enabled");
