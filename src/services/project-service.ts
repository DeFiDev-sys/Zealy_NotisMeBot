import { prisma } from "../database/prisma";
import { ParsedZealyUrl, ProjectWithStats } from "../types";
import { parseZealyUrl } from "../utils/zealy-url";
import { createLogger } from "../utils/logger";

const logger = createLogger("project-service");

export interface CreateProjectInput {
  url: string;
  scanIntervalSeconds?: number;
  notifyOnInitialScan?: boolean;
}

export interface ProjectService {
  create(input: CreateProjectInput): Promise<ProjectWithStats>;
  findAll(): Promise<ProjectWithStats[]>;
  findById(id: string): Promise<ProjectWithStats | null>;
  findBySlug(slug: string): Promise<ProjectWithStats | null>;
  update(id: string, data: Partial<CreateProjectInput>): Promise<ProjectWithStats>;
  toggleActive(id: string, isActive: boolean): Promise<ProjectWithStats>;
  delete(id: string): Promise<void>;
  updateLastChecked(id: string): Promise<void>;
  updateLastScanStarted(id: string, date: Date): Promise<void>;
  setEffectiveInterval(id: string, seconds: number | null): Promise<void>;
  incrementCleanScans(id: string): Promise<void>;
  resetCleanScans(id: string): Promise<void>;
}

async function enrichWithStats(project: {
  id: string;
  url: string;
  projectSlug: string;
  projectName: string;
  isActive: boolean;
  scanIntervalMinutes: number;
  scanIntervalSeconds: number;
  notifyOnInitialScan: boolean;
  lastCheckedAt: Date | null;
  lastScanStartedAt: Date | null;
  effectiveIntervalSec: number | null;
  consecutiveCleanScans: number;
  lastCompletedScanAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): Promise<ProjectWithStats> {
  const [questCount, lastScan] = await Promise.all([
    prisma.quest.count({ where: { projectId: project.id } }),
    prisma.scan.findFirst({
      where: { projectId: project.id },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true, completedAt: true },
    }),
  ]);

  const scanTime = lastScan?.completedAt ?? lastScan?.startedAt ?? null;
  const lastScanAt = (scanTime && project.lastCheckedAt)
    ? (scanTime > project.lastCheckedAt ? scanTime : project.lastCheckedAt)
    : (scanTime ?? project.lastCheckedAt);

  return {
    ...project,
    questCount,
    lastScanAt,
    lastCompletedScanAt: project.lastCompletedScanAt,
  };
}

export const projectService: ProjectService = {
  async create(input: CreateProjectInput) {
    const parsed = parseZealyUrl(input.url);
    if (!parsed) {
      throw new Error("Invalid Zealy URL format");
    }

    const existing = await prisma.project.findUnique({
      where: { projectSlug: parsed.projectSlug },
    });

    if (existing) {
      throw new Error(`Project ${parsed.projectName} already exists`);
    }

    const intervalSec = input.scanIntervalSeconds ?? 300;
    const project = await prisma.project.create({
      data: {
        url: parsed.url,
        projectSlug: parsed.projectSlug,
        projectName: parsed.projectName,
        scanIntervalMinutes: Math.round(intervalSec / 60),
        scanIntervalSeconds: intervalSec,
        notifyOnInitialScan: input.notifyOnInitialScan ?? false,
      },
    });

    logger.info({ projectId: project.id, projectSlug: project.projectSlug }, "Project created");
    return enrichWithStats(project);
  },

  async findAll() {
    const projects = await prisma.project.findMany({
      where: { isActive: true },
      orderBy: { createdAt: "desc" },
    });

    return Promise.all(projects.map((p) => enrichWithStats(p)));
  },

  async findById(id: string) {
    const project = await prisma.project.findUnique({ where: { id } });
    return project ? enrichWithStats(project) : null;
  },

  async findBySlug(slug: string) {
    const project = await prisma.project.findUnique({ where: { projectSlug: slug } });
    return project ? enrichWithStats(project) : null;
  },

  async update(id: string, data: Partial<CreateProjectInput>) {
    let updateData: Record<string, unknown> = { ...data };

    if (data.url) {
      const parsed = parseZealyUrl(data.url);
      if (!parsed) {
        throw new Error("Invalid Zealy URL format");
      }
      updateData = {
        ...updateData,
        url: parsed.url,
        projectSlug: parsed.projectSlug,
        projectName: parsed.projectName,
      };
    }

    if (data.scanIntervalSeconds) {
      updateData.scanIntervalSeconds = data.scanIntervalSeconds;
      updateData.scanIntervalMinutes = Math.round(data.scanIntervalSeconds / 60);
    }

    const project = await prisma.project.update({
      where: { id },
      data: updateData,
    });

    logger.info({ projectId: id }, "Project updated");
    return enrichWithStats(project);
  },

  async toggleActive(id: string, isActive: boolean) {
    const project = await prisma.project.update({
      where: { id },
      data: { isActive },
    });

    logger.info({ projectId: id, isActive }, "Project active status toggled");
    return enrichWithStats(project);
  },

  async delete(id: string) {
    await prisma.project.delete({ where: { id } });
    logger.info({ projectId: id }, "Project deleted");
  },

  async updateLastChecked(id: string) {
    await prisma.project.update({
      where: { id },
      data: { lastCheckedAt: new Date() },
    });
  },

  async updateLastScanStarted(id: string, date: Date) {
    await prisma.project.update({
      where: { id },
      data: { lastScanStartedAt: date },
    });
  },

  async setEffectiveInterval(id: string, seconds: number | null) {
    await prisma.project.update({
      where: { id },
      data: { effectiveIntervalSec: seconds },
    });
  },

  async incrementCleanScans(id: string) {
    await prisma.project.update({
      where: { id },
      data: { consecutiveCleanScans: { increment: 1 } },
    });
  },

  async resetCleanScans(id: string) {
    await prisma.project.update({
      where: { id },
      data: { consecutiveCleanScans: 0 },
    });
  },
};

export function validateAndParseUrl(url: string): ParsedZealyUrl {
  const parsed = parseZealyUrl(url);
  if (!parsed) {
    throw new Error("Invalid Zealy URL. Expected format: https://zealy.io/cw/{project-slug}/questboard/");
  }
  return parsed;
}