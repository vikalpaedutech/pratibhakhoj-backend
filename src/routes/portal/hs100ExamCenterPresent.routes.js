import { Router } from "express";
import {
  listHs100PresentDistricts,
  listHs100PresentCenters,
  listHs100PresentRows,
  updateHs100PresentCount,
} from "../../controllers/portal/hs100ExamCenterPresent.controllers.js";

const router = Router();

// This is intentionally an open/public workflow: no verifyJWT middleware.
router.get("/districts", listHs100PresentDistricts);
router.get("/centers", listHs100PresentCenters);
router.get("/", listHs100PresentRows);
router.put("/:centerId", updateHs100PresentCount);

export default router;
