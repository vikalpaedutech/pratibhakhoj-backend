import { Schema } from "mongoose";
import { db } from "../../db/index.js";

const schema = new Schema({
  key: { type: String, required: true, unique: true, default: "global" },
  mbPreferenceOpen: { type: Boolean, default: true },
  hs100PreferenceOpen: { type: Boolean, default: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

export const SchoolCenterPreferenceSettings = db.models.SchoolCenterPreferenceSettings || db.model("SchoolCenterPreferenceSettings", schema, "schoolCenterPreferenceSettings");
