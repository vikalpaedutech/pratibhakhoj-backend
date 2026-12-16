import mongoose from "mongoose";
import { ExaminationCenter } from "../../models/portal/examinationCenter.models.js";
import { AdmitCard } from "../../models/portal/admitCard.models.js";
import { District } from "../../models/portal/district.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";

export const listHs100PresentDistricts = asyncHandler(async (_req, res) => {
  const districts = await District.find({ isActive: true }).sort({ districtName: 1 }).select("_id districtName").lean();
  res.json(new ApiResponse(200, districts, "HS100 exam-center districts fetched"));
});

export const listHs100PresentCenters = asyncHandler(async (req, res) => {
  const filter = { isActive: true, examType: "HS100" };
  if (req.query.districtId) {
    if (!mongoose.isValidObjectId(req.query.districtId)) throw new ApiError(400, "Invalid district selected.");
    filter.districtId = req.query.districtId;
  }
  const centers = await ExaminationCenter.find(filter)
    .sort({ districtName: 1, examinationCenter: 1 })
    .select("_id examinationCenter examinationCenterCode districtId districtName blockName studentsAppeared studentsAppearedUpdatedBy")
    .lean();
  res.json(new ApiResponse(200, centers, "HS100 examination centers fetched"));
});

export const listHs100PresentRows = asyncHandler(async (req, res) => {
  const filter = { isActive: true, examType: "HS100" };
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
        { $match: { examType: "HS100", examinationLevel: "L1", L1ExaminationCenter: { $in: centerIds } } },
        { $group: { _id: "$L1ExaminationCenter", count: { $sum: 1 } } },
      ])
    : [];
  const countByCenter = new Map(allocationCounts.map((item) => [String(item._id), item.count]));
  const rowsWithAllocation = rows.map((row) => ({
    ...row,
    studentsAllocated: countByCenter.get(String(row._id)) || 0,
  }));
  res.json(new ApiResponse(200, rowsWithAllocation, "HS100 exam-center present counts fetched"));
});

export const updateHs100PresentCount = asyncHandler(async (req, res) => {
  const { studentsAppeared, studentsAppearedUpdatedBy } = req.body || {};
  const count = Number(studentsAppeared);
  const updatedBy = String(studentsAppearedUpdatedBy || "").trim();
  if (!mongoose.isValidObjectId(req.params.centerId)) throw new ApiError(400, "Invalid examination center.");
  if (studentsAppeared === "" || studentsAppeared === null || studentsAppeared === undefined || !Number.isInteger(count) || count < 0) {
    throw new ApiError(400, "Students Appeared must be a non-negative whole number.");
  }
  if (!updatedBy) throw new ApiError(400, "Updated By name is required before submitting.");
  const row = await ExaminationCenter.findOneAndUpdate(
    { _id: req.params.centerId, isActive: true, examType: "HS100" },
    { $set: { studentsAppeared: count, studentsAppearedUpdatedBy: updatedBy } },
    { new: true, runValidators: true }
  ).select("_id examinationCenter examinationCenterCode districtName studentsAppeared studentsAppearedUpdatedBy").lean();
  if (!row) throw new ApiError(404, "Active HS100 examination center not found.");
  res.json(new ApiResponse(200, row, "Students appeared count updated successfully"));
});
