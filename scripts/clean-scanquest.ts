import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function cleanOrphanedScanQuests() {
  try {
    // Find ScanQuest records with scanId not in Scan table
    const orphanedByScan = await prisma.$queryRaw`
      DELETE FROM "ScanQuest"
      WHERE "scanId" NOT IN (SELECT "id" FROM "Scan")
    `;
    console.log("Cleaned orphaned by scan:", orphanedByScan);

    // Find ScanQuest records with projectId not in Project table
    const orphanedByProject = await prisma.$queryRaw`
      DELETE FROM "ScanQuest"
      WHERE "projectId" NOT IN (SELECT "id" FROM "Project")
    `;
    console.log("Cleaned orphaned by project:", orphanedByProject);

    // Find ScanQuest records with questId not in Quest table
    const orphanedByQuest = await prisma.$queryRaw`
      DELETE FROM "ScanQuest"
      WHERE "questId" NOT IN (SELECT "questId" FROM "Quest")
    `;
    console.log("Cleaned orphaned by quest:", orphanedByQuest);

    console.log("Cleanup complete");
  } catch (error) {
    console.error("Error:", error);
  } finally {
    await prisma.$disconnect();
  }
}

cleanOrphanedScanQuests();