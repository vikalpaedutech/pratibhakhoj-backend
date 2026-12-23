import { Schema } from "mongoose";
import { db } from "../../db/index.js";

const schema = new Schema({
  examinationCenter: { type: String, required: true, trim: true },
  examinationCenterCode: { type: String, required: true, trim: true, uppercase: true },
  districtName: { type: String, required: true, trim: true },
  districtId: { type: Schema.Types.ObjectId, ref: "District", required: true, index: true },
  blockName: { type: String, required: true, trim: true },
  blockId: { type: Schema.Types.ObjectId, ref: "Block", required: true, index: true },
  examinationCenterCapacity: { type: Number, required: true, min: 1 },
  adjustments: { type: Schema.Types.Mixed, default: null },
  examType: { type: String, trim: true, default: "" },
  examLevel: { type: String, trim: true, default: "" },
  paperCount: { type: Number, min: 0, default: 0 },
  // HS100 and MB exam-day attendance count and the name entered by the operator.
  studentsAppeared: { type: Number, min: 0, default: null },
  studentsAppearedUpdatedBy: { type: String, trim: true, default: "" },
  // Stable zero-based sequence of this center within its block for roll-number generation.
  centerNumberInBlock: { type: Number, min: 0, max: 99, default: null },
  // User who originally created this examination center.
  // Optional to remain compatible with centers created before this field existed.
  createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

schema.index(
  { examinationCenterCode: 1, examType: 1 },
  { unique: true, name: "center_code_exam_type_unique", partialFilterExpression: { isActive: true } }
);
export const ExaminationCenter = db.models.ExaminationCenter || db.model("ExaminationCenter", schema, "examinationcenters");
