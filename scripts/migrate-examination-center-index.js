import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) throw new Error("MONGODB_URI or MONGO_URI is required");
await mongoose.connect(uri, { dbName: process.env.DB_NAME || "pratibhakhojVikalpaTesting" });
try {
  const collection = mongoose.connection.collection("examinationcenters");
  const indexes = await collection.indexes();
  for (const index of indexes) {
    if (index.unique && Object.keys(index.key || {}).length === 1 && index.key.examinationCenterCode === 1) {
      await collection.dropIndex(index.name);
      console.log(`Dropped legacy unique index: ${index.name}`);
    }
  }
  await collection.createIndex({ examinationCenterCode: 1, examType: 1 }, { unique: true, name: "center_code_exam_type_unique" });
  console.log("Created unique center-code + exam-type index");
} finally { await mongoose.disconnect(); }
