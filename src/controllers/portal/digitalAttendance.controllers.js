import mongoose from "mongoose";
import XLSX from "xlsx";
import { AdmitCard, ATTENDANCE_VALUES, PAPER_CODES } from "../../models/portal/admitCard.models.js";
import { RoomNumber } from "../../models/portal/roomNumber.models.js";
import { ExaminationCenter } from "../../models/portal/examinationCenter.models.js";
import { District } from "../../models/portal/district.models.js";
import { Block } from "../../models/portal/block.models.js";
import { School } from "../../models/portal/school.models.js";
import { Role } from "../../models/portal/role.models.js";
import { UserRegionAccess } from "../../models/portal/userRegionAccess.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";

const EXAM_TYPES = ["MB", "HS100"];
const EXAM_LEVEL = "L1";
const PAGE_SIZE = 100;
const MAX_UPDATES = 500;

// Returns null when every district is allowed (administrators and global region access).
// Otherwise it follows School Center Preference: any district, block or school assigned
// to the user opens the whole district.
const getAllowedDistrictIds = async (user) => {
  const role = await Role.findById(user.roleId).select("code").lean();
  if (role?.code === "ADMIN") return null;
  const access = await UserRegionAccess.find({ userId: user._id }).lean();
  if (access.some((row) => row.scope === "global")) return null;
  const idsFor = (scope, field) => access.filter((row) => row.scope === scope && row[field]).map((row) => row[field]);
  const [blockDistricts, schoolDistricts] = await Promise.all([
    Block.find({ _id: { $in: idsFor("block", "blockId") }, isActive: true }).distinct("districtId"),
    School.find({ _id: { $in: idsFor("school", "schoolId") }, isActive: true }).distinct("districtId"),
  ]);
  return new Set([...idsFor("district", "districtId"), ...blockDistricts, ...schoolDistricts].map(String));
};

const readId = (value, label) => {
  if (!value) return null;
  if (typeof value !== "string" || !mongoose.isValidObjectId(value)) throw new ApiError(400, `Invalid ${label} selected.`);
  return new mongoose.Types.ObjectId(value);
};

// Exam type and district are mandatory for every read of student data.
const readFilters = async (req) => {
  const examType = String(req.query.examType || "").toUpperCase();
  if (!EXAM_TYPES.includes(examType)) throw new ApiError(400, "Exam Type is required.");
  const districtId = readId(req.query.districtId, "district");
  if (!districtId) throw new ApiError(400, "District is required.");
  const allowed = await getAllowedDistrictIds(req.user);
  if (allowed && !allowed.has(String(districtId))) throw new ApiError(403, "You do not have access to this district.");

  const blockId = readId(req.query.blockId, "block");
  const centerId = readId(req.query.centerId, "examination center");
  let roomNumber = null;
  if (req.query.roomNumber) {
    roomNumber = Number(req.query.roomNumber);
    if (!Number.isInteger(roomNumber) || roomNumber < 1) throw new ApiError(400, "Invalid room number selected.");
    // Room numbers start again from 1 at every center.
    if (!centerId) throw new ApiError(400, "Select an examination center to filter by room number.");
  }
  return { examType, districtId, blockId, centerId, roomNumber };
};

const buildCardQuery = async ({ examType, districtId, blockId, centerId, roomNumber }) => {
  const query = { examType, examinationLevel: EXAM_LEVEL, L1ExaminationDistrict: districtId };
  if (blockId) query.L1ExaminationBlock = blockId;
  if (centerId) query.L1ExaminationCenter = centerId;
  if (roomNumber) {
    const cardIds = await RoomNumber.find({ examinationCenterId: centerId, examType, examinationLevel: EXAM_LEVEL, roomNumber }).distinct("admitCardId");
    query._id = { $in: cardIds };
  }
  return query;
};

const findRows = async (query, { skip = 0, limit = 0 } = {}) => {
  const cards = await AdmitCard.find(query)
    .select("l1RollNumber studentId attendanceStatus paperCode")
    .populate({
      path: "studentId",
      select: "studentSrn name fatherName schoolDistrictId schoolNameManual",
      populate: { path: "schoolDistrictId", select: "schoolName" },
    })
    .sort({ l1RollNumber: 1 })
    .collation({ locale: "en", numericOrdering: true })
    .skip(skip)
    .limit(limit)
    .lean();
  return cards.map((card) => ({
    _id: card._id,
    rollNumber: card.l1RollNumber || "",
    srn: card.studentId?.studentSrn || "",
    name: card.studentId?.name || "",
    fatherName: card.studentId?.fatherName || "",
    school: card.studentId?.schoolDistrictId?.schoolName || card.studentId?.schoolNameManual || "",
    attendanceStatus: card.attendanceStatus || null,
    paperCode: card.paperCode || null,
  }));
};

export const listDigitalAttendanceDistricts = asyncHandler(async (req, res) => {
  const allowed = await getAllowedDistrictIds(req.user);
  const districts = await District.find({ isActive: true, ...(allowed ? { _id: { $in: [...allowed] } } : {}) })
    .select("_id districtName").sort({ districtName: 1 }).lean();
  res.json(new ApiResponse(200, districts, "Districts fetched successfully"));
});

// Blocks, centers and rooms come from generated admit cards, so every choice has students.
export const listDigitalAttendanceOptions = asyncHandler(async (req, res) => {
  const { examType, districtId, blockId, centerId } = await readFilters(req);
  const districtQuery = { examType, examinationLevel: EXAM_LEVEL, L1ExaminationDistrict: districtId };
  const [blockIds, centerIds, rooms] = await Promise.all([
    AdmitCard.distinct("L1ExaminationBlock", districtQuery),
    AdmitCard.distinct("L1ExaminationCenter", { ...districtQuery, ...(blockId ? { L1ExaminationBlock: blockId } : {}) }),
    centerId ? RoomNumber.distinct("roomNumber", { examinationCenterId: centerId, examType, examinationLevel: EXAM_LEVEL }) : [],
  ]);
  const [blocks, centers] = await Promise.all([
    Block.find({ _id: { $in: blockIds } }).select("_id blockName").sort({ blockName: 1 }).lean(),
    ExaminationCenter.find({ _id: { $in: centerIds } }).select("_id examinationCenter examinationCenterCode").sort({ examinationCenter: 1 }).lean(),
  ]);
  res.json(new ApiResponse(200, { blocks, centers, rooms: rooms.sort((a, b) => a - b) }, "Filter options fetched successfully"));
});

export const listDigitalAttendance = asyncHandler(async (req, res) => {
  const query = await buildCardQuery(await readFilters(req));
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const [rows, total, present, absent] = await Promise.all([
    findRows(query, { skip: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE }),
    AdmitCard.countDocuments(query),
    AdmitCard.countDocuments({ ...query, attendanceStatus: "P" }),
    AdmitCard.countDocuments({ ...query, attendanceStatus: "A" }),
  ]);
  res.json(new ApiResponse(200, { rows, total, present, absent, page, pageSize: PAGE_SIZE }, "Attendance fetched successfully"));
});

export const saveDigitalAttendance = asyncHandler(async (req, res) => {
  const updates = req.body?.updates;
  if (!Array.isArray(updates) || !updates.length) throw new ApiError(400, "There are no changes to save.");
  if (updates.length > MAX_UPDATES) throw new ApiError(400, `Save at most ${MAX_UPDATES} students at a time.`);

  // Only the fields that were sent are written, so two people working on the same
  // list do not overwrite each other's untouched values. null clears a value.
  const changes = new Map();
  for (const item of updates) {
    const id = readId(item?.admitCardId, "student");
    if (!id) throw new ApiError(400, "Invalid student selected.");
    const change = {};
    if (item.attendanceStatus !== undefined) {
      if (item.attendanceStatus !== null && !ATTENDANCE_VALUES.includes(item.attendanceStatus)) throw new ApiError(400, "Attendance must be A or P.");
      change.attendanceStatus = item.attendanceStatus;
    }
    if (item.paperCode !== undefined) {
      if (item.paperCode !== null && !PAPER_CODES.includes(item.paperCode)) throw new ApiError(400, `Paper Code must be one of ${PAPER_CODES.join(", ")}.`);
      change.paperCode = item.paperCode;
    }
    if (!Object.keys(change).length) throw new ApiError(400, "There are no changes to save.");
    changes.set(String(id), change);
  }

  const cards = await AdmitCard.find({ _id: { $in: [...changes.keys()] }, examinationLevel: EXAM_LEVEL }).select("_id L1ExaminationDistrict").lean();
  if (cards.length !== changes.size) throw new ApiError(404, "Some admit cards no longer exist. Submit the filters again to refresh the list.");
  const allowed = await getAllowedDistrictIds(req.user);
  if (allowed && cards.some((card) => !allowed.has(String(card.L1ExaminationDistrict)))) throw new ApiError(403, "You do not have access to this district.");

  const attendanceUpdatedAt = new Date();
  await AdmitCard.bulkWrite(cards.map((card) => ({
    updateOne: {
      filter: { _id: card._id },
      update: { $set: { ...changes.get(String(card._id)), attendanceUpdatedBy: req.user._id, attendanceUpdatedAt } },
    },
  })));
  res.json(new ApiResponse(200, { saved: cards.length }, `Attendance saved for ${cards.length} student${cards.length === 1 ? "" : "s"}.`));
});

export const exportDigitalAttendance = asyncHandler(async (req, res) => {
  const filters = await readFilters(req);
  const rows = await findRows(await buildCardQuery(filters));
  if (!rows.length) throw new ApiError(404, "No students found for the selected filters.");

  const headers = ["S.No", "Roll #", "SRN", "Name", "Father", "School", "Attendance (A/P)", "Paper Code"];
  const worksheet = XLSX.utils.aoa_to_sheet([
    headers,
    ...rows.map((row, index) => [index + 1, row.rollNumber, row.srn, row.name, row.fatherName, row.school, row.attendanceStatus || "", row.paperCode || ""]),
  ]);
  worksheet["!cols"] = [7, 14, 14, 26, 26, 44, 17, 12].map((wch) => ({ wch }));
  worksheet["!autofilter"] = { ref: `A1:H${rows.length + 1}` };
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Digital Attendance");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx", compression: true });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filters.examType}_digital_attendance.xlsx"`);
  res.setHeader("Content-Length", buffer.length);
  res.send(buffer);
});
