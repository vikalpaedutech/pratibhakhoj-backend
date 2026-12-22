import { Router } from "express";
import { verifyJWT } from "../../middlewares/auth/auth.middlewares.js";
import { requirePermission } from "../../middlewares/auth/permission.middlewares.js";
import {
  listDigitalAttendanceDistricts,
  listDigitalAttendanceOptions,
  listDigitalAttendance,
  saveDigitalAttendance,
  exportDigitalAttendance,
} from "../../controllers/portal/digitalAttendance.controllers.js";

const router = Router();
router.use(verifyJWT, requirePermission("DIGITAL_ATTENDANCE"));
router.get("/districts", listDigitalAttendanceDistricts);
router.get("/options", listDigitalAttendanceOptions);
router.get("/export", exportDigitalAttendance);
router.get("/", listDigitalAttendance);
router.patch("/", saveDigitalAttendance);

export default router;
