import { Router } from "express";
import { verifyJWT } from "../../middlewares/auth/auth.middlewares.js";
import { requireAdmin } from "../../middlewares/auth/admin.middlewares.js";
import {
  listSchedules, saveSchedule, updateSchedule, deleteSchedule, generateAdmitCards,
  listAdmitCards, exportGeneratedAdmitCards, markAdmitCardDownloaded, exportRegions, deleteAdmitCard, bulkDeleteAdmitCards, getAllocationReport,
  getAdmitCardGenerationProgress, exportAdmitCardGenerationFailures
} from "../../controllers/portal/admitCard.controllers.js";

const router = Router();
router.use(verifyJWT, requireAdmin);
router.get("/schedules", listSchedules);
router.get("/allocation-report", getAllocationReport);
router.post("/schedules", saveSchedule);
router.patch("/schedules/:id", updateSchedule);
router.delete("/schedules/:id", deleteSchedule);
router.post("/generate", generateAdmitCards);
router.get("/generate-progress/:jobId", getAdmitCardGenerationProgress);
router.get("/generate-failures/:jobId", exportAdmitCardGenerationFailures);
router.get("/export", exportGeneratedAdmitCards);
router.get("/", listAdmitCards);
router.delete("/bulk", bulkDeleteAdmitCards);
router.delete("/:id", deleteAdmitCard);
router.patch("/:id/downloaded", markAdmitCardDownloaded);
router.get("/regions/export", exportRegions);
export default router;
