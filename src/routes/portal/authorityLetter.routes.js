import { Router } from "express";
import { lookupAuthorityLetter, downloadAuthorityLetter } from "../../controllers/portal/authorityLetter.controllers.js";

const router = Router();
router.post("/lookup", lookupAuthorityLetter);
router.post("/download", downloadAuthorityLetter);

export default router;
