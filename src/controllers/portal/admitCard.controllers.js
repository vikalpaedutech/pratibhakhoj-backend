import mongoose from "mongoose";
import XLSX from "xlsx";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { School } from "../../models/portal/school.models.js";
import { ExaminationSchedule } from "../../models/portal/examinationSchedule.models.js";
import { AdmitCard } from "../../models/portal/admitCard.models.js";
import { Student } from "../../models/portal/student.models.js";
import { District } from "../../models/portal/district.models.js";
import { Block } from "../../models/portal/block.models.js";
import { ExaminationCenter } from "../../models/portal/examinationCenter.models.js";
import { SchoolPreference } from "../../models/portal/schoolPreference.models.js";
import { BlockSchoolCenterPreference } from "../../models/portal/blockSchoolCenterPreference.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";

export const listSchedules = asyncHandler(async (_req, res) => {
  const rows = await ExaminationSchedule.find().populate("districtId", "districtName districtId").sort({ examDate: 1 });
  res.json(new ApiResponse(200, rows, "Schedules fetched"));
});
export const saveSchedule = asyncHandler(async (req, res) => {
  const { examinationLevel, examType, examDate, districtId } = req.body;
  if (!examinationLevel || !["MB", "HS100"].includes(examType) || !examDate || !mongoose.isValidObjectId(districtId)) {
    throw new ApiError(400, "examinationLevel, valid examType, examDate and districtId are required");
  }
  const district = await District.findById(districtId);
  if (!district) throw new ApiError(404, "District not found");
  const row = await ExaminationSchedule.findOneAndUpdate(
    { examinationLevel: String(examinationLevel).trim(), examType, districtId },
    { $set: { examinationLevel: String(examinationLevel).trim(), examType, examDate: new Date(examDate), districtId, isActive: req.body.isActive !== false } },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
  ).populate("districtId", "districtName districtId");
  res.json(new ApiResponse(200, row, "Schedule saved"));
});

export const updateSchedule = asyncHandler(async (req, res) => {
  const { examinationLevel, examType, examDate, districtId } = req.body;
  if (!examinationLevel || !["MB", "HS100"].includes(examType) || !examDate || !mongoose.isValidObjectId(districtId)) {
    throw new ApiError(400, "examinationLevel, valid examType, examDate and districtId are required");
  }
  const row = await ExaminationSchedule.findByIdAndUpdate(req.params.id, {
    $set: { examinationLevel: String(examinationLevel).trim(), examType, examDate: new Date(examDate), districtId, isActive: req.body.isActive !== false }
  }, { new: true, runValidators: true }).populate("districtId", "districtName districtId");
  if (!row) throw new ApiError(404, "Schedule not found");
  res.json(new ApiResponse(200, row, "Schedule updated"));
});

export const deleteSchedule = asyncHandler(async (req, res) => {
  const row = await ExaminationSchedule.findByIdAndDelete(req.params.id);
  if (!row) throw new ApiError(404, "Schedule not found");
  res.json(new ApiResponse(200, row, "Schedule deleted"));
});

const blockCode = (block) => {
  const digits = String(block?.blockId || "").match(/\d+/g)?.join("") || "";
  const numeric = digits ? Number(digits) : 0;
  if (!numeric || numeric > 999) throw new Error(`Block code for ${block?.blockName || "selected block"} must have a numeric blockId between 001 and 999`);
  return String(numeric).padStart(3, "0");
};
const resolveCenter = async (student) => {
  const schoolId = student.schoolDistrictId;
  let centerId = null;
  if (schoolId) {
    const pref = await SchoolPreference.findOne({ schoolId }).sort({ updatedAt: -1 }).lean();
    if (pref?.examinationCenter) centerId = pref.examinationCenter;
    if (!centerId) {
      const blockPref = await BlockSchoolCenterPreference.findOne({ schoolId, program: student.examType }).lean();
      centerId = blockPref?.preference1 || blockPref?.preference2 || blockPref?.otherBlockPreference || null;
    }
  }
  if (!centerId) return null;
  return ExaminationCenter.findOne({ _id: centerId, isActive: true }).lean();
};

export const generateAdmitCards = asyncHandler(async (req, res) => {
  const { examType, examinationLevel = "L1", districtId = "ALL", blockId = "ALL" } = req.body;
  if (!["MB", "HS100"].includes(examType)) throw new ApiError(400, "Select a valid examType");
  if (!["L1", "L2", "L3"].includes(examinationLevel)) throw new ApiError(400, "Invalid examinationLevel");
  if (districtId !== "ALL" && !mongoose.isValidObjectId(districtId)) throw new ApiError(400, "Invalid district");
  if (blockId !== "ALL" && !mongoose.isValidObjectId(blockId)) throw new ApiError(400, "Invalid block");

  const levelNo = Number(examinationLevel.slice(1));
  const scheduleQuery = { examType, examinationLevel, isActive: true };
  if (districtId !== "ALL") scheduleQuery.districtId = districtId;
  const schedules = await ExaminationSchedule.find(scheduleQuery).lean();
  if (!schedules.length) throw new ApiError(400, "No active examination schedule found for the selected scope");

  const scheduleByDistrict = new Map(schedules.map(s => [String(s.districtId), s]));
  const studentQuery = { examType, isVerified: true, verificationStatus: "Verified", isActive: true };
  if (districtId !== "ALL") studentQuery.districtId = districtId;
  if (blockId !== "ALL") studentQuery.blockDistrictId = blockId;
  const students = await Student.find(studentQuery).select("_id districtId blockDistrictId schoolDistrictId examType").sort({ districtId: 1, blockDistrictId: 1, _id: 1 }).lean();
  let created = 0, skipped = 0;
  const counters = new Map();

  for (const student of students) {
    const schedule = scheduleByDistrict.get(String(student.districtId));
    if (!schedule) { skipped++; continue; }
    const existing = await AdmitCard.findOne({ studentId: student._id, examType, examinationLevel }).lean();
    if (existing) { skipped++; continue; }
    const [district, block, center] = await Promise.all([
      District.findById(student.districtId).lean(),
      Block.findById(student.blockDistrictId).lean(),
      resolveCenter(student),
    ]);
    if (!district || !block || !center) { skipped++; continue; }
    if (String(center.districtId) !== String(district._id) && !center.blockId) { skipped++; continue; }

    const code = blockCode(block);
    const session = String(new Date(schedule.examDate).getFullYear()).slice(-2);
    const counterKey = `${session}-${code}`;
    if (!counters.has(counterKey)) {
      const prefix = `${session}${code}`;
      const last = await AdmitCard.findOne({ l1RollNumber: new RegExp(`^${prefix}\\d{4}$`) }).sort({ l1RollNumber: -1 }).select("l1RollNumber").lean();
      counters.set(counterKey, last ? Number(last.l1RollNumber.slice(-4)) : 0);
    }
    const next = counters.get(counterKey) + 1;
    if (next > 9999) throw new ApiError(400, `Roll number sequence exhausted for block ${block.blockName}`);
    counters.set(counterKey, next);
    const l1RollNumber = `${session}${code}${String(next).padStart(4, "0")}`;
    await AdmitCard.create({
      studentId: student._id, l1RollNumber,
      L1ExaminationDistrict: student.districtId,
      L1ExaminationBlock: student.blockDistrictId,
      L1ExaminationCenter: center._id,
      L1ExaminationDate: schedule.examDate, examType, examinationLevel,
      L1AdmitCardDownloaded: false,
    });
    created++;
  }
  res.json(new ApiResponse(200, { totalVerifiedStudents: students.length, created, skipped }, "Admit card generation completed"));
});

export const listAdmitCards = asyncHandler(async (req, res) => {
  const query = {};
  if (req.query.examType && ["MB", "HS100"].includes(req.query.examType)) query.examType = req.query.examType;
  if (req.query.districtId && mongoose.isValidObjectId(req.query.districtId)) query.L1ExaminationDistrict = req.query.districtId;
  if (req.query.blockId && mongoose.isValidObjectId(req.query.blockId)) query.L1ExaminationBlock = req.query.blockId;
  const studentMatch = {};
  if (req.query.schoolId && mongoose.isValidObjectId(req.query.schoolId)) studentMatch.schoolDistrictId = new mongoose.Types.ObjectId(req.query.schoolId);
  let rows = await AdmitCard.find(query)
    .populate({ path: "studentId", select: "studentSrn name fatherName examType schoolDistrictId districtId blockDistrictId dob category aadhar mobile studentImage" })
    .populate("L1ExaminationDistrict", "districtName")
    .populate("L1ExaminationBlock", "blockName")
    .populate("L1ExaminationCenter", "examinationCenter examinationCenterCode")
    .sort({ createdAt: -1 }).limit(5000).lean();
  if (Object.keys(studentMatch).length) rows = rows.filter(row => row.studentId && String(row.studentId.schoolDistrictId) === String(studentMatch.schoolDistrictId));
  const schoolIds = [...new Set(rows.map(row => row.studentId?.schoolDistrictId).filter(Boolean).map(String))];
  const schools = await School.find({ _id: { $in: schoolIds } }).select("schoolName").lean();
  const schoolMap = new Map(schools.map(s => [String(s._id), s.schoolName]));
  rows = rows.map(row => ({ ...row, studentId: row.studentId ? { ...row.studentId, schoolName: schoolMap.get(String(row.studentId.schoolDistrictId)) || "" } : null }));
  res.json(new ApiResponse(200, rows, "Admit cards fetched"));
});

export const deleteAdmitCard = asyncHandler(async (req, res) => {
  const row = await AdmitCard.findByIdAndDelete(req.params.id);
  if (!row) throw new ApiError(404, "Admit card not found");
  res.json(new ApiResponse(200, { deletedId: row._id }, "Admit card deleted"));
});

export const bulkDeleteAdmitCards = asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(mongoose.isValidObjectId) : [];
  if (!ids.length) throw new ApiError(400, "Select at least one valid admit card");
  const result = await AdmitCard.deleteMany({ _id: { $in: ids } });
  res.json(new ApiResponse(200, { deletedCount: result.deletedCount || 0 }, "Selected admit cards deleted"));
});
export const markAdmitCardDownloaded = asyncHandler(async (req, res) => {
  const row = await AdmitCard.findByIdAndUpdate(req.params.id, { $set: { L1AdmitCardDownloaded: true } }, { new: true });
  if (!row) throw new ApiError(404, "Admit card not found");
  res.json(new ApiResponse(200, row, "Download status updated"));
});
export const exportRegions = asyncHandler(async (_req, res) => {
  const [districts, blocks, schools] = await Promise.all([
    District.find().sort({ districtName: 1 }).lean(),
    Block.find().sort({ blockName: 1 }).lean(),
    School.find().sort({ schoolName: 1 }).lean(),
  ]);
  const districtMap = new Map(districts.map(x => [String(x._id), x]));
  const blockMap = new Map(blocks.map(x => [String(x._id), x]));
  const rows = [["districtId","districtName","blockId","blockName","schoolId","schoolName"]];
  for (const school of schools) {
    const district = districtMap.get(String(school.districtId));
    const block = blockMap.get(String(school.blockId));
    rows.push([String(school.districtId || ""), district?.districtName || "", String(school.blockId || ""), block?.blockName || "", String(school._id), school.schoolName || ""]);
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Regions");
  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="regions-export.xlsx"');
  res.send(buffer);
});


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const findPublicAdmitCard = async (srn) => {
  const normalized = String(srn || "").trim();
  if (!/^\d{10}$/.test(normalized)) throw new ApiError(400, "Please enter a valid 10-digit SRN");
  const student = await Student.findOne({ studentSrn: normalized, examType: "HS100" })
    .populate("districtId", "districtName")
    .populate("blockDistrictId", "blockName")
    .populate("schoolDistrictId", "schoolName")
    .lean();
  if (!student) throw new ApiError(404, "No Haryana Super 100 registration found for this SRN");
  const card = await AdmitCard.findOne({ studentId: student._id, examType: "HS100", examinationLevel: "L1" })
    .populate("L1ExaminationCenter", "examinationCenter examinationCenterCode")
    .lean();
  if (!card) throw new ApiError(404, "Your L1 admit card has not been generated yet. Please contact your school.");
  return { student, card };
};

export const lookupPublicHs100AdmitCard = asyncHandler(async (req, res) => {
  const { student, card } = await findPublicAdmitCard(req.body.srn);
  res.json(new ApiResponse(200, {
    srn: student.studentSrn, name: student.name, fatherName: student.fatherName,
    examType: card.examType, rollNumber: card.l1RollNumber,
    district: student.districtId?.districtName || "", block: student.blockDistrictId?.blockName || "",
    school: student.schoolDistrictId?.schoolName || "",
    center: card.L1ExaminationCenter?.examinationCenter || "",
    examDate: card.L1ExaminationDate, downloaded: card.L1AdmitCardDownloaded,
    dob: student.dob, category: student.category, aadhar: student.aadhar || "",
    mobile: student.mobile || "",
  }, "Admit card found"));
});

const buildHs100AdmitCardPdf = async (student, card) => {
  // Load and modify the exact supplied PDF template using pdf-lib only.
  const templatePath = path.resolve(__dirname, "../../../public/template/hs100admitcardl1.pdf");
  const templateBytes = await fs.readFile(templatePath);
  const pdf = await PDFDocument.load(templateBytes);
  pdf.registerFontkit(fontkit);

  const regularBytes = await fs.readFile(path.resolve(__dirname, "../../../public/fonts/NotoSans-Regular.ttf"));
  const boldBytes = await fs.readFile(path.resolve(__dirname, "../../../public/fonts/NotoSansDevanagari-Bold.ttf"));
  const hindiBytes = await fs.readFile(path.resolve(__dirname, "../../../public/fonts/NotoSansDevanagari-Regular.ttf"));
  const regular = await pdf.embedFont(regularBytes);
  const hindi = await pdf.embedFont(hindiBytes);
  const bold = await pdf.embedFont(boldBytes);

  const page = pdf.getPages()[0];
  const { width: pageWidth, height: pageHeight } = page.getSize();
  const black = rgb(0.08, 0.08, 0.08);
  const green = rgb(48 / 255, 105 / 255, 57 / 255);
  const border = rgb(65 / 255, 65 / 255, 65 / 255);

  // The reference layout coordinates are measured from the top-left,
  // so convert them to pdf-lib's bottom-left coordinate system.
  const drawTopText = (text, x, top, size, font = regular, color = black, align = "left") => {
    const value = String(text ?? "");
    const chunks = font === regular
      ? (value.match(/[\u0900-\u097F]+|[^\u0900-\u097F]+/g) || []).map(part => ({
          text: part,
          font: /[\u0900-\u097F]/.test(part) ? hindi : regular,
        }))
      : [{ text: value, font }];
    const textWidth = chunks.reduce((sum, chunk) => sum + chunk.font.widthOfTextAtSize(chunk.text, size), 0);
    let cursorX = align === "center" ? x - textWidth / 2 : align === "right" ? x - textWidth : x;
    for (const chunk of chunks) {
      page.drawText(chunk.text, {
        x: cursorX,
        y: pageHeight - top - size,
        size,
        font: chunk.font,
        color,
      });
      cursorX += chunk.font.widthOfTextAtSize(chunk.text, size);
    }
  };

  const centerTopText = (text, top, size, font = bold, color = green) =>
    drawTopText(text, pageWidth / 2, top, size, font, color, "center");

  const dateText = new Date(card.L1ExaminationDate).toLocaleDateString("en-IN", {
    day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Kolkata",
  });

  // Green headings retain the requested larger font and raised placement.
  centerTopText("Directorate of School Education (DSE) Shiksha Sadan, Haryana", 91, 14);
  centerTopText("Haryana Super 100 Level 1 Examination (2027-29)", 116, 15);
  centerTopText("E – Admit Card", 145, 12, bold, black);
  centerTopText(`Examination Date: ${dateText}`, 162, 9, regular, black);
  centerTopText("Reporting Time: 10:30 AM, Exam Time: 11:30 AM", 176, 8.5, regular, black);

  const rows = [
    ["Student Name", student.name],
    ["Father's Name", student.fatherName],
    ["Date of Birth", student.dob ? new Date(student.dob).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" }) : ""],
    ["Category", student.category],
    ["SRN Number", student.studentSrn],
    ["Exam Roll Number", card.l1RollNumber],
    ["Aadhar Number", student.aadhar || ""],
    ["Mobile Number", student.mobile || ""],
    ["District", student.districtId?.districtName || ""],
    ["Block", student.blockDistrictId?.blockName || ""],
    ["Examination Centre", card.L1ExaminationCenter?.examinationCenter || ""],
  ];

  const tableX = 32;
  const tableTop = 210;
  const tableW = 385;
  const labelW = 145;
  const rowH = 17;
  const photoX = 440;
  const photoW = 105;
  const photoH = rows.length * rowH;

  rows.forEach(([label, value], index) => {
    const top = tableTop + index * rowH;
    const bottom = pageHeight - top - rowH;
    page.drawRectangle({
      x: tableX, y: bottom, width: tableW, height: rowH,
      borderColor: border, borderWidth: 0.55,
    });
    page.drawLine({
      start: { x: tableX + labelW, y: bottom },
      end: { x: tableX + labelW, y: bottom + rowH },
      thickness: 0.55, color: border,
    });
    drawTopText(label, tableX + 5, top + 4, 7.2, bold, black);

    const displayValue = String(value || "-").slice(0, 52);
    drawTopText(displayValue, tableX + labelW + 5, top + 4, 7.2, regular, black);
  });

  // Photo placeholder is aligned with the top border of the details table.
  page.drawRectangle({
    x: photoX,
    y: pageHeight - tableTop - photoH,
    width: photoW,
    height: photoH,
    borderColor: black,
    borderWidth: 1,
  });
  drawTopText("Attest the passport-", photoX + photoW / 2, tableTop + photoH / 2 - 8, 8, regular, black, "center");
  drawTopText("size photograph", photoX + photoW / 2, tableTop + photoH / 2 + 5, 8, regular, black, "center");

  return Buffer.from(await pdf.save());
};

export const previewPublicHs100AdmitCard = asyncHandler(async (req, res) => {
  const { student, card } = await findPublicAdmitCard(req.params.srn);
  const buffer = await buildHs100AdmitCardPdf(student, card);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${student.studentSrn}_HS100_L1AdmitCard.pdf"`);
  res.send(buffer);
});

export const downloadPublicHs100AdmitCard = asyncHandler(async (req, res) => {
  const { student, card } = await findPublicAdmitCard(req.params.srn);
  const buffer = await buildHs100AdmitCardPdf(student, card);
  await AdmitCard.updateOne({ _id: card._id }, { $set: { L1AdmitCardDownloaded: true } });
  const filename = `${student.studentSrn}_${card.examType.toLowerCase()}_l1admitcard.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
});


// Allocation preview used by the admin report. Includes every active student,
// irrespective of verification status, and does not create/update admit cards.
export const getAllocationReport = asyncHandler(async (req, res) => {
  const examType = String(req.query.examType || "MB").toUpperCase();
  if (!["MB", "HS100"].includes(examType)) throw new ApiError(400, "Select a valid examType");

  const [centers, students] = await Promise.all([
    ExaminationCenter.find({ isActive: true, examType }).sort({ districtName: 1, blockName: 1, examinationCenter: 1 }).lean(),
    Student.find({ examType, isActive: true })
      .select("_id districtId blockDistrictId schoolDistrictId schoolEntry schoolNameManual")
      .sort({ districtId: 1, blockDistrictId: 1, _id: 1 }).lean(),
  ]);

  const centerById = new Map(centers.map(center => [String(center._id), center]));
  const schoolIds = [...new Set(students.map(s => s.schoolDistrictId).filter(Boolean).map(String))];
  const [schoolPrefs, blockPrefs, schools, districts, blocks] = await Promise.all([
    schoolIds.length ? SchoolPreference.find({ schoolId: { $in: schoolIds } }).sort({ updatedAt: -1 }).lean() : [],
    schoolIds.length ? BlockSchoolCenterPreference.find({ schoolId: { $in: schoolIds }, program: examType }).lean() : [],
    schoolIds.length ? School.find({ _id: { $in: schoolIds } }).populate("districtId", "districtName").populate("blockId", "blockName").lean() : [],
    District.find({ _id: { $in: [...new Set(students.map(s => String(s.districtId)).filter(Boolean))] } }).lean(),
    Block.find({ _id: { $in: [...new Set(students.map(s => String(s.blockDistrictId)).filter(Boolean))] } }).lean(),
  ]);

  const schoolById = new Map(schools.map(school => [String(school._id), school]));
  const districtById = new Map(districts.map(district => [String(district._id), district]));
  const blockById = new Map(blocks.map(block => [String(block._id), block]));
  const schoolCenter = new Map();
  for (const pref of schoolPrefs) {
    const key = String(pref.schoolId);
    if (!schoolCenter.has(key) && pref.examinationCenter) schoolCenter.set(key, String(pref.examinationCenter));
  }
  const blockCenter = new Map();
  for (const pref of blockPrefs) {
    const key = String(pref.schoolId);
    const id = pref.preference1 || pref.preference2 || pref.otherBlockPreference;
    if (id) blockCenter.set(key, String(id));
  }

  const allocation = new Map(centers.map(c => [String(c._id), 0]));
  const schoolCenterAllocation = new Map();
  const pendingByBlock = new Map();

  const getSchoolIdentity = (student) => {
    const schoolId = student.schoolDistrictId ? String(student.schoolDistrictId) : "";
    const school = schoolId ? schoolById.get(schoolId) : null;
    const schoolName = school?.schoolName || student.schoolNameManual || "School not recorded";
    const key = schoolId ? `school:${schoolId}` : `manual:${String(student.districtId || "")}:${String(student.blockDistrictId || "")}:${schoolName.trim().toLowerCase()}`;
    return {
      key,
      school: schoolName,
      district: school?.districtId?.districtName || districtById.get(String(student.districtId))?.districtName || "",
      block: school?.blockId?.blockName || blockById.get(String(student.blockDistrictId))?.blockName || "",
    };
  };

  const addSchoolAllocation = (student, center) => {
    const school = getSchoolIdentity(student);
    const centerId = String(center._id);
    const key = `${school.key}|${centerId}`;
    const existing = schoolCenterAllocation.get(key) || {
      district: school.district || center.districtName || "",
      block: school.block || center.blockName || "",
      school: school.school,
      centers: center.examinationCenter || "",
      examinationCenterDistrict: center.districtName || "",
      examinationCenterBlock: center.blockName || "",
      examType,
      _schoolKey: school.key,
      _centerId: centerId,
    };
    existing._count = (existing._count || 0) + 1;
    schoolCenterAllocation.set(key, existing);
  };

  for (const student of students) {
    const schoolKey = student.schoolDistrictId ? String(student.schoolDistrictId) : "";
    const preferredId = schoolCenter.get(schoolKey) || blockCenter.get(schoolKey);
    if (preferredId && centerById.has(preferredId)) {
      const center = centerById.get(preferredId);
      allocation.set(preferredId, (allocation.get(preferredId) || 0) + 1);
      addSchoolAllocation(student, center);
      continue;
    }
    const blockKey = String(student.blockDistrictId || "");
    if (!pendingByBlock.has(blockKey)) pendingByBlock.set(blockKey, []);
    pendingByBlock.get(blockKey).push(student);
  }

  // Allocate non-preference students to the least-loaded active center in their own block.
  for (const [blockId, pending] of pendingByBlock) {
    const blockCenters = centers.filter(c => String(c.blockId) === blockId);
    if (!blockCenters.length) continue;
    const counts = new Map(blockCenters.map(c => [String(c._id), allocation.get(String(c._id)) || 0]));
    for (const student of pending) {
      const target = blockCenters.reduce((best, current) =>
        counts.get(String(current._id)) < counts.get(String(best._id)) ? current : best
      );
      const id = String(target._id);
      counts.set(id, counts.get(id) + 1);
      allocation.set(id, counts.get(id));
      addSchoolAllocation(student, target);
    }
  }

  const rows = centers.map(center => ({
    districtId: center.districtId,
    district: center.districtName || "",
    blockId: center.blockId,
    block: center.blockName || "",
    examinationCenterId: center._id,
    examinationCenter: center.examinationCenter,
    examType,
    capacity: Number(center.examinationCenterCapacity || 0),
    studentsAllocation: allocation.get(String(center._id)) || 0,
  }));

  const assignedTotal = rows.reduce((sum, row) => sum + row.studentsAllocation, 0);
  if (students.length > assignedTotal) {
    const blocksWithoutCenters = [...pendingByBlock.keys()].filter(blockId => !centers.some(c => String(c.blockId) === blockId));
    if (blocksWithoutCenters.length) {
      const missingBlocks = await Block.find({ _id: { $in: blocksWithoutCenters } }).populate("districtId", "districtName").lean();
      const missingBlockMap = new Map(missingBlocks.map(block => [String(block._id), block]));
      for (const blockId of blocksWithoutCenters) {
        const block = missingBlockMap.get(blockId);
        const count = (pendingByBlock.get(blockId) || []).length;
        rows.push({
          districtId: block?.districtId?._id || block?.districtId || null,
          district: block?.districtId?.districtName || "",
          blockId,
          block: block?.blockName || "",
          examinationCenterId: `unassigned-${blockId}`,
          examinationCenter: "No active center available in this block",
          examType,
          capacity: 0,
          studentsAllocation: count,
          unassigned: true,
        });
      }
    }
  }

  const schoolRows = [...schoolCenterAllocation.values()]
    .map(({ _schoolKey, _centerId, _count, ...row }) => row)
    .sort((a, b) => a.district.localeCompare(b.district) || a.block.localeCompare(b.block) ||
      a.school.localeCompare(b.school) || a.centers.localeCompare(b.centers));

  res.json(new ApiResponse(200, {
    examType,
    totalStudents: students.length,
    totalCapacity: rows.reduce((sum, row) => sum + row.capacity, 0),
    totalAllocated: rows.filter(row => !row.unassigned).reduce((sum, row) => sum + row.studentsAllocation, 0),
    unassignedStudents: rows.filter(row => row.unassigned).reduce((sum, row) => sum + row.studentsAllocation, 0),
    rows,
    schoolRows,
  }, "Allocation report fetched"));
});
