import { Schema } from "mongoose";
import { db } from "../../db/index.js";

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
}, { timestamps: true });

schema.index({ studentId: 1, examType: 1, examinationLevel: 1 }, { unique: true });
export const AdmitCard = db.models.AdmitCard || db.model("AdmitCard", schema, "admitCards");
