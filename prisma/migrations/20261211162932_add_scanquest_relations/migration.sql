-- AddForeignKey
ALTER TABLE "ScanQuest" ADD CONSTRAINT "ScanQuest_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "Scan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScanQuest" ADD CONSTRAINT "ScanQuest_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScanQuest" ADD CONSTRAINT "ScanQuest_questId_fkey" FOREIGN KEY ("questId") REFERENCES "Quest"("questId") ON DELETE CASCADE ON UPDATE CASCADE;
