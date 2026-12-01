import { prisma } from "../database/prisma";
import { createLogger } from "../utils/logger";
import { env } from "../config/env";

const logger = createLogger("owner-service");

export interface OwnerService {
  upsert(chatId: string, username?: string, firstName?: string): Promise<void>;
  find(): Promise<{ chatId: string; username?: string; firstName?: string } | null>;
  listAll(): Promise<Array<{ chatId: string; username?: string; firstName?: string }>>;
  updateChatId(oldChatId: string, newChatId: string): Promise<void>;
  isOwner(chatId: string): boolean;
}

export const ownerService: OwnerService = {
  async upsert(chatId: string, username?: string, firstName?: string) {
    await prisma.telegramOwner.upsert({
      where: { chatId },
      update: { username, firstName, updatedAt: new Date() },
      create: { chatId, username, firstName },
    });
    logger.info({ chatId, username, firstName }, "Owner registered/updated");
  },

  async find() {
    const owner = await prisma.telegramOwner.findFirst();
    return owner ? { chatId: owner.chatId, username: owner.username ?? undefined, firstName: owner.firstName ?? undefined } : null;
  },

  async listAll() {
    const owners = await prisma.telegramOwner.findMany({
      orderBy: { createdAt: "asc" },
    });
    return owners.map(o => ({ chatId: o.chatId, username: o.username ?? undefined, firstName: o.firstName ?? undefined }));
  },

  async updateChatId(oldChatId: string, newChatId: string) {
    await prisma.telegramOwner.update({
      where: { chatId: oldChatId },
      data: { chatId: newChatId, updatedAt: new Date() },
    });
    logger.info({ oldChatId, newChatId }, "Telegram chat ID migrated");
  },

  isOwner(chatId: string): boolean {
    if (!env.OWNER_TELEGRAM_CHAT_ID) return false;
    return chatId === env.OWNER_TELEGRAM_CHAT_ID;
  },
};