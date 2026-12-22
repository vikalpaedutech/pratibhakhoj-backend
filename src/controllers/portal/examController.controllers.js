import { ExamControllerSettings } from "../../models/portal/examControllerSettings.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";

const defaults = () => ({
  key: "global",
  examActive: true,
  landingMessage: "Registrations coming soon",
});

export const readExamSettings = async () => {
  let settings = await ExamControllerSettings.findOne({ key: "global" }).lean();
  if (!settings) {
    try { settings = await ExamControllerSettings.create(defaults()); }
    catch (error) {
      if (error?.code !== 11000) throw error;
      settings = await ExamControllerSettings.findOne({ key: "global" }).lean();
    }
  }
  return settings?.toObject ? settings.toObject() : settings;
};

export const assertRegistrationOpen = async (examType) => {
  const code = String(examType || "").toUpperCase();
  if (!["MB", "HS100"].includes(code)) return;
  const settings = await readExamSettings();
  const control = settings.registrationControls?.[code];
  if (control?.enabled === false) {
    throw new ApiError(403, control.message || `${code} registration is currently closed.`);
  }
};

export const publicExamSettings = asyncHandler(async (_req, res) => {
  const settings = await readExamSettings();
  res.json(new ApiResponse(200, {
    examActive: settings.examActive !== false,
    landingMessage: settings.landingMessage || "Registrations coming soon",
    dashboardAdmitCardControls: Object.fromEntries(["MB_DISTRICT", "MB_BLOCK_SCHOOL", "MB_SCHOOL", "HS100_DISTRICT", "HS100_BLOCK_SCHOOL", "HS100_SCHOOL"].map((key) => [key, { enabled: settings.dashboardAdmitCardControls?.[key]?.enabled === true }])),
    dashboardVisibility: {
      MB: { enabled: settings.dashboardVisibility?.MB?.enabled !== false },
      HS100: { enabled: settings.dashboardVisibility?.HS100?.enabled !== false },
    },
    registrationCardVisibility: {
      MB: { enabled: settings.registrationCardVisibility?.MB?.enabled !== false },
      HS100: { enabled: settings.registrationCardVisibility?.HS100?.enabled !== false },
    },
    admitCardControls: {
      MB: { enabled: settings.admitCardControls?.MB?.enabled === true },
      HS100: { enabled: settings.admitCardControls?.HS100?.enabled === true },
    },
    attendanceSheetControls: {
      MB: { enabled: settings.attendanceSheetControls?.MB?.enabled !== false },
    },
    registrationControls: {
      MB: { enabled: settings.registrationControls?.MB?.enabled !== false, message: settings.registrationControls?.MB?.message || "" },
      HS100: { enabled: settings.registrationControls?.HS100?.enabled !== false, message: settings.registrationControls?.HS100?.message || "" },
    },
    helplines: (settings.helplines || []).slice().sort((a, b) => a.order - b.order).map(({ label, number, order }) => ({ label, number, order })),
  }, "Exam settings fetched"));
});

export const adminGetExamSettings = asyncHandler(async (_req, res) => {
  const settings = await readExamSettings();
  res.json(new ApiResponse(200, settings, "Exam Controller settings fetched"));
});

export const updateExamSettings = asyncHandler(async (req, res) => {
  await readExamSettings();
  const updates = {};
  if (typeof req.body.examActive === "boolean") updates.examActive = req.body.examActive;
  if (req.body.dashboardVisibility !== undefined) {
    if (!req.body.dashboardVisibility || typeof req.body.dashboardVisibility !== "object" || Array.isArray(req.body.dashboardVisibility)) throw new ApiError(400, "Dashboard visibility controls must be an object");
    for (const code of ["MB", "HS100"]) {
      if (!Object.prototype.hasOwnProperty.call(req.body.dashboardVisibility, code)) continue;
      const enabled = req.body.dashboardVisibility[code]?.enabled;
      if (typeof enabled !== "boolean") throw new ApiError(400, `${code} dashboard visibility must be true or false`);
      updates[`dashboardVisibility.${code}.enabled`] = enabled;
    }
  }
  if (req.body.registrationCardVisibility !== undefined) {
    if (!req.body.registrationCardVisibility || typeof req.body.registrationCardVisibility !== "object" || Array.isArray(req.body.registrationCardVisibility)) {
      throw new ApiError(400, "Registration card visibility controls must be an object");
    }
    for (const code of ["MB", "HS100"]) {
      if (!Object.prototype.hasOwnProperty.call(req.body.registrationCardVisibility, code)) continue;
      const enabled = req.body.registrationCardVisibility[code]?.enabled;
      if (typeof enabled !== "boolean") throw new ApiError(400, `${code} registration card visibility must be true or false`);
      updates[`registrationCardVisibility.${code}.enabled`] = enabled;
    }
  }
  if (req.body.admitCardControls !== undefined) {
    if (!req.body.admitCardControls || typeof req.body.admitCardControls !== "object" || Array.isArray(req.body.admitCardControls)) throw new ApiError(400, "Admit-card controls must be an object");
    for (const code of ["MB", "HS100"]) {
      if (!Object.prototype.hasOwnProperty.call(req.body.admitCardControls, code)) continue;
      const enabled = req.body.admitCardControls[code]?.enabled;
      if (typeof enabled !== "boolean") throw new ApiError(400, `${code} admit-card status must be true or false`);
      updates[`admitCardControls.${code}.enabled`] = enabled;
    }
  }
  if (req.body.attendanceSheetControls !== undefined) {
    if (!req.body.attendanceSheetControls || typeof req.body.attendanceSheetControls !== "object" || Array.isArray(req.body.attendanceSheetControls)) throw new ApiError(400, "Attendance-sheet controls must be an object");
    if (Object.prototype.hasOwnProperty.call(req.body.attendanceSheetControls, "MB")) {
      const enabled = req.body.attendanceSheetControls.MB?.enabled;
      if (typeof enabled !== "boolean") throw new ApiError(400, "MB attendance-sheet status must be true or false");
      updates["attendanceSheetControls.MB.enabled"] = enabled;
    }
  }
  if (req.body.dashboardAdmitCardControls !== undefined) {
    if (!req.body.dashboardAdmitCardControls || typeof req.body.dashboardAdmitCardControls !== "object" || Array.isArray(req.body.dashboardAdmitCardControls)) throw new ApiError(400, "Dashboard admit-card controls must be an object");
    for (const key of ["MB_DISTRICT", "MB_BLOCK_SCHOOL", "MB_SCHOOL", "HS100_DISTRICT", "HS100_BLOCK_SCHOOL", "HS100_SCHOOL"]) {
      if (!Object.prototype.hasOwnProperty.call(req.body.dashboardAdmitCardControls, key)) continue;
      const enabled = req.body.dashboardAdmitCardControls[key]?.enabled;
      if (typeof enabled !== "boolean") throw new ApiError(400, `${key} admit-card status must be true or false`);
      updates[`dashboardAdmitCardControls.${key}.enabled`] = enabled;
    }
  }
  if (req.body.registrationControls !== undefined) {
    if (!req.body.registrationControls || typeof req.body.registrationControls !== "object" || Array.isArray(req.body.registrationControls)) {
      throw new ApiError(400, "Registration controls must be an object");
    }
    // Update only the class controls explicitly supplied by the client. This
    // prevents changing one class from silently reopening the other class.
    for (const code of ["MB", "HS100"]) {
      if (!Object.prototype.hasOwnProperty.call(req.body.registrationControls, code)) continue;
      const item = req.body.registrationControls[code] || {};
      if (typeof item.enabled !== "boolean") {
        throw new ApiError(400, `${code} registration enabled status must be true or false`);
      }
      const message = String(item.message || "").trim();
      if (item.enabled === false && !message) throw new ApiError(400, `${code} closure message is required`);
      if (message.length > 1000) throw new ApiError(400, `${code} message must be 1000 characters or fewer`);
      updates[`registrationControls.${code}.enabled`] = item.enabled;
      updates[`registrationControls.${code}.message`] = message;
    }
  }
  if (req.body.landingMessage !== undefined) {
    const message = String(req.body.landingMessage || "").trim();
    if (!message) throw new ApiError(400, "Landing page message is required");
    if (message.length > 500) throw new ApiError(400, "Landing page message must be 500 characters or fewer");
    updates.landingMessage = message;
  }
  if (req.body.helplines !== undefined) {
    if (!Array.isArray(req.body.helplines)) throw new ApiError(400, "Helplines must be a list");
    const helplines = req.body.helplines.map((item, index) => ({
      label: String(item?.label || `Helpline ${index + 1}`).trim(),
      number: String(item?.number || "").trim(),
      order: Number.isFinite(Number(item?.order)) ? Number(item.order) : index + 1,
    }));
    if (helplines.some((item) => !item.number || item.number.length > 40 || item.label.length > 80)) {
      throw new ApiError(400, "Each helpline needs a valid number and a label of at most 80 characters");
    }
    if (helplines.length > 20) throw new ApiError(400, "You can configure up to 20 helplines");
    updates.helplines = helplines;
  }
  const settings = await ExamControllerSettings.findOneAndUpdate(
    { key: "global" },
    { $set: updates },
    { new: true, runValidators: true }
  ).lean();
  res.json(new ApiResponse(200, settings, "Exam Controller settings updated"));
});
