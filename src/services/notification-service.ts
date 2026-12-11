import { prisma } from "../database/prisma";
import { NormalizedQuest, NotificationStatus } from "../types";
import { createLogger } from "../utils/logger";
import { env } from "../config/env";
import { ownerService } from "./owner-service";
import { telegraf } from "../bot/bot";

const logger = createLogger("notification-service");

const MAX_NOTIFICATION_LOGS_PER_PROJECT = 50;

export interface BroadcastResult {
  sent: number;
  failed: number;
  details: Array<{ chatId: string; status: string; errorMessage?: string }>;
}

export interface NotificationService {
  sendNewQuestsNotification(
    chatId: string,
    projectName: string,
    projectSlug: string,
    quests: NormalizedQuest[]
  ): Promise<void>;
  sendReappearedQuestsNotification(
    chatId: string,
    projectName: string,
    projectSlug: string,
    quests: NormalizedQuest[]
  ): Promise<void>;
  sendAdminMessage(text: string): Promise<void>;
  broadcastNewQuests(projectName: string, projectSlug: string, quests: NormalizedQuest[]): Promise<BroadcastResult>;
  sendCycleSummaryNotification(chatId: string, message: string): Promise<void>;
  logNotification(
    projectId: string,
    message: string,
    status: NotificationStatus,
    errorMessage?: string
  ): Promise<void>;
}

function escapeDynamicText(text: string): string {
  return text
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">")
    .replace(/"/g, "")
    .replace(/'/g, "'");
}

function formatQuestMessage(projectName: string, quests: NormalizedQuest[]): string {
  const lines = [
    "🚨 <b>NEW ZEALY QUESTS DETECTED</b>",
    "",
    `🏗 <b>Project:</b> ${escapeDynamicText(projectName)}`,
    "━━━━━━━━━━━━━━━━━━━━━━━━━",
  ];

  for (const quest of quests) {
    lines.push(`📌 ${escapeDynamicText(quest.questName)}`);
    if (quest.reward) {
      lines.push(`💎 Reward: ${escapeDynamicText(quest.reward)}`);
    }
    lines.push(`🔗 <a href="${escapeDynamicText(quest.questUrl)}">Open Quest</a>`);
    lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━━");
  }

  lines.push("", `🎯 <b>${quests.length} New Task${quests.length > 1 ? "s" : ""} Available</b>`);

  return lines.join("\n");
}

function formatReappearedQuestMessage(projectName: string, quests: NormalizedQuest[]): string {
  const lines = [
    "🔄 <b>QUESTS REAPPEARED</b>",
    "",
    `🏗 <b>Project:</b> ${escapeDynamicText(projectName)}`,
    "━━━━━━━━━━━━━━━━━━━━━━━━━",
  ];

  for (const quest of quests) {
    lines.push(`📌 ${escapeDynamicText(quest.questName)}`);
    if (quest.reward) {
      lines.push(`💎 Reward: ${escapeDynamicText(quest.reward)}`);
    }
    lines.push(`🔗 <a href="${escapeDynamicText(quest.questUrl)}">Open Quest</a>`);
    lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━━");
  }

  lines.push("", `🔄 <b>${quests.length} Quest${quests.length > 1 ? "s" : ""} Reappeared After Being Missing</b>`);

  return lines.join("\n");
}

function createInlineKeyboard(quests: NormalizedQuest[]): { inline_keyboard: any[] } {
  const buttons = quests.map(quest => [
    { text: "🚀 Open Quest", url: quest.questUrl },
  ]);
  return { inline_keyboard: buttons };
}

async function sendToChat(chatId: string, message: string): Promise<{ status: string; errorMessage?: string }> {
  try {
    await telegraf.telegram.sendMessage(chatId, message, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
    return { status: "sent" };
  } catch (error: any) {
    const errMsg = error?.message || String(error);

    if (errMsg?.includes("429")) {
      const retryAfter = error?.parameters?.retry_after;
      if (retryAfter && typeof retryAfter === "number") {
        let retried = false;
        for (let i = 0; i < 3; i++) {
          await new Promise(r => setTimeout(r, retryAfter * 1000));
          try {
            await telegraf.telegram.sendMessage(chatId, message, {
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true },
            });
            return { status: "sent" };
          } catch (retryError: any) {
            if (i >= 2) return { status: "retry_exhausted", errorMessage: retryError?.message || "rate limit" };
            continue;
          }
        }
        return { status: "rate_handled", errorMessage: errMsg };
      }
      return { status: "rate_handled", errorMessage: errMsg };
    }

    if (errMsg?.includes("403")) {
      return { status: "blocked", errorMessage: errMsg };
    }

    if (errMsg?.includes("400") && errMsg?.includes("chat not found")) {
      logger.warn({ chatId, error: errMsg }, "Chat not found - skipping");
      return { status: "not_found", errorMessage: errMsg };
    }

    if (errMsg?.includes("migrate_to_chat_id")) {
      const match = errMsg.match(/migrate_to_chat_id (\d+)/);
      if (match) {
        const newChatId = match[1];
        try {
          await ownerService.updateChatId(chatId, newChatId);
          await telegraf.telegram.sendMessage(newChatId, message, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
          return { status: "sent", errorMessage: undefined };
        } catch (e) {
          logger.warn({ oldChatId: chatId, newChatId, error: e }, "Failed to migrate chat");
          return { status: "migrate_failed", errorMessage: errMsg + " (old:" + chatId + ")" };
        }
      }
    }

    if (errMsg?.includes("5") || errMsg?.includes("ECONN") || errMsg?.includes("ETIME")) {
      for (let i = 0; i < 2; i++) {
        await new Promise(r => setTimeout(r, 1000 * (i + 1)));
        try {
          await telegraf.telegram.sendMessage(chatId, message, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
          return { status: "sent" };
        } catch {
          continue;
        }
      }
      return { status: "network_failed", errorMessage: errMsg };
    }

    return { status: "failed", errorMessage: errMsg };
  }
}

async function broadcastNewQuests(
  projectName: string,
  projectSlug: string,
  quests: NormalizedQuest[]
): Promise<BroadcastResult> {
  const chats = await ownerService.listAll();
  if (chats.length === 0) {
    return { sent: 0, failed: 0, details: [] };
  }

  const message = formatQuestMessage(projectName, quests);
  const details: Array<{ chatId: string; status: string; errorMessage?: string }> = [];
  let sent = 0;
  let failed = 0;

  const concurrencyLimit = 3;
  let running = 0;
  const tasks: Array<Promise<void>> = [];

  for (const chat of chats) {
    while (running >= concurrencyLimit) {
      await new Promise(r => setTimeout(r, 100));
    }

    running++;
    tasks.push(
      (async () => {
        try {
          const result = await sendToChat(chat.chatId, message);
          if (result.status === "sent") {
            sent++;
          } else {
            failed++;
          }
          details.push({
            chatId: chat.chatId,
            status: result.status,
            errorMessage: result.errorMessage,
          });
        } finally {
          running--;
        }
      })()
    );
  }

  await Promise.all(tasks);

  return { sent, failed, details };
}

async function sendAdminMessage(text: string): Promise<void> {
  const ownerChatId = env.OWNER_TELEGRAM_CHAT_ID;

  if (ownerChatId) {
    try {
      await telegraf.telegram.sendMessage(ownerChatId, text, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
      logger.info({ chatId: ownerChatId }, "Admin message sent");
    } catch (error) {
      logger.error({ error, chatId: ownerChatId }, "Failed to send admin message");
      const allChats = await ownerService.listAll();
      for (const chat of allChats) {
        try {
          await telegraf.telegram.sendMessage(chat.chatId, text, {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
          });
        } catch (e) {
          logger.warn({ chatId: chat.chatId }, "Failed to send admin message to chat");
        }
      }
    }
  } else {
    logger.warn({ message: "OWNER_TELEGRAM_CHAT_ID unset, sending to all chats" });
    const allChats = await ownerService.listAll();
    for (const chat of allChats) {
      try {
        await telegraf.telegram.sendMessage(chat.chatId, text, {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        });
      } catch (e) {
        logger.warn({ chatId: chat.chatId }, "Failed to send admin message to chat");
      }
    }
  }
}

export const notificationService: NotificationService = {
  async sendNewQuestsNotification(
    chatId: string,
    projectName: string,
    projectSlug: string,
    quests: NormalizedQuest[]
  ): Promise<void> {
    try {
      const message = formatQuestMessage(projectName, quests);
      const keyboard = createInlineKeyboard(quests);

      await telegraf.telegram.sendMessage(chatId, message, {
        parse_mode: "HTML",
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      });

      logger.info({ chatId, projectName, questCount: quests.length }, "Notification sent");
    } catch (error) {
      logger.error({ error, chatId, projectName }, "Failed to send notification");
      throw error;
    }
  },

  async sendReappearedQuestsNotification(
    chatId: string,
    projectName: string,
    projectSlug: string,
    quests: NormalizedQuest[]
  ): Promise<void> {
    try {
      const message = formatReappearedQuestMessage(projectName, quests);
      const keyboard = createInlineKeyboard(quests);

      await telegraf.telegram.sendMessage(chatId, message, {
        parse_mode: "HTML",
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      });

      logger.info({ chatId, projectName, questCount: quests.length }, "Reappeared quests notification sent");
    } catch (error) {
      logger.error({ error, chatId, projectName }, "Failed to send reappeared quests notification");
      throw error;
    }
  },

  async sendAdminMessage(text: string): Promise<void> {
    await sendAdminMessage(text);
  },

  async broadcastNewQuests(projectName: string, projectSlug: string, quests: NormalizedQuest[]): Promise<BroadcastResult> {
    return broadcastNewQuests(projectName, projectSlug, quests);
  },

  async sendCycleSummaryNotification(chatId: string, message: string): Promise<void> {
    const cleanMessage = message
      .replace(/&/g, "&")
      .replace(/</g, "<")
      .replace(/>/g, ">")
      .replace(/<b>/g, "<b>")
      .replace(/<\/b>/g, "<\/b>")
      .replace(/<i>/g, "<i>")
      .replace(/<\/i>/g, "<\/i>");

    try {
      await telegraf.telegram.sendMessage(chatId, cleanMessage, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      });
      logger.info({ chatId }, "Cycle summary sent (tags preserved)");
    } catch (error) {
      logger.error({ error, chatId }, "Failed to send cycle summary");
      throw error;
    }
  },

  async logNotification(
    projectId: string,
    message: string,
    status: NotificationStatus,
    errorMessage?: string
  ): Promise<void> {
    await prisma.notificationLog.create({
      data: {
        projectId,
        message,
        status,
        sentAt: status === "SENT" ? new Date() : null,
        errorMessage,
      },
    });

    try {
      const keepIds = await prisma.notificationLog.findMany({
        where: { projectId },
        orderBy: { createdAt: "desc" },
        take: MAX_NOTIFICATION_LOGS_PER_PROJECT,
        select: { id: true },
      });

      if (keepIds.length >= MAX_NOTIFICATION_LOGS_PER_PROJECT) {
        const idsToKeep = keepIds.map(r => r.id);
        await prisma.notificationLog.deleteMany({
          where: {
            projectId,
            id: { notIn: idsToKeep },
          },
        });
      }
    } catch (pruneError) {
      logger.warn({ error: pruneError, projectId }, "Failed to prune notification logs");
    }
  }
};