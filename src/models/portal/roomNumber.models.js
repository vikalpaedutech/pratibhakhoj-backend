import { Schema } from "mongoose";
import { db } from "../../db/index.js";

const schema = new Schema({
  admitCardId: { type: Schema.Types.ObjectId, ref: "AdmitCard", required: true, unique: true, index: true },
  studentId: { type: Schema.Types.ObjectId, ref: "Student", required: true, index: true },
  examType: { type: String, enum: ["HS100", "MB"], required: true, index: true },
  examinationLevel: { type: String, required: true, default: "L1", index: true },
  examinationCenterId: { type: Schema.Types.ObjectId, ref: "ExaminationCenter", required: true, index: true },
  roomNumber: { type: Number, required: true, min: 1 },
}, { timestamps: true });

schema.index({ examinationCenterId: 1, examType: 1, examinationLevel: 1, roomNumber: 1 });
export const RoomNumber = db.models.RoomNumber || db.model("RoomNumber", schema, "roomnumbers");
