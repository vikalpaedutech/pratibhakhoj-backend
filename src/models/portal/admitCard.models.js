import { Schema } from "mongoose";
import { db } from "../../db/index.js";

export const ATTENDANCE_VALUES = ["A", "P"];
export const PAPER_CODES = ["A", "B", "C", "D", "E"];

const schema = new Schema({
  studentId: { type: Schema.Types.ObjectId, ref: "Student", required: true, index: true },
  l1RollNumber: { type: String, required: true, unique: true, index: true },
  L1ExaminationDistrict: { type: Schema.Types.ObjectId, ref: "District", required: true },
  L1ExaminationBlock: { type: Schema.Types.ObjectId, ref: "Block", required: true },
  L1ExaminationCenter: { type: Schema.Types.ObjectId, ref: "ExaminationCenter", required: true },
  L1ExaminationDate: { type: Date, required: true },
  examType: { type: String, enum: ["MB", "HS100"], required: true, index: true },
  examinationLevel: { type: String, required: true },
  L1AdmitCardDownloaded: { type: Boolean, default: false },
  admitCardSeen: { type: Boolean, default: false },
  // Filled in on the Digital Attendance page. null means not marked yet.
  attendanceStatus: { type: String, enum: [...ATTENDANCE_VALUES, null], default: null },
  paperCode: { type: String, enum: [...PAPER_CODES, null], default: null },
  attendanceUpdatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  attendanceUpdatedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ studentId: 1, examType: 1, examinationLevel: 1 }, { unique: true });
export const AdmitCard = db.models.AdmitCard || db.model("AdmitCard", schema, "admitCards");
