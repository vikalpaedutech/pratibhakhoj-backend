import { Router } from "express";
import {
  listMbPresentDistricts,
  listMbPresentCenters,
  listMbPresentRows,
  updateMbPresentCount,
} from "../../controllers/portal/mbExamCenterPresent.controllers.js";

const router = Router();

// This is intentionally an open/public workflow: no verifyJWT middleware.
router.get("/districts", listMbPresentDistricts);
router.get("/centers", listMbPresentCenters);
router.get("/", listMbPresentRows);
router.put("/:centerId", updateMbPresentCount);

export default router;
