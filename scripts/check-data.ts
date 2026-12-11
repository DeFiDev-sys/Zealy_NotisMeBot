import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function checkData() {
  try {
    // Find ScanQuest with the problematic scanId from the error
    const problematic = await prisma.scanQuest.findFirst({
      where: { scanId: 'cmxj1m8gu00ektxmuxrqj1r9q' }
    });
    console.log("Problematic:", problematic);

    // Check all scan IDs in ScanQuest
    const allScanIds = await prisma.scanQuest.findMany({
      select: { scanId: true },
      distinct: ['scanId']
    });
    console.log("All unique scanIds in ScanQuest:", allScanIds.map(x => x.scanId));

    // Check all scans
    const scans = await prisma.scan.findMany();
    console.log("All scans:", scans.map(x => x.id));

    // Find orphans
    for (const scanId of allScanIds.map(x => x.scanId)) {
      const scan = await prisma.scan.findUnique({ where: { id: scanId } });
      if (!scan) {
        console.log("ORPHAN scanId in ScanQuest:", scanId);
      }
    }
  } catch (error) {
    console.error("Error:", error);
  } finally {
    await prisma.$disconnect();
  }
}

checkData();