import dotenv from "dotenv";
dotenv.config({ path: "./.env" });
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import path from "path";
import { fileURLToPath } from "url";

import authRouter from "./routes/portal/auth.routes.js";
import regionRouter from "./routes/portal/region.routes.js";
import schoolRouter from "./routes/portal/school.routes.js";
import studentRouter from "./routes/portal/student.routes.js";
import verificationUserRouter from "./routes/portal/verificationUser.routes.js";
import adminUserRouter from "./routes/portal/adminUser.routes.js";
import adminRegionRouter from "./routes/portal/adminRegion.routes.js";
import adminAccessRouter from "./routes/portal/adminAccess.routes.js";
import adminDashboardAccessRouter from "./routes/portal/adminDashboardAccess.routes.js";
import dashboardAccessRouter from "./routes/portal/dashboardAccess.routes.js";
import permissionRouter from "./routes/portal/permission.routes.js";
import schoolVisitRouter from "./routes/portal/schoolVisit.routes.js";
import reportDashboardRouter from "./routes/portal/reportDashboard.routes.js";
import examControllerRouter from "./routes/portal/examController.routes.js";
import examinationCenterRouter from "./routes/portal/examinationCenter.routes.js";
import { readExamSettings } from "./controllers/portal/examController.controllers.js";
import attendanceSheetRouter from "./routes/portal/attendanceSheet.routes.js";
import admitCardRouter from "./routes/portal/admitCard.routes.js";
import publicAdmitCardRouter from "./routes/portal/publicAdmitCard.routes.js";
import hs100ExamCenterPresentRouter from "./routes/portal/hs100ExamCenterPresent.routes.js";
import mbExamCenterPresentRouter from "./routes/portal/mbExamCenterPresent.routes.js";
import authorityLetterRouter from "./routes/portal/authorityLetter.routes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

const allowedOrigins = (process.env.FRONTEND_ORIGINS || "http://localhost:5174,http://localhost:5173, http://64.227.143.155:5174, https://testing.buniyaadhry.com, https://registration.buniyaadhry.com")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type", "Accept"],
};

app.use(cors(corsOptions));
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));
app.use(cookieParser());

const publicDir = path.join(__dirname, "..", "public");
app.use(express.static(publicDir));

app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "PratibhaKhoj backend is healthy",
    data: { service: "pratibhakhoj", timestamp: new Date().toISOString() },
  });
});

app.use("/api/v1/exam-controller", examControllerRouter);
app.use("/api/v1/attendance-sheet-dlc", attendanceSheetRouter);
app.use("/api/v1/admin/admit-cards", admitCardRouter);
app.use("/api/v1/public/admit-cards", publicAdmitCardRouter);
app.use("/api/v1/public/hs100-examcenter-present", hs100ExamCenterPresentRouter);
app.use("/api/v1/public/mb-examcenter-present", mbExamCenterPresentRouter);
app.use("/api/v1/public/authority-letters", authorityLetterRouter);

// When the exam is inactive, keep authentication and the admin controller available
// so an administrator can turn registrations back on. All operational APIs are paused.
app.use("/api/v1", async (req, res, next) => {
  try {
    if (req.path.startsWith("/auth/") || req.path.startsWith("/exam-controller/")) return next();
    const settings = await readExamSettings();
    if (settings?.examActive === false) {
      return res.status(503).json({ success: false, statusCode: 503, message: settings.landingMessage || "Registrations coming soon", data: null });
    }
    return next();
  } catch (error) { return next(error); }
});

app.use("/api/v1/auth", authRouter);
app.use("/api/v1/regions", regionRouter);
app.use("/api/v1/schools", schoolRouter);
app.use("/api/v1/examination-centers", examinationCenterRouter);
app.use("/api/v1/students", studentRouter);
app.use("/api/v1/verification-users", verificationUserRouter);
app.use("/api/v1/admin/users", adminUserRouter);
app.use("/api/v1/admin/regions", adminRegionRouter);
app.use("/api/v1/admin/user-region-access", adminAccessRouter);
app.use("/api/v1/admin/dashboard-access", adminDashboardAccessRouter);
app.use("/api/v1/dashboard-access", dashboardAccessRouter);
app.use("/api/v1/admin/permissions", permissionRouter);
app.use("/api/v1/school-visits", schoolVisitRouter);
app.use("/api/v1/report-dashboards", reportDashboardRouter);

app.use((_req, res) => {
  res.status(404).json({
    success: false,
    statusCode: 404,
    message: "Route not found",
    data: null,
  });
});

app.use((err, _req, res, _next) => {
  console.error(err);

  if (err?.message?.startsWith("CORS blocked")) {
    return res.status(403).json({ success: false, statusCode: 403, message: err.message, data: null });
  }

  if (
    err?.name === "MulterError" ||
    err?.message?.startsWith("Student image") ||
    err?.message?.startsWith("Previous class annual result") ||
    err?.message?.startsWith("Unexpected upload field")
  ) {
    return res.status(400).json({ success: false, statusCode: 400, message: err.message, data: null });
  }

  if (err?.code === 11000) {
    const fields = Object.keys(err.keyPattern || {});
    return res.status(409).json({
      success: false,
      statusCode: 409,
      message: `Duplicate value for: ${fields.join(", ") || "unique field"}`,
      data: null,
    });
  }

  const statusCode = Number(err?.statusCode) || 500;
  return res.status(statusCode).json({
    success: false,
    statusCode,
    message: err?.message || "Internal server error",
    data: null,
    errors: err?.errors || [],
  });
});

export default app;
