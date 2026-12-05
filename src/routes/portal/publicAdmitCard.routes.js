import { Router } from "express";
import {
  lookupPublicHs100AdmitCard,
  previewPublicHs100AdmitCard,
  downloadPublicHs100AdmitCard,
} from "../../controllers/portal/admitCard.controllers.js";

const router = Router();
router.post("/lookup", lookupPublicHs100AdmitCard);
router.get("/preview/:srn", previewPublicHs100AdmitCard);
router.get("/download/:srn", downloadPublicHs100AdmitCard);
export default router;
