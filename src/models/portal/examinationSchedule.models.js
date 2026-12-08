import { Schema } from "mongoose";
import { db } from "../../db/index.js";

const schema = new Schema({
  examinationLevel: { type: String, required: true, trim: true },
  examType: { type: String, enum: ["MB", "HS100"], required: true, index: true },
  examDate: { type: Date, required: true },
  reportingTime: { type: String, default: "", trim: true },
  examTime: { type: String, default: "", trim: true },
  districtId: { type: Schema.Types.ObjectId, ref: "District", required: true, index: true },
  isActive: { type: Boolean, default: true, index: true },
}, { timestamps: true });

schema.index({ examinationLevel: 1, examType: 1, districtId: 1 }, { unique: true });
export const ExaminationSchedule = db.models.ExaminationSchedule || db.model("ExaminationSchedule", schema, "schedules");
