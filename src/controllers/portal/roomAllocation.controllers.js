import mongoose from "mongoose";
import PDFDocument from "pdfkit";
import path from "path";
import { fileURLToPath } from "url";
import { District } from "../../models/portal/district.models.js";
import { ExaminationCenter } from "../../models/portal/examinationCenter.models.js";
import { AdmitCard } from "../../models/portal/admitCard.models.js";
import { Student } from "../../models/portal/student.models.js";
import { RoomNumber } from "../../models/portal/roomNumber.models.js";
import { Block } from "../../models/portal/block.models.js";
import { School } from "../../models/portal/school.models.js";
import { ApiError } from "../../utils/api-error.js";
import { asyncHandler } from "../../utils/async-handler.js";
import { createZip } from "../../utils/zip.utils.js";

const EXAM_TYPES = ["HS100", "MB"];
const EXAM_LEVEL = "L1";
const ROOM_CAPACITY = 24;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const getRoomAllocationOptions = asyncHandler(async (req, res) => {
  const districts = await District.find({ isActive: true }).select("_id districtName districtId").sort({ districtName: 1 }).lean();
  const examType = String(req.query.examType || "").toUpperCase();
  if (!EXAM_TYPES.includes(examType)) {
    return res.json({ success: true, data: { districts, centers: [], examinations: [{ value: "L1", label: "Level 1" }], examTypes: [{ value: "HS100", label: "Haryana Super 100" }, { value: "MB", label: "Mission Buniyaad" }] } });
  }
  const filter = { isActive: true, examType };
  if (req.query.districtId && req.query.districtId !== "ALL") filter.districtId = req.query.districtId;
  const centers = await ExaminationCenter.find(filter)
    .select("_id examinationCenter examinationCenterCode districtId districtName blockId blockName examType examLevel")
    .sort({ districtName: 1, examinationCenter: 1 }).lean();
  const centerIds = centers.map((center) => center._id);
  const roomCounts = centerIds.length ? await RoomNumber.aggregate([
    { $match: { examinationCenterId: { $in: centerIds }, examType, examinationLevel: EXAM_LEVEL } },
    { $group: { _id: "$examinationCenterId", totalRooms: { $addToSet: "$roomNumber" }, assignedCount: { $sum: 1 } } },
  ]) : [];
  const countMap = new Map(roomCounts.map((row) => [String(row._id), { totalRooms: row.totalRooms.length, assignedCount: row.assignedCount }]));
  const enriched = centers.map((center) => ({ ...center, totalRooms: countMap.get(String(center._id))?.totalRooms || 0, alreadyAssigned: countMap.get(String(center._id))?.assignedCount || 0 }));
  res.json({ success: true, data: { districts, centers: enriched, examinations: [{ value: "L1", label: "Level 1" }], examTypes: [{ value: "HS100", label: "Haryana Super 100" }, { value: "MB", label: "Mission Buniyaad" }] } });
});

export const initiateRoomNumberAllocation = asyncHandler(async (req, res) => {
  const { districtId = "ALL", examinationLevel = EXAM_LEVEL, centerId = "ALL", examType } = req.body || {};
  if (!EXAM_TYPES.includes(String(examType || "").toUpperCase())) throw new ApiError(400, "Please select a valid exam type (HS100 or MB).");
  if (examinationLevel !== EXAM_LEVEL) throw new ApiError(400, "Only Level 1 room allocation is supported.");
  const centerFilter = { isActive: true };
  if (districtId !== "ALL") {
    if (!mongoose.isValidObjectId(districtId)) throw new ApiError(400, "Invalid district selected.");
    centerFilter.districtId = districtId;
  }
  if (centerId !== "ALL") {
    if (!mongoose.isValidObjectId(centerId)) throw new ApiError(400, "Invalid examination center selected.");
    centerFilter._id = centerId;
  }
  const centers = await ExaminationCenter.find(centerFilter).select("_id examinationCenter examinationCenterCode districtName").sort({ districtName: 1, examinationCenter: 1 }).lean();
  if (!centers.length) throw new ApiError(404, "No examination centers found for the selected filters.");

  let totalAssigned = 0;
  let totalAlreadyAssigned = 0;
  let totalEligible = 0;
  const centerResults = [];

  for (const center of centers) {
    const eligibleCards = await AdmitCard.find({
      examType,
      examinationLevel: EXAM_LEVEL,
      L1ExaminationCenter: center._id,
      admitCardSeen: true,
    }).select("_id studentId l1RollNumber").lean();
    totalEligible += eligibleCards.length;
    if (!eligibleCards.length) {
      centerResults.push({ center: center.examinationCenter, assigned: 0, alreadyAssigned: 0 });
      continue;
    }

    const cardIds = eligibleCards.map((card) => card._id);
    const existing = await RoomNumber.find({ admitCardId: { $in: cardIds } }).select("admitCardId roomNumber").lean();
    const existingIds = new Set(existing.map((row) => String(row.admitCardId)));
    totalAlreadyAssigned += existing.length;
    const pending = eligibleCards.filter((card) => !existingIds.has(String(card._id)))
      .sort((a, b) => String(a.l1RollNumber || "").localeCompare(String(b.l1RollNumber || ""), undefined, { numeric: true }));

    const maxRoomRow = await RoomNumber.findOne({ examinationCenterId: center._id, examType, examinationLevel: EXAM_LEVEL }).sort({ roomNumber: -1 }).select("roomNumber").lean();
    let nextRoom = Number(maxRoomRow?.roomNumber || 0) + 1;
    const docs = pending.map((card, index) => ({
      admitCardId: card._id,
      studentId: card.studentId,
      examType,
      examinationLevel: EXAM_LEVEL,
      examinationCenterId: center._id,
      roomNumber: nextRoom + Math.floor(index / ROOM_CAPACITY),
    }));
    if (docs.length) {
      try { await RoomNumber.insertMany(docs, { ordered: false }); }
      catch (error) {
        if (error?.code !== 11000 && !error?.writeErrors?.every((item) => item?.code === 11000)) throw error;
      }
    }
    totalAssigned += pending.length;
    centerResults.push({ center: center.examinationCenter, assigned: pending.length, alreadyAssigned: existing.length });
  }

  res.json({ success: true, message: `Room allocation completed. ${totalAssigned} new student(s) assigned; existing assignments were retained.`, data: { totalEligible, totalAssigned, totalAlreadyAssigned, roomCapacity: ROOM_CAPACITY, centers: centerResults } });
});

const makeRoomPdf = async ({ center, district, block, roomNumber, rows }) => new Promise((resolve, reject) => {
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margins: { top: 28, bottom: 28, left: 24, right: 24 } });
  const chunks = [];
  doc.on("data", (chunk) => chunks.push(chunk));
  doc.on("end", () => resolve(Buffer.concat(chunks)));
  doc.on("error", reject);

  const drawHeader = () => {
    const brandingDir = path.resolve(__dirname, "../../../public/branding");
    const vikalpaLogo = path.join(brandingDir, "vikalpalogo.png");
    const haryanaLogo = path.join(brandingDir, "haryana.png");
    // Place the requested branding marks at the top-left and top-right of every PDF page.
    try { doc.image(haryanaLogo, 26, 18, { fit: [58, 52], align: "center", valign: "center" }); } catch {}
    try { doc.image(vikalpaLogo, doc.page.width - 84, 18, { fit: [58, 52], align: "center", valign: "center" }); } catch {}
    doc.font("Helvetica-Bold").fontSize(16)
      .text("Haryana Super 100 Attendance Sheet", 94, 25, { width: doc.page.width - 188, align: "center", lineBreak: false });
    doc.moveDown(0.35).fontSize(10).text(`Examination Center: ${center.examinationCenter || "-"}    Center Code: ${center.examinationCenterCode || "-"}`, { align: "center" });
    doc.text(`District: ${district?.districtName || center.districtName || "-"} (${district?.districtId || "-"})    Block: ${block?.blockName || center.blockName || "-"} (${block?.blockId || "-"})`, { align: "center" });
    doc.moveDown(0.5).fontSize(11).text(`Room Number: ${roomNumber}`, { align: "center" });
    doc.moveDown(0.5);
    const widths = [28, 48, 76, 112, 112, 75, 145, 58, 115];
    const headers = ["#", "Roll #", "SRN", "Name", "Father", "Block", "School", "Paper Code", "Signature"];
    let x = 24; const y = doc.y; const h = 27;
    headers.forEach((label, i) => {
      doc.rect(x, y, widths[i], h).fillAndStroke("#e8edf5", "#333");
      doc.fillColor("#111").font("Helvetica-Bold").fontSize(8).text(label, x + 3, y + 9, { width: widths[i] - 6, align: "center", lineBreak: false });
      x += widths[i];
    });
    doc.y = y + h;
    doc._attendanceWidths = widths;
  };
  drawHeader();
  rows.forEach((row, index) => {
    const schoolName = String(row.school?.schoolName || row.student?.schoolNameManual || "-");
    const schoolColumnIndex = 6;
    const schoolTextWidth = doc._attendanceWidths[schoolColumnIndex] - 10;

    // Measure the full school name at the existing column width. Only the row height
    // grows when the name needs additional wrapped lines; column widths stay unchanged.
    doc.font("Helvetica").fontSize(7.5);
    const schoolTextHeight = doc.heightOfString(schoolName, {
      width: schoolTextWidth,
      lineGap: 1,
      paragraphGap: 0,
    });
    const rowHeight = Math.max(25, Math.ceil(schoolTextHeight + 12));

    if (doc.y + rowHeight > doc.page.height - 28) {
      doc.addPage();
      drawHeader();
    }

    const values = [
      String(index + 1),
      row.admitCard?.l1RollNumber || "-",
      row.student?.studentSrn || "-",
      row.student?.name || "-",
      row.student?.fatherName || "-",
      row.block?.blockName || "-",
      schoolName,
      "",
      "",
    ];
    let x = 24;
    const y = doc.y;
    values.forEach((value, i) => {
      const cellWidth = doc._attendanceWidths[i];
      doc.rect(x, y, cellWidth, rowHeight).stroke("#555");
      doc.font("Helvetica").fontSize(7.5).fillColor("#111");
      if (i === schoolColumnIndex) {
        doc.text(String(value), x + 5, y + 6, {
          width: cellWidth - 10,
          height: rowHeight - 10,
          lineGap: 1,
          paragraphGap: 0,
          ellipsis: false,
        });
      } else if (value !== "") {
        doc.text(String(value), x + 3, y + Math.max(6, (rowHeight - 9) / 2), {
          width: cellWidth - 6,
          height: 12,
          ellipsis: true,
          lineBreak: false,
        });
      }
      x += cellWidth;
    });
    doc.y = y + rowHeight;
  });
  doc.end();
});

export const listHs100AttendanceDistricts = asyncHandler(async (_req, res) => {
  const districts = await District.find({ isActive: true }).select("_id districtName districtId").sort({ districtName: 1 }).lean();
  res.json({ success: true, data: districts });
});

export const listHs100AttendanceCenters = asyncHandler(async (req, res) => {
  const { districtId } = req.query;
  if (!districtId) throw new ApiError(400, "District is required.");
  const centers = await ExaminationCenter.find({ isActive: true, districtId, examType: "HS100" })
    .select("_id examinationCenter examinationCenterCode districtName blockName")
    .sort({ examinationCenter: 1 }).lean();
  res.json({ success: true, data: centers });
});


const makeBlankAttendanceTemplate = async ({ center, district, block }) => new Promise((resolve, reject) => {
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margins: { top: 28, bottom: 24, left: 24, right: 24 } });
  const chunks = [];
  doc.on("data", (chunk) => chunks.push(chunk));
  doc.on("end", () => resolve(Buffer.concat(chunks)));
  doc.on("error", reject);

  const brandingDir = path.resolve(__dirname, "../../../public/branding");
  const vikalpaLogo = path.join(brandingDir, "vikalpalogo.png");
  const haryanaLogo = path.join(brandingDir, "haryana.png");
  try { doc.image(haryanaLogo, 26, 18, { fit: [58, 52], align: "center", valign: "center" }); } catch {}
  try { doc.image(vikalpaLogo, doc.page.width - 84, 18, { fit: [58, 52], align: "center", valign: "center" }); } catch {}

  doc.font("Helvetica-Bold").fontSize(16)
    .text("Haryana Super 100 Attendance Sheet", 94, 25, { width: doc.page.width - 188, align: "center", lineBreak: false });
  doc.fontSize(10)
    .text(`Examination Center: ${center.examinationCenter || "-"}    Center Code: ${center.examinationCenterCode || "-"}`, { align: "center" });
  doc.text(`District: ${district?.districtName || center.districtName || "-"} (${district?.districtId || "-"})    Block: ${block?.blockName || center.blockName || "-"} (${block?.blockId || "-"})`, { align: "center" });
  doc.moveDown(0.5).fontSize(11).text("Room Number: ____________________", { align: "center" });
  doc.moveDown(0.5);

  const widths = [28, 48, 76, 112, 112, 75, 145, 58, 115];
  const headers = ["#", "Roll #", "SRN", "Name", "Father", "Block", "School", "Paper Code", "Signature"];
  const tableX = 24;
  const headerY = doc.y;
  const headerHeight = 27;
  let x = tableX;
  headers.forEach((label, i) => {
    doc.rect(x, headerY, widths[i], headerHeight).fillAndStroke("#e8edf5", "#333");
    doc.fillColor("#111").font("Helvetica-Bold").fontSize(8)
      .text(label, x + 3, headerY + 9, { width: widths[i] - 6, align: "center", lineBreak: false });
    x += widths[i];
  });

  const rowHeight = 25;
  const bottom = doc.page.height - 24;
  const available = Math.max(0, Math.floor((bottom - (headerY + headerHeight)) / rowHeight));
  doc.y = headerY + headerHeight;
  for (let row = 0; row < available; row += 1) {
    x = tableX;
    const y = doc.y;
    widths.forEach((width, index) => {
      doc.rect(x, y, width, rowHeight).stroke("#555");
      x += width;
    });
    doc.y = y + rowHeight;
  }
  doc.end();
});

export const downloadHs100AttendanceTemplate = asyncHandler(async (req, res) => {
  const { districtId, centerId } = req.query;
  if (!districtId || !centerId) throw new ApiError(400, "District and examination center are required.");
  const center = await ExaminationCenter.findOne({ _id: centerId, districtId, isActive: true, examType: "HS100" }).lean();
  if (!center) throw new ApiError(404, "HS100 examination center not found.");
  const [district, block] = await Promise.all([
    District.findById(center.districtId).select("districtName districtId").lean(),
    Block.findById(center.blockId).select("blockName blockId").lean(),
  ]);
  const pdf = await makeBlankAttendanceTemplate({ center, district, block });
  const safeName = String(center.examinationCenter || "center").trim().replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "center";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}-Attendance-Sheet-Template.pdf"`);
  res.setHeader("Content-Length", pdf.length);
  res.send(pdf);
});

export const downloadHs100AttendanceSheets = asyncHandler(async (req, res) => {
  const { districtId, centerId } = req.query;
  if (!districtId || !centerId) throw new ApiError(400, "District and examination center are required.");
  const center = await ExaminationCenter.findOne({ _id: centerId, districtId, isActive: true }).lean();
  if (!center) throw new ApiError(404, "Examination center not found.");
  const district = await District.findById(center.districtId).select("districtName districtId").lean();
  const [block, assignments] = await Promise.all([
    Block.findById(center.blockId).select("blockName blockId").lean(),
    RoomNumber.find({ examinationCenterId: center._id, examType: "HS100", examinationLevel: EXAM_LEVEL })
      .populate({ path: "admitCardId", select: "l1RollNumber" })
      .populate({ path: "studentId", select: "studentSrn name fatherName schoolDistrictId schoolNameManual blockDistrictId" })
      .sort({ roomNumber: 1, createdAt: 1 }).lean(),
  ]);
  if (!assignments.length) throw new ApiError(404, "No room allocation found for this examination center.");
  const schoolIds = [...new Set(assignments.map((row) => row.studentId?.schoolDistrictId).filter(Boolean).map(String))];
  const blockIds = [...new Set(assignments.map((row) => row.studentId?.blockDistrictId).filter(Boolean).map(String))];
  const [schools, blocks] = await Promise.all([
    School.find({ _id: { $in: schoolIds } }).select("schoolName").lean(),
    Block.find({ _id: { $in: blockIds } }).select("blockName").lean(),
  ]);
  const schoolMap = new Map(schools.map((item) => [String(item._id), item]));
  const blockMap = new Map(blocks.map((item) => [String(item._id), item]));
  const grouped = new Map();
  for (const assignment of assignments) {
    if (!assignment.studentId || !assignment.admitCardId) continue;
    const key = String(assignment.roomNumber);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({
      ...assignment,
      student: assignment.studentId,
      admitCard: assignment.admitCardId,
      school: schoolMap.get(String(assignment.studentId.schoolDistrictId)) || null,
      block: blockMap.get(String(assignment.studentId.blockDistrictId)) || null,
    });
  }
  const files = [];
  for (const [roomNumber, rows] of grouped) {
    rows.sort((a, b) => String(a.admitCard?.l1RollNumber || "").localeCompare(String(b.admitCard?.l1RollNumber || ""), undefined, { numeric: true }));
    const data = await makeRoomPdf({ center, district, block, roomNumber, rows });
    const safeCenterName = String(center.examinationCenter || "center")
      .trim()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "") || "center";
    files.push({ name: `${safeCenterName}-Room-${roomNumber}.pdf`, data });
  }
  const zip = createZip(files);
  res.setHeader("Content-Type", "application/zip");
  const safeCenterName = String(center.examinationCenter || "center")
    .trim()
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-|-$/g, "") || "center";
  res.setHeader("Content-Disposition", `attachment; filename="HS100-Att.Sheets-${safeCenterName}.zip"`);
  res.setHeader("Content-Length", zip.length);
  res.send(zip);
});
