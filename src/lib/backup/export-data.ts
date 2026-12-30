/**
 * 备份数据导出：组装备份来源并流式序列化为与手动导出同格式的 JSON。
 * 手动导出（/api/export）与 WebDAV 自动备份共用，避免两处格式漂移。
 */

import "server-only";

import { createGzip } from "node:zlib";
import { createHash } from "node:crypto";
import type { Prisma, User } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createLogger } from "@/lib/logger";
import { normalizeFigureAlign, normalizeFigureScale } from "@/lib/figure-scale";
import { normalizeCustomAnswerSpacePx } from "@/lib/exam/exam-answer-space";
import { normalizeExamScore } from "@/lib/exam/exam-score";
import { resolveImageToDataUrl } from "@/lib/media/persist";
import { getMediaStorage } from "@/lib/media/storage";
import {
    formatMediaRef,
    isDataUrl,
    isMediaRef,
    MIME_TO_EXT,
    normalizeAllowedMimeType,
    parseDataUrl,
} from "@/lib/media/refs";
import { exportSpeeches } from "@/lib/tts/speech-cache";
import type { AnimationNarrationSource } from "@/lib/tts/speech-cache";
import { sortTagsByParent } from "@/lib/tags/tag-hierarchy";
import { collectExtensions } from "@/lib/backup-extensions";
import { BACKUP_VERSION } from "@/lib/backup/format";
import type { BackupFile } from "@/lib/backup/format";
import { rowsBucket } from "@/lib/telemetry/schema";
import { recordEvent } from "@/lib/telemetry/server";

const logger = createLogger('backup:export-data');

/** 逐批读取的条数：错题带原图、练习带生成题，千级数据时不一次性载入内存 */
const EXPORT_ERROR_ITEM_BATCH_SIZE = 200;
const EXPORT_REVIEW_SCHEDULE_BATCH_SIZE = 500;
const EXPORT_PRACTICE_RECORD_BATCH_SIZE = 200;
const EXPORT_PRACTICE_QUESTION_BATCH_SIZE = 200;
/** 试卷带整页作答照片与切图，单条体积大，批次更小 */
const EXPORT_EXAM_PAPER_BATCH_SIZE = 20;
const EXPORT_QUESTION_BANK_BATCH_SIZE = 10;

/** 按 id 游标分批读取，顺序稳定且不依赖 OFFSET */
async function* paginate<T extends { id: string }>(
    load: (cursor: string | undefined) => Promise<T[]>,
    size: number,
): AsyncGenerator<T[]> {
    let cursor: string | undefined;
    for (;;) {
        const batch = await load(cursor);
        if (batch.length > 0) yield batch;
        if (batch.length < size) return;
        cursor = batch[batch.length - 1].id;
    }
}

export interface BackupStreamSource {
    exportAll: boolean;
    userId: string;
    includeMedia: boolean;
    mediaFiles?: Map<string, Uint8Array>;
    user: BackupFile['user'];
    subjects: unknown[];
    notebookShares: unknown[];
    systemTags: unknown[];
    customTags: unknown[];
    paperGroups: unknown[];
    customQuestionTypes: unknown[];
    extensions: unknown;
}

async function resolveExportImage(
    value: string | null | undefined,
    includeMedia: boolean,
    mediaFiles?: Map<string, Uint8Array>,
): Promise<string | null> {
    if (!value) return null;
    if (!includeMedia) return null;
    if (mediaFiles) {
        if (isMediaRef(value)) {
            if (!mediaFiles.has(value)) {
                const stored = await getMediaStorage().get(value);
                if (stored) {
                    mediaFiles.set(value, new Uint8Array(stored.buffer));
                }
            }
            return value;
        }
        if (isDataUrl(value)) {
            const parsed = parseDataUrl(value);
            const normalizedMime = parsed ? normalizeAllowedMimeType(parsed.mimeType) : null;
            if (parsed && normalizedMime) {
                const buf = Buffer.from(parsed.base64, "base64");
                const hash = createHash("sha256").update(buf).digest("hex");
                const ref = formatMediaRef(hash, MIME_TO_EXT[normalizedMime]);
                if (!mediaFiles.has(ref)) {
                    mediaFiles.set(ref, new Uint8Array(buf));
                }
                return ref;
            }
        }
        return value;
    }
    return resolveImageToDataUrl(value);
}

/**
 * 流式写出备份 JSON：每批序列化后立即交给压缩流，避免整份数据在内存中多次膨胀；
 * 大字段表（错题、练习、试卷、题库）按 id 游标分批读取。
 */
export async function* streamBackupData(source: BackupStreamSource): AsyncGenerator<string> {
    const { exportAll, userId, includeMedia, mediaFiles } = source;
    const userFilter = exportAll ? {} : { userId };
    // 个人备份包含自有错题本中的全部题目（成员录入的题 userId 不同，仍归属该错题本）；
    // 无错题本的历史题目才按创建者归属，被移除的共享成员不得带走所有者错题本中的题目
    const errorItemWhere: Prisma.ErrorItemWhereInput = exportAll
        ? {}
        : { OR: [{ userId, subjectId: null }, { subject: { userId } }] };
    const counts = {
        subjects: source.subjects.length,
        notebookShares: source.notebookShares.length,
        systemTags: source.systemTags.length,
        customTags: source.customTags.length,
        errorItems: 0,
        reviewSchedules: 0,
        practiceRecords: 0,
        practiceQuestions: 0,
        examPapers: 0,
        paperGroups: source.paperGroups.length,
        customQuestionTypes: source.customQuestionTypes.length,
        questionBanks: 0,
    };
    const animations: AnimationNarrationSource[] = [];

    yield `{"version":${JSON.stringify(BACKUP_VERSION)}`;
    yield `,"exportedAt":${JSON.stringify(new Date().toISOString())}`;
    yield `,"scope":${JSON.stringify(exportAll ? 'all' : 'user')}`;
    yield `,"user":${JSON.stringify(source.user)}`;

    yield `,"subjects":${JSON.stringify(source.subjects)}`;
    yield `,"notebookShares":${JSON.stringify(source.notebookShares)}`;
    yield `,"systemTags":${JSON.stringify(source.systemTags)}`;
    yield `,"customTags":${JSON.stringify(source.customTags)}`;

    yield `,"errorItems":[`;
    let first = true;
    for await (const batch of paginate((cursor) => prisma.errorItem.findMany({
        where: errorItemWhere,
        include: { tags: true },
        orderBy: { id: 'asc' },
        take: EXPORT_ERROR_ITEM_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }), EXPORT_ERROR_ITEM_BATCH_SIZE)) {
        for (const item of batch) {
            if (item.svgAnimation) animations.push({ language: 'zh', svg: item.svgAnimation });
            if (item.svgAnimationEn) animations.push({ language: 'en', svg: item.svgAnimationEn });
            const [resolvedOriginal, resolvedFigure, resolvedFigureUpload] = await Promise.all([
                resolveExportImage(item.originalImageUrl, includeMedia, mediaFiles),
                resolveExportImage(item.figureImage, includeMedia, mediaFiles),
                resolveExportImage(item.figureUploadImage, includeMedia, mediaFiles),
            ]);
            const mapped = {
                ...item,
                originalImageUrl: resolvedOriginal ?? '',
                figureImage: resolvedFigure,
                figureUploadImage: resolvedFigureUpload,
                figureScale: normalizeFigureScale(item.figureScale),
                figureAlign: normalizeFigureAlign(item.figureAlign),
                answerSpacePx: normalizeCustomAnswerSpacePx(item.answerSpacePx),
            };
            yield `${first ? '' : ','}${JSON.stringify(mapped)}`;
            first = false;
        }
        counts.errorItems += batch.length;
    }
    yield `]`;

    yield `,"reviewSchedules":[`;
    first = true;
    for await (const batch of paginate((cursor) => prisma.reviewSchedule.findMany({
        where: { errorItem: errorItemWhere },
        orderBy: { id: 'asc' },
        take: EXPORT_REVIEW_SCHEDULE_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }), EXPORT_REVIEW_SCHEDULE_BATCH_SIZE)) {
        for (const row of batch) {
            yield `${first ? '' : ','}${JSON.stringify(row)}`;
            first = false;
        }
        counts.reviewSchedules += batch.length;
    }
    yield `]`;

    yield `,"practiceRecords":[`;
    first = true;
    for await (const batch of paginate((cursor) => prisma.practiceRecord.findMany({
        where: userFilter,
        orderBy: { id: 'asc' },
        take: EXPORT_PRACTICE_RECORD_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }), EXPORT_PRACTICE_RECORD_BATCH_SIZE)) {
        for (const row of batch) {
            const resolvedOriginal = await resolveExportImage(row.originalImageUrl, includeMedia, mediaFiles);
            yield `${first ? '' : ','}${JSON.stringify({ ...row, originalImageUrl: resolvedOriginal })}`;
            first = false;
        }
        counts.practiceRecords += batch.length;
    }
    yield `]`;

    yield `,"practiceQuestions":[`;
    first = true;
    for await (const batch of paginate((cursor) => prisma.practiceQuestion.findMany({
        where: userFilter,
        orderBy: { id: 'asc' },
        take: EXPORT_PRACTICE_QUESTION_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }), EXPORT_PRACTICE_QUESTION_BATCH_SIZE)) {
        for (const row of batch) {
            yield `${first ? '' : ','}${JSON.stringify(row)}`;
            first = false;
        }
        counts.practiceQuestions += batch.length;
    }
    yield `]`;

    yield `,"examPapers":[`;
    first = true;
    for await (const batch of paginate((cursor) => prisma.examPaper.findMany({
        where: userFilter,
        include: {
            questions: { orderBy: { order: 'asc' } },
            answerSheets: {
                orderBy: { page: 'asc' },
                include: { crops: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
            },
        },
        orderBy: { id: 'asc' },
        take: EXPORT_EXAM_PAPER_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }), EXPORT_EXAM_PAPER_BATCH_SIZE)) {
        for (const paper of batch) {
            const mappedQuestions = await Promise.all(paper.questions.map(async (question) => ({
                ...question,
                figureImage: await resolveExportImage(question.figureImage, includeMedia, mediaFiles),
                figureUploadImage: await resolveExportImage(question.figureUploadImage, includeMedia, mediaFiles),
                figureScale: normalizeFigureScale(question.figureScale),
                figureAlign: normalizeFigureAlign(question.figureAlign),
                answerSpacePx: normalizeCustomAnswerSpacePx(question.answerSpacePx),
                score: normalizeExamScore(question.score ?? null),
            })));
            const mappedAnswerSheets = await Promise.all(paper.answerSheets.map(async ({ userId: _sheetUserId, paperId: _sheetPaperId, crops, ...sheet }) => ({
                ...sheet,
                image: (await resolveExportImage(sheet.image, includeMedia, mediaFiles)) ?? (includeMedia ? sheet.image : ''),
                crops: await Promise.all(crops.map(async ({ sheetId: _cropSheetId, ...crop }) => ({
                    ...crop,
                    image: (await resolveExportImage(crop.image, includeMedia, mediaFiles)) ?? (includeMedia ? crop.image : ''),
                }))),
            })));
            const mapped = {
                ...paper,
                questions: mappedQuestions,
                answerSheets: mappedAnswerSheets,
            };
            yield `${first ? '' : ','}${JSON.stringify(mapped)}`;
            first = false;
        }
        counts.examPapers += batch.length;
    }
    yield `]`;

    yield `,"paperGroups":${JSON.stringify(source.paperGroups)}`;
    yield `,"customQuestionTypes":${JSON.stringify(source.customQuestionTypes)}`;

    yield `,"questionBanks":[`;
    if (exportAll) {
        first = true;
        for await (const batch of paginate((cursor) => prisma.questionBank.findMany({
            include: { questions: { orderBy: { createdAt: 'asc' } } },
            orderBy: { id: 'asc' },
            take: EXPORT_QUESTION_BANK_BATCH_SIZE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        }), EXPORT_QUESTION_BANK_BATCH_SIZE)) {
            for (const bank of batch) {
                yield `${first ? '' : ','}${JSON.stringify(bank)}`;
                first = false;
            }
            counts.questionBanks += batch.length;
        }
    }
    yield `]`;

    // 云端语音只与动画讲解文字关联，导入后无需重新合成
    const ttsSpeeches = await exportSpeeches(animations);
    yield `,"ttsSpeeches":${JSON.stringify(ttsSpeeches)}`;

    // 待校对任务与未完成批次不再进入备份（第 13 版）：它们带整页图片，只在原设备继续处理
    yield `,"importTasks":[]`;
    yield `,"importBatches":[]`;
    yield `,"extensions":${JSON.stringify(source.extensions)}`;
    yield `}`;

    logger.info({
        userId,
        scope: exportAll ? 'all' : 'user',
        subjectsCount: counts.subjects,
        notebookSharesCount: counts.notebookShares,
        systemTagsCount: counts.systemTags,
        customTagsCount: counts.customTags,
        errorItemsCount: counts.errorItems,
        reviewSchedulesCount: counts.reviewSchedules,
        practiceRecordsCount: counts.practiceRecords,
        practiceQuestionsCount: counts.practiceQuestions,
        examPapersCount: counts.examPapers,
        importTasksCount: 0,
        importBatchesCount: 0,
        ttsSpeechesCount: ttsSpeeches.length,
        questionBanksCount: counts.questionBanks,
        customQuestionTypesCount: counts.customQuestionTypes,
    }, 'Data export completed');
    void recordEvent("data_exported", { scope: exportAll ? "all" : "user", rows: rowsBucket(counts.errorItems) });
}


/**
 * 组装备份来源：exportAll 为管理员导出全部用户；否则只导出该用户自己的数据。
 * sessionUserId 用于判断管理员本人视角开关是否随备份带走（仅本人导出时）。
 */
export async function createBackupSource(options: {
    user: User;
    exportAll: boolean;
    includeMedia: boolean;
    mediaFiles?: Map<string, Uint8Array>;
    sessionUserId?: string;
}): Promise<BackupStreamSource> {
    const { user, exportAll, includeMedia, mediaFiles, sessionUserId } = options;
    const userFilter = exportAll ? {} : { userId: user.id };

    const subjects = await prisma.subject.findMany({ where: userFilter });

    // 共享关系随所有者备份导出：记录成员邮箱与角色，导入时按邮箱重建（version 27）
    const notebookShares = await prisma.notebookShare.findMany({
        where: exportAll ? {} : { subject: { userId: user.id } },
        select: {
            id: true,
            subjectId: true,
            role: true,
            status: true,
            createdAt: true,
            updatedAt: true,
            member: { select: { email: true, name: true } },
            invitedBy: { select: { email: true } },
        },
    });

    // 系统标签按 tagSet 分组导出，避免不同体系的系统标签混淆
    const systemTags = await prisma.knowledgeTag.findMany({ where: { isSystem: true } });
    const customTags = await prisma.knowledgeTag.findMany({
        where: { ...userFilter, isSystem: false },
    });
    const paperGroups = await prisma.paperGroup.findMany({ where: userFilter });
    // 自定义题型按用户隔离；备份后错题的 questionType key 才能在导入端还原名称
    const customQuestionTypes = await prisma.customQuestionType.findMany({ where: userFilter });
    // fork 项目注册的扩展数据（上游为空对象），导出文件版本 7 起携带
    const extensions = await collectExtensions({ userIds: exportAll ? null : [user.id] });

    return {
        exportAll,
        userId: user.id,
        includeMedia,
        mediaFiles,
        user: {
            id: user.id,
            email: user.email,
            name: user.name,
            educationStage: user.educationStage,
            enrollmentYear: user.enrollmentYear,
            gradeRecognitionMode: user.gradeRecognitionMode,
            fixedGradeSemester: user.fixedGradeSemester,
            role: user.role,
            confirmBeforeImport: user.confirmBeforeImport,
            questionDuplicateThreshold: user.questionDuplicateThreshold,
            masteryThreshold: user.masteryThreshold,
            enableGeogebra: user.enableGeogebra,
            enableSvgAnimation: user.enableSvgAnimation,
            themePreference: user.themePreference,
            mobileNavFourth: user.mobileNavFourth,
            adminOwnNotebookEnabled: user.role === 'admin' && user.id === sessionUserId ? user.adminOwnNotebookEnabled : undefined,
        },
        subjects,
        notebookShares: notebookShares.map((share) => ({
            id: share.id,
            subjectId: share.subjectId,
            memberEmail: share.member.email,
            memberName: share.member.name,
            invitedByEmail: share.invitedBy.email,
            role: share.role,
            status: share.status,
            createdAt: share.createdAt,
            updatedAt: share.updatedAt,
        })),
        systemTags: sortTagsByParent(systemTags),
        customTags: sortTagsByParent(customTags),
        paperGroups,
        customQuestionTypes,
        extensions,
    };
}

/** 生成某位用户的完整备份文件（gzip 压缩的 JSON，与手动导出同格式），供 WebDAV 自动备份上传 */
export async function collectUserBackupGzip(user: User): Promise<Buffer> {
    const source = await createBackupSource({ user, exportAll: false, includeMedia: true });
    const gzip = createGzip();
    const chunks: Buffer[] = [];
    gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<void>((resolve, reject) => {
        gzip.on('end', resolve);
        gzip.on('error', reject);
    });
    for await (const chunk of streamBackupData(source)) {
        if (!gzip.write(Buffer.from(chunk, 'utf8'))) {
            await new Promise<void>((resolve) => gzip.once('drain', resolve));
        }
    }
    gzip.end();
    await done;
    return Buffer.concat(chunks);
}
