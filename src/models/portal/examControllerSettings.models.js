import { Schema } from "mongoose";
import { db } from "../../db/index.js";

const helplineSchema = new Schema({
  label: { type: String, trim: true, default: "Helpline" },
  number: { type: String, trim: true, required: true },
  order: { type: Number, default: 0 },
}, { _id: true });

const schema = new Schema({
  key: { type: String, unique: true, default: "global", index: true },
  helplines: { type: [helplineSchema], default: () => [
    { label: "Helpline 1", number: "7982109215", order: 1 },
    { label: "Helpline 2", number: "7982108494", order: 2 },
    { label: "Helpline 3", number: "7982109054", order: 3 },
  ] },
  examActive: { type: Boolean, default: true },
  landingMessage: { type: String, trim: true, default: "Registrations coming soon" },
  dashboardAdmitCardControls: {
    MB_DISTRICT: { enabled: { type: Boolean, default: false } },
    MB_BLOCK_SCHOOL: { enabled: { type: Boolean, default: false } },
    MB_SCHOOL: { enabled: { type: Boolean, default: false } },
    HS100_DISTRICT: { enabled: { type: Boolean, default: false } },
    HS100_BLOCK_SCHOOL: { enabled: { type: Boolean, default: false } },
    HS100_SCHOOL: { enabled: { type: Boolean, default: false } },
  },
  dashboardVisibility: {
    MB: { enabled: { type: Boolean, default: true } },
    HS100: { enabled: { type: Boolean, default: true } },
  },
  admitCardControls: {
    MB: { enabled: { type: Boolean, default: false } },
    HS100: { enabled: { type: Boolean, default: false } },
  },
  registrationCardVisibility: {
    MB: { enabled: { type: Boolean, default: true } },
    HS100: { enabled: { type: Boolean, default: true } },
  },
  // Landing-page card that links to the registration status / acknowledgement slip page.
  registrationStatusControls: {
    MB: { enabled: { type: Boolean, default: false } },
    HS100: { enabled: { type: Boolean, default: false } },
  },
  // Free-text notice typed by the admin and shown on the landing page.
  // COMMON is not tied to any exam.
  noticeControls: {
    COMMON: { enabled: { type: Boolean, default: false }, title: { type: String, trim: true, default: "" }, message: { type: String, trim: true, default: "" } },
    MB: { enabled: { type: Boolean, default: false }, title: { type: String, trim: true, default: "" }, message: { type: String, trim: true, default: "" } },
    HS100: { enabled: { type: Boolean, default: false }, title: { type: String, trim: true, default: "" }, message: { type: String, trim: true, default: "" } },
  },
  registrationControls: {
    MB: { enabled: { type: Boolean, default: true }, message: { type: String, trim: true, default: "" } },
    HS100: { enabled: { type: Boolean, default: true }, message: { type: String, trim: true, default: "" } },
  },
}, { timestamps: true });

export const ExamControllerSettings = db.models.ExamControllerSettings || db.model("ExamControllerSettings", schema, "exam_controller_settings");
