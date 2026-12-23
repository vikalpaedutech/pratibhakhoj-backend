import mongoose from "mongoose";
import { ExaminationCenter } from "../../models/portal/examinationCenter.models.js";
import { AdmitCard } from "../../models/portal/admitCard.models.js";
import { District } from "../../models/portal/district.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";

export const listMbPresentDistricts = asyncHandler(async (_req, res) => {
  const districts = await District.find({ isActive: true }).sort({ districtName: 1 }).select("_id districtName").lean();
  res.json(new ApiResponse(200, districts, "MB exam-center districts fetched"));
});

export const listMbPresentCenters = asyncHandler(async (req, res) => {
  const filter = { isActive: true, examType: "MB" };
  if (req.query.districtId) {
    if (!mongoose.isValidObjectId(req.query.districtId)) throw new ApiError(400, "Invalid district selected.");
    filter.districtId = req.query.districtId;
  }
  const centers = await ExaminationCenter.find(filter)
    .sort({ districtName: 1, examinationCenter: 1 })
    .select("_id examinationCenter examinationCenterCode districtId districtName blockName studentsAppeared studentsAppearedUpdatedBy")
    .lean();
  res.json(new ApiResponse(200, centers, "MB examination centers fetched"));
});

export const listMbPresentRows = asyncHandler(async (req, res) => {
  const filter = { isActive: true, examType: "MB" };
  if (req.query.districtId) {
    if (!mongoose.isValidObjectId(req.query.districtId)) throw new ApiError(400, "Invalid district selected.");
    filter.districtId = req.query.districtId;
  }
  if (req.query.centerId) {
    if (!mongoose.isValidObjectId(req.query.centerId)) throw new ApiError(400, "Invalid examination center selected.");
    filter._id = req.query.centerId;
  }
  if (String(req.query.pendingOnly) === "true") {
    filter.$or = [
      { studentsAppeared: null },
      { studentsAppeared: { $exists: false } },
      { studentsAppearedUpdatedBy: "" },
      { studentsAppearedUpdatedBy: { $exists: false } },
    ];
  }
  const rows = await ExaminationCenter.find(filter)
    .sort({ districtName: 1, examinationCenter: 1 })
    .select("_id examinationCenter examinationCenterCode districtId districtName blockName studentsAppeared studentsAppearedUpdatedBy")
    .lean();
  const centerIds = rows.map((row) => row._id);
  const allocationCounts = centerIds.length
    ? await AdmitCard.aggregate([
        { $match: { examType: "MB", examinationLevel: "L1", L1ExaminationCenter: { $in: centerIds } } },
        { $group: { _id: "$L1ExaminationCenter", count: { $sum: 1 } } },
      ])
    : [];
  const countByCenter = new Map(allocationCounts.map((item) => [String(item._id), item.count]));
  const rowsWithAllocation = rows.map((row) => ({
    ...row,
    studentsAllocated: countByCenter.get(String(row._id)) || 0,
  }));
  res.json(new ApiResponse(200, rowsWithAllocation, "MB exam-center present counts fetched"));
});

export const updateMbPresentCount = asyncHandler(async (req, res) => {
  const { studentsAppeared, studentsAppearedUpdatedBy } = req.body || {};
  const count = Number(studentsAppeared);
  const updatedBy = String(studentsAppearedUpdatedBy || "").trim();
  if (!mongoose.isValidObjectId(req.params.centerId)) throw new ApiError(400, "Invalid examination center.");
  if (studentsAppeared === "" || studentsAppeared === null || studentsAppeared === undefined || !Number.isInteger(count) || count < 0) {
    throw new ApiError(400, "Students Appeared must be a non-negative whole number.");
  }
  if (!updatedBy) throw new ApiError(400, "Updated By name is required before submitting.");
  const row = await ExaminationCenter.findOneAndUpdate(
    { _id: req.params.centerId, isActive: true, examType: "MB" },
    { $set: { studentsAppeared: count, studentsAppearedUpdatedBy: updatedBy } },
    { new: true, runValidators: true }
  ).select("_id examinationCenter examinationCenterCode districtName studentsAppeared studentsAppearedUpdatedBy").lean();
  if (!row) throw new ApiError(404, "Active MB examination center not found.");
  res.json(new ApiResponse(200, row, "Students appeared count updated successfully"));
});
