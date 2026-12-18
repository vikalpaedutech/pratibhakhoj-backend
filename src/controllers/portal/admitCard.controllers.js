import mongoose from "mongoose";
import XLSX from "xlsx";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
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
import { readExamSettings } from "./examController.controllers.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";
import { getObjectBufferForSpacesKey } from "../../utils/space.utils.js";

// In-memory generation progress and failure reports for the active application process.
const admitCardGenerationJobs = new Map();
const updateGenerationJob = (jobId, patch) => {
  if (!jobId || !admitCardGenerationJobs.has(jobId)) return;
  Object.assign(admitCardGenerationJobs.get(jobId), patch, { updatedAt: new Date().toISOString() });
};

export const listSchedules = asyncHandler(async (_req, res) => {
  const rows = await ExaminationSchedule.find().populate("districtId", "districtName districtId").sort({ examDate: 1 });
  res.json(new ApiResponse(200, rows, "Schedules fetched"));
});
export const saveSchedule = asyncHandler(async (req, res) => {
  const { examinationLevel, examType, examDate, districtId } = req.body;
  const reportingTime = String(req.body.reportingTime || "").trim();
  const examTime = String(req.body.examTime || "").trim();
  if (!examinationLevel || !["MB", "HS100"].includes(examType) || !examDate || (!mongoose.isValidObjectId(districtId) && districtId !== "ALL")) {
    throw new ApiError(400, "examinationLevel, valid examType, examDate and districtId are required");
  }
  if (reportingTime.length > 100 || examTime.length > 150) {
    throw new ApiError(400, "Reporting Time must be 100 characters or fewer and Exam Time 150 characters or fewer");
  }

  const districts = districtId === "ALL"
    ? await District.find().select("_id districtName districtId").lean()
    : [await District.findById(districtId).select("_id districtName districtId").lean()];
  if (!districts.length || districts.some((district) => !district)) throw new ApiError(404, "District not found");

  const rows = await Promise.all(districts.map((district) => ExaminationSchedule.findOneAndUpdate(
    { examinationLevel: String(examinationLevel).trim(), examType, districtId: district._id },
    { $set: {
      examinationLevel: String(examinationLevel).trim(),
      examType,
      examDate: new Date(examDate),
      districtId: district._id,
      reportingTime,
      examTime,
      isActive: req.body.isActive !== false,
    } },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
  ).populate("districtId", "districtName districtId")));

  res.json(new ApiResponse(200, districtId === "ALL" ? rows : rows[0], districtId === "ALL" ? `Schedule saved for ${rows.length} districts` : "Schedule saved"));
});

export const updateSchedule = asyncHandler(async (req, res) => {
  const { examinationLevel, examType, examDate, districtId } = req.body;
  const reportingTime = String(req.body.reportingTime || "").trim();
  const examTime = String(req.body.examTime || "").trim();
  if (!examinationLevel || !["MB", "HS100"].includes(examType) || !examDate || !mongoose.isValidObjectId(districtId)) {
    throw new ApiError(400, "examinationLevel, valid examType, examDate and districtId are required");
  }
  if (reportingTime.length > 100 || examTime.length > 150) {
    throw new ApiError(400, "Reporting Time must be 100 characters or fewer and Exam Time 150 characters or fewer");
  }
  const row = await ExaminationSchedule.findByIdAndUpdate(req.params.id, {
    $set: {
      examinationLevel: String(examinationLevel).trim(),
      examType,
      examDate: new Date(examDate),
      districtId,
      reportingTime,
      examTime,
      isActive: req.body.isActive !== false,
    }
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
// Build the same capacity-aware allocation plan used by the "Revised Allocation"
// worksheet. The plan is calculated over the complete eligible student set for the
// selected generation scope before any admit-card records are created or updated.
const buildRevisedAllocationPlan = (students, centers, schoolPrefs, blockPrefs, schoolById = new Map()) => {
  const centerById = new Map(centers.map(center => [String(center._id), center]));
  const schoolCenter = new Map();
  for (const pref of schoolPrefs) {
    const key = String(pref.schoolId);
    if (!schoolCenter.has(key) && pref.examinationCenter) {
      schoolCenter.set(key, String(pref.examinationCenter));
    }
  }
  const blockCenter = new Map();
  for (const pref of blockPrefs) {
    const key = String(pref.schoolId);
    const id = pref.preference1 || pref.preference2 || pref.otherBlockPreference;
    if (id) blockCenter.set(key, String(id));
  }

  const allocationCounts = new Map(centers.map(center => [String(center._id), 0]));
  const studentCenter = new Map();
  const pendingByBlock = new Map();

  const getSchoolIdentity = (student) => {
    const schoolId = student.schoolDistrictId ? String(student.schoolDistrictId) : "";
    const school = schoolId ? schoolById.get(schoolId) : null;
    const schoolName = school?.schoolName || student.schoolNameManual || "School not recorded";
    const key = schoolId
      ? `school:${schoolId}`
      : `manual:${String(student.districtId || "")}:${String(student.blockDistrictId || "")}:${schoolName.trim().toLowerCase()}`;
    return { key, schoolName };
  };

  // First preserve every valid preference, establishing the initial center loads.
  for (const student of students) {
    const schoolKey = student.schoolDistrictId ? String(student.schoolDistrictId) : "";
    const preferredId = schoolCenter.get(schoolKey) || blockCenter.get(schoolKey);
    if (preferredId && centerById.has(preferredId)) {
      allocationCounts.set(preferredId, (allocationCounts.get(preferredId) || 0) + 1);
      studentCenter.set(String(student._id), preferredId);
      continue;
    }

    const blockId = String(student.blockDistrictId || "");
    if (!pendingByBlock.has(blockId)) pendingByBlock.set(blockId, new Map());
    const schoolGroups = pendingByBlock.get(blockId);
    const identity = getSchoolIdentity(student);
    if (!schoolGroups.has(identity.key)) {
      schoolGroups.set(identity.key, { schoolName: identity.schoolName, students: [] });
    }
    schoolGroups.get(identity.key).students.push(student);
  }

  // Match the "Allocation Report Revised" worksheet: allocate each non-preferred
  // school as one indivisible group, largest schools first, to the currently
  // least-loaded active center in that school's own block.
  const centersByBlock = new Map();
  for (const center of centers) {
    const blockId = String(center.blockId || "");
    if (!centersByBlock.has(blockId)) centersByBlock.set(blockId, []);
    centersByBlock.get(blockId).push(center);
  }

  for (const [blockId, schoolGroups] of pendingByBlock) {
    const blockCenters = centersByBlock.get(blockId) || [];
    if (!blockCenters.length) continue;

    const orderedGroups = [...schoolGroups.values()].sort((a, b) =>
      b.students.length - a.students.length ||
      a.schoolName.localeCompare(b.schoolName)
    );

    for (const group of orderedGroups) {
      const target = blockCenters.reduce((best, current) =>
        (allocationCounts.get(String(current._id)) || 0) <
          (allocationCounts.get(String(best._id)) || 0) ? current : best
      );
      const targetId = String(target._id);
      allocationCounts.set(targetId, (allocationCounts.get(targetId) || 0) + group.students.length);
      for (const student of group.students) {
        studentCenter.set(String(student._id), targetId);
      }
    }
  }

  return studentCenter;
};

const performAdmitCardGeneration = async (req, res) => {
  const { examType, examinationLevel = "L1", districtId = "ALL", blockId = "ALL" } = req.body;
  if (!["MB", "HS100"].includes(examType)) throw new ApiError(400, "Select a valid examType");
  if (!["L1", "L2", "L3"].includes(examinationLevel)) throw new ApiError(400, "Invalid examinationLevel");
  if (districtId !== "ALL" && !mongoose.isValidObjectId(districtId)) throw new ApiError(400, "Invalid district");
  if (blockId !== "ALL" && !mongoose.isValidObjectId(blockId)) throw new ApiError(400, "Invalid block");

  const progressJobId = String(req.body.progressJobId || "");
  if (progressJobId) {
    admitCardGenerationJobs.set(progressJobId, {
      jobId: progressJobId, status: "preparing", totalRegistrations: 0, processed: 0,
      created: 0, updated: 0, skipped: 0, failed: 0, districts: [], failures: [],
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  }

  const scheduleQuery = { examType, examinationLevel, isActive: true };
  if (districtId !== "ALL") scheduleQuery.districtId = districtId;
  const schedules = await ExaminationSchedule.find(scheduleQuery).lean();
  if (!schedules.length) throw new ApiError(400, "No active examination schedule found for the selected scope");
  const scheduleByDistrict = new Map(schedules.map(schedule => [String(schedule.districtId), schedule]));

  const studentQuery = { examType, isActive: true };
  if (districtId !== "ALL") studentQuery.districtId = districtId;
  if (blockId !== "ALL") studentQuery.blockDistrictId = blockId;
  const allocationStatus = req.body.allocationStatus === "NOT_ALLOCATED" ? "NOT_ALLOCATED" : "ALL";
  // For targeted generation, exclude students who already have an admit-card
  // record for this exam type and examination level at the database query stage.
  // This avoids loading/reprocessing already allocated students.
  if (allocationStatus === "NOT_ALLOCATED") {
    const alreadyAllocatedStudentIds = await AdmitCard.find({ examType, examinationLevel })
      .distinct("studentId");
    studentQuery._id = { $nin: alreadyAllocatedStudentIds };
  }
  const students = await Student.find(studentQuery)
    .select("_id name studentSrn districtId blockDistrictId schoolDistrictId schoolNameManual examType")
    .sort({ districtId: 1, blockDistrictId: 1, name: 1, studentSrn: 1 }).collation({ locale: "en", strength: 2 }).lean();

  if (!students.length) {
    updateGenerationJob(progressJobId, { status: "completed", totalRegistrations: 0, processed: 0 });
    return res.json(new ApiResponse(200, {
      totalVerifiedStudents: 0, totalRegistrations: 0, created: 0, updated: 0, skipped: 0, failed: 0,
    }, "No active students found for the selected scope"));
  }

  const districtDocsForProgress = await District.find({
    _id: { $in: [...new Set(students.map(student => String(student.districtId)).filter(Boolean))] }
  }).select("_id districtName").lean();
  const districtNameByIdForProgress = new Map(districtDocsForProgress.map(d => [String(d._id), d.districtName]));
  const districtProgress = new Map();
  for (const student of students) {
    const id = String(student.districtId || "unknown");
    if (!districtProgress.has(id)) districtProgress.set(id, {
      districtId: id, districtName: districtNameByIdForProgress.get(id) || "Unknown District",
      total: 0, processed: 0, allocated: 0, failed: 0,
    });
    districtProgress.get(id).total++;
  }
  updateGenerationJob(progressJobId, {
    status: "processing", totalRegistrations: students.length,
    districts: [...districtProgress.values()],
  });

  const schoolIds = [...new Set(students.map(student => student.schoolDistrictId).filter(Boolean).map(String))];
  const [centers, schoolPrefs, blockPrefs, schools] = await Promise.all([
    ExaminationCenter.find({ isActive: true, examType })
      .sort({ districtName: 1, blockName: 1, examinationCenter: 1 }).lean(),
    schoolIds.length
      ? SchoolPreference.find({ schoolId: { $in: schoolIds } }).sort({ updatedAt: -1 }).lean()
      : [],
    schoolIds.length
      ? BlockSchoolCenterPreference.find({ schoolId: { $in: schoolIds }, program: examType }).lean()
      : [],
    schoolIds.length
      ? School.find({ _id: { $in: schoolIds } }).select("_id schoolName").lean()
      : [],
  ]);

  const schoolById = new Map(schools.map(school => [String(school._id), school]));
  const assignedCenterByStudent = buildRevisedAllocationPlan(
    students, centers, schoolPrefs, blockPrefs, schoolById
  );
  const centerById = new Map(centers.map(center => [String(center._id), center]));
  const blockIds = [...new Set(students.map(student => String(student.blockDistrictId)).filter(Boolean))];
  const blocks = await Block.find({ _id: { $in: blockIds } }).select("_id blockId blockName").lean();
  const blockById = new Map(blocks.map(block => [String(block._id), block]));

  // Roll number format: 27 + 3-digit block ID + 2-digit center-in-block + 3-digit student sequence.
  // Center sequence is zero-based and padded to two digits (00, 01, ...).
  // Student sequence restarts at 001 for each center and students are sorted by name.
  const studentsByCenter = new Map();
  for (const student of students) {
    const assignedCenterId = assignedCenterByStudent.get(String(student._id));
    // Only students with an active schedule participate in the generated roll sequence.
    if (!assignedCenterId || !scheduleByDistrict.has(String(student.districtId))) continue;
    if (!studentsByCenter.has(assignedCenterId)) studentsByCenter.set(assignedCenterId, []);
    studentsByCenter.get(assignedCenterId).push(student);
  }

  const rollNumberByStudent = new Map();
  // When generating only unallocated students, append their sequence after the
  // highest existing roll-number sequence at each assigned center. This keeps
  // existing roll numbers stable and prevents collisions.
  const existingSequenceByCenter = new Map();
  if (allocationStatus === "NOT_ALLOCATED") {
    const existingCenterCards = await AdmitCard.find({ examType, examinationLevel })
      .select("L1ExaminationCenter l1RollNumber").lean();
    for (const card of existingCenterCards) {
      const centerId = String(card.L1ExaminationCenter || "");
      const match = String(card.l1RollNumber || "").match(/(\\d{3})$/);
      if (!centerId || !match) continue;
      const sequence = Number(match[1]);
      existingSequenceByCenter.set(centerId, Math.max(existingSequenceByCenter.get(centerId) || 0, sequence));
    }
  }
  for (const [centerId, centerStudents] of studentsByCenter) {
    const center = centerById.get(centerId);
    if (!center || center.centerNumberInBlock === null || center.centerNumberInBlock === undefined) {
      throw new ApiError(400, `Center sequence is not initialized for ${center?.examinationCenter || centerId}. Go to Examination Centers and click "Initiate sequence" for ${examType}.`);
    }
    const centerNumber = Number(center.centerNumberInBlock);
    if (!Number.isInteger(centerNumber) || centerNumber < 0 || centerNumber > 99) {
      throw new ApiError(400, `Invalid centerNumberInBlock for ${center.examinationCenter}. Re-initiate center sequence.`);
    }

    centerStudents.sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), "en", { sensitivity: "base" }) ||
      String(a.studentSrn || "").localeCompare(String(b.studentSrn || ""))
    );
    for (let index = 0; index < centerStudents.length; index++) {
      const student = centerStudents[index];
      const block = blockById.get(String(student.blockDistrictId));
      if (!block) continue;
      const code = blockCode(block);
      const sequence = (existingSequenceByCenter.get(centerId) || 0) + index + 1;
      if (sequence > 999) throw new ApiError(400, `More than 999 students are assigned to ${center.examinationCenter}. The requested roll-number format supports 001-999.`);
      rollNumberByStudent.set(String(student._id), `27${code}${String(centerNumber).padStart(2, "0")}${String(sequence).padStart(3, "0")}`);
    }
  }

  const studentIds = students.map(student => student._id);
  const existingCards = await AdmitCard.find({
    studentId: { $in: studentIds }, examType, examinationLevel,
  }).lean();
  const existingByStudent = new Map(existingCards.map(card => [String(card.studentId), card]));

  const targets = [];
  let skipped = 0;
  for (const student of students) {
    const schedule = scheduleByDistrict.get(String(student.districtId));
    const assignedCenterId = assignedCenterByStudent.get(String(student._id));
    const center = assignedCenterId ? centerById.get(assignedCenterId) : null;
    const l1RollNumber = rollNumberByStudent.get(String(student._id));
    if (!schedule || !center || !l1RollNumber || !student.districtId || !student.blockDistrictId) {
      skipped++;
      continue;
    }
    targets.push({ student, schedule, center, l1RollNumber, existing: existingByStudent.get(String(student._id)) });
  }
  // Students excluded from the generation targets are already accounted for as skipped.
  const targetStudentIds = new Set(targets.map(item => String(item.student._id)));
  for (const student of students) {
    if (targetStudentIds.has(String(student._id))) continue;
    const districtRow = districtProgress.get(String(student.districtId || "unknown"));
    if (districtRow) districtRow.processed++;
  }
  updateGenerationJob(progressJobId, {
    status: "processing", processed: students.length - targets.length, skipped,
    districts: [...districtProgress.values()],
  });

  // Temporarily move existing roll numbers out of the unique index so that
  // name-order changes can safely swap/resequence numbers without duplicate-key conflicts.
  const existingTargets = targets.filter(item => item.existing);
  if (existingTargets.length) {
    await AdmitCard.bulkWrite(existingTargets.map(item => ({
      updateOne: {
        filter: { _id: item.existing._id },
        update: { $set: { l1RollNumber: `TMP-${String(item.existing._id)}` } },
      },
    })), { ordered: true });
  }

  let created = 0, updated = 0, failed = 0;
  const failures = [];
  let processed = students.length - targets.length;
  for (const item of targets) {
    const { student, schedule, center, l1RollNumber, existing } = item;
    try {
      if (existing) {
        const centerChanged = String(existing.L1ExaminationCenter) !== String(center._id);
        const dateChanged = new Date(existing.L1ExaminationDate).getTime() !== new Date(schedule.examDate).getTime();
        const rollChanged = String(existing.l1RollNumber || "") !== l1RollNumber;
        await AdmitCard.updateOne({ _id: existing._id }, { $set: {
          l1RollNumber,
          L1ExaminationDistrict: student.districtId,
          L1ExaminationBlock: student.blockDistrictId,
          L1ExaminationCenter: center._id,
          L1ExaminationDate: schedule.examDate,
          ...(centerChanged || dateChanged || rollChanged ? { L1AdmitCardDownloaded: false } : {}),
        } });
        if (centerChanged || dateChanged || rollChanged) updated++;
        else skipped++;
      } else {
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
      const districtRow = districtProgress.get(String(student.districtId || "unknown"));
      if (districtRow) districtRow.allocated++;
    } catch (error) {
      failed++;
      failures.push({
        studentId: String(student._id), studentSrn: student.studentSrn || "",
        studentName: student.name || "", district: districtNameByIdForProgress.get(String(student.districtId)) || "",
        rollNumber: l1RollNumber || "", center: center?.examinationCenter || "",
        error: error?.message || "Unknown error",
      });
      const districtRow = districtProgress.get(String(student.districtId || "unknown"));
      if (districtRow) districtRow.failed++;
    } finally {
      processed++;
      const districtRow = districtProgress.get(String(student.districtId || "unknown"));
      if (districtRow) districtRow.processed++;
      updateGenerationJob(progressJobId, {
        status: "processing", processed, created, updated, skipped, failed,
        districts: [...districtProgress.values()], failures,
      });
    }
  }


  updateGenerationJob(progressJobId, {
    status: "completed", processed, created, updated, skipped, failed,
    districts: [...districtProgress.values()], failures,
    completedAt: new Date().toISOString(),
  });
  res.json(new ApiResponse(200, {
    totalVerifiedStudents: students.length, totalRegistrations: students.length,
    created, updated, skipped, failed, progressJobId,
  }, "Admit card generation completed using revised school-wise allocation and name-wise roll numbering"));
};

// Start generation as a background task so reverse-proxy/browser request timeouts
// cannot interrupt the admin UI while MongoDB work continues. Progress is read via
// the dedicated polling endpoint until the job reaches completed/failed.
export const generateAdmitCards = asyncHandler(async (req, res) => {
  const progressJobId = String(req.body.progressJobId || "");
  if (!progressJobId) throw new ApiError(400, "progressJobId is required");
  admitCardGenerationJobs.set(progressJobId, {
    jobId: progressJobId, status: "preparing", totalRegistrations: 0, processed: 0,
    created: 0, updated: 0, skipped: 0, failed: 0, districts: [], failures: [],
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });

  const work = performAdmitCardGeneration(req, { json: () => undefined }).catch((error) => {
    updateGenerationJob(progressJobId, {
      status: "failed",
      error: error?.message || "Admit card generation failed",
      completedAt: new Date().toISOString(),
    });
  });
  // Keep a reference on the job object for process-local lifecycle visibility.
  const job = admitCardGenerationJobs.get(progressJobId);
  if (job) job.task = work;
  res.json(new ApiResponse(202, { progressJobId, status: "started" }, "Admit card generation started"));
});

export const listAdmitCards = asyncHandler(async (req, res) => {
  const query = {};
  if (req.query.examType && ["MB", "HS100"].includes(req.query.examType)) query.examType = req.query.examType;
  if (req.query.districtId && mongoose.isValidObjectId(req.query.districtId)) query.L1ExaminationDistrict = req.query.districtId;
  if (req.query.blockId && mongoose.isValidObjectId(req.query.blockId)) query.L1ExaminationBlock = req.query.blockId;
  const studentMatch = {};
  if (req.query.schoolId && mongoose.isValidObjectId(req.query.schoolId)) studentMatch.schoolDistrictId = new mongoose.Types.ObjectId(req.query.schoolId);

  if (req.query.allocationStatus === "NOT_ALLOCATED") {
    const examType = req.query.examType;
    if (!["MB", "HS100"].includes(examType)) {
      return res.json(new ApiResponse(200, [], "Select an exam type to view students without admit-card allocation"));
    }
    const studentQuery = { examType, isActive: true };
    if (req.query.districtId && mongoose.isValidObjectId(req.query.districtId)) studentQuery.districtId = req.query.districtId;
    if (req.query.blockId && mongoose.isValidObjectId(req.query.blockId)) studentQuery.blockDistrictId = req.query.blockId;
    if (studentMatch.schoolDistrictId) studentQuery.schoolDistrictId = studentMatch.schoolDistrictId;
    const allocatedStudentIds = await AdmitCard.find({ examType, examinationLevel: "L1" }).distinct("studentId");
    const students = await Student.find({ ...studentQuery, _id: { $nin: allocatedStudentIds } })
      .select("studentSrn name fatherName examType schoolDistrictId districtId blockDistrictId")
      .sort({ name: 1, studentSrn: 1 }).collation({ locale: "en", strength: 2 }).limit(5000).lean();
    const districtIds = [...new Set(students.map(x => String(x.districtId)).filter(Boolean))];
    const blockIds = [...new Set(students.map(x => String(x.blockDistrictId)).filter(Boolean))];
    const schoolIds = [...new Set(students.map(x => String(x.schoolDistrictId)).filter(Boolean))];
    const [districts, blocks, schools] = await Promise.all([
      District.find({ _id: { $in: districtIds } }).select("districtName").lean(),
      Block.find({ _id: { $in: blockIds } }).select("blockName").lean(),
      School.find({ _id: { $in: schoolIds } }).select("schoolName").lean(),
    ]);
    const districtMap = new Map(districts.map(x => [String(x._id), x.districtName]));
    const blockMap = new Map(blocks.map(x => [String(x._id), x.blockName]));
    const schoolMap = new Map(schools.map(x => [String(x._id), x.schoolName]));
    const rows = students.map(student => ({
      _id: `not-allocated-${student._id}`,
      allocationStatus: "NOT_ALLOCATED",
      l1RollNumber: "-",
      examType,
      studentId: { ...student, schoolName: schoolMap.get(String(student.schoolDistrictId)) || "" },
      L1ExaminationDistrict: { districtName: districtMap.get(String(student.districtId)) || "-" },
      L1ExaminationBlock: { blockName: blockMap.get(String(student.blockDistrictId)) || "-" },
      L1ExaminationCenter: null,
      L1ExaminationDate: null,
      L1AdmitCardDownloaded: false,
    }));
    return res.json(new ApiResponse(200, rows, "Students without admit-card allocation fetched"));
  }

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
  rows = rows.map(row => ({ ...row, allocationStatus: "ALLOCATED", studentId: row.studentId ? { ...row.studentId, schoolName: schoolMap.get(String(row.studentId.schoolDistrictId)) || "" } : null }));
  res.json(new ApiResponse(200, rows, "Admit cards fetched"));
});

// Export only students who already have an admit-card allocation/roll number.
// The filters intentionally mirror the generated-admit-card listing.
export const exportGeneratedAdmitCards = asyncHandler(async (req, res) => {
  const query = {};
  if (req.query.examType && ["MB", "HS100"].includes(req.query.examType)) query.examType = req.query.examType;
  if (req.query.districtId && mongoose.isValidObjectId(req.query.districtId)) query.L1ExaminationDistrict = req.query.districtId;
  if (req.query.blockId && mongoose.isValidObjectId(req.query.blockId)) query.L1ExaminationBlock = req.query.blockId;

  const headers = ["_id", "l1RollNumber", "studentSrn", "name", "fatherName", "district", "block", "school", "examination center", "exam center code", "examinationdistrict", "examinationblock"];
  // Cursor-based export avoids loading every district's admit cards in one Mongo query.
  const cursor = AdmitCard.find(query)
    .select("_id l1RollNumber studentId L1ExaminationCenter L1ExaminationDistrict L1ExaminationBlock")
    .populate({ path: "studentId", select: "studentSrn name fatherName districtId blockDistrictId schoolDistrictId schoolNameManual", populate: [
      { path: "districtId", select: "districtName" }, { path: "blockDistrictId", select: "blockName" }, { path: "schoolDistrictId", select: "schoolName" }
    ] })
    .populate("L1ExaminationCenter", "examinationCenter examinationCenterCode")
    .populate("L1ExaminationDistrict", "districtName")
    .populate("L1ExaminationBlock", "blockName")
    .sort({ createdAt: 1 }).lean().cursor({ batchSize: 500 });

  const rows = [];
  const schoolFilter = req.query.schoolId && mongoose.isValidObjectId(req.query.schoolId) ? String(req.query.schoolId) : "";
  try {
    for await (const card of cursor) {
      const student = card.studentId || {};
      if (schoolFilter && String(student.schoolDistrictId?._id || "") !== schoolFilter) continue;
      const center = card.L1ExaminationCenter || {};
      rows.push([
        String(card._id || ""), card.l1RollNumber || "", student.studentSrn || "", student.name || "", student.fatherName || "",
        student.districtId?.districtName || "", student.blockDistrictId?.blockName || "",
        student.schoolDistrictId?.schoolName || student.schoolNameManual || "", center.examinationCenter || "",
        center.examinationCenterCode || "", card.L1ExaminationDistrict?.districtName || "", card.L1ExaminationBlock?.blockName || ""
      ]);
    }
  } finally { await cursor.close().catch(() => {}); }

  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  worksheet["!cols"] = headers.map((header, index) => ({ wch: Math.min(40, Math.max(header.length + 2, ...rows.slice(0, 500).map(row => String(row[index] ?? "").length + 2), 12)) }));
  worksheet["!autofilter"] = { ref: `A1:L${Math.max(rows.length + 1, 1)}` };
  XLSX.utils.book_append_sheet(workbook, worksheet, "Generated Admit Cards");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx", compression: true });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="generated-admit-cards-report.xlsx"');
  res.setHeader("Content-Length", buffer.length);
  res.send(buffer);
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

const findPublicAdmitCard = async (srn, requestedExamType = "HS100") => {
  const examType = String(requestedExamType || "HS100").toUpperCase();
  if (!["MB", "HS100"].includes(examType)) throw new ApiError(400, "Please select a valid exam type");
  const settings = await readExamSettings();
  if (settings.admitCardControls?.[examType]?.enabled !== true) {
    throw new ApiError(403, `${examType === "MB" ? "Mission Buniyaad" : "Haryana Super 100"} L1 admit card is not live yet.`);
  }
  const normalized = String(srn || "").trim();
  if (!/^\d{10}$/.test(normalized)) throw new ApiError(400, "Please enter a valid 10-digit SRN");
  const student = await Student.findOne({ studentSrn: normalized, examType })
    .populate("districtId", "districtName districtId")
    .populate("blockDistrictId", "blockName blockId")
    .populate("schoolDistrictId", "schoolName")
    .lean();
  if (!student) throw new ApiError(404, `No ${examType === "MB" ? "Mission Buniyaad Class 8" : "Haryana Super 100 Class 10"} registration found for this SRN`);
  const expectedClass = examType === "MB" ? 8 : 10;
  if (Number(student.classOfStudent) !== expectedClass) {
    throw new ApiError(404, `No ${examType === "MB" ? "Mission Buniyaad Class 8" : "Haryana Super 100 Class 10"} registration found for this SRN`);
  }
  const verificationStatus = String(student.verificationStatus || (student.isVerified ? "Verified" : "Pending"));
  if (verificationStatus !== "Verified") return { student, card: null, notLive: false, verificationStatus, examType };
  const card = await AdmitCard.findOne({ studentId: student._id, examType, examinationLevel: "L1" })
    .populate("L1ExaminationCenter", "examinationCenter examinationCenterCode blockName")
    .lean();
  if (!card) throw new ApiError(404, "Your L1 admit card has not been generated yet. Please contact your school.");
  return { student, card, notLive: false, verificationStatus, examType };
};

export const lookupPublicHs100AdmitCard = asyncHandler(async (req, res) => {
  const examType = String(req.body.examType || "HS100").toUpperCase();
  const { student, card, notLive, verificationStatus } = await findPublicAdmitCard(req.body.srn, examType);
  if (verificationStatus !== "Verified") {
    const message = verificationStatus === "Rejected"
      ? "Your Form is rejected. You can't download your admit card."
      : "Your Verification is pending.";
    return res.json(new ApiResponse(200, {
      verificationStatus,
      verificationBlocked: true,
      srn: student.studentSrn,
      message,
    }, message));
  }

  // Ensure older admit-card records also get an explicit false value on first lookup.
  // Only mark the card as seen when the student opens the dedicated download page.
  if (req.body.markSeen === true) {
    await AdmitCard.updateOne({ _id: card._id }, { $set: { admitCardSeen: true } });
  } else {
    await AdmitCard.updateOne(
      { _id: card._id, admitCardSeen: { $exists: false } },
      { $set: { admitCardSeen: false } }
    );
  }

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


const getStudentPhotoObjectKey = (photo = {}) => {
  if (photo.key) return String(photo.key).replace(/^\/+/, "");

  // Older uploads may have only the canonical Spaces URL saved.
  const url = String(photo.url || "");
  const endpoint = String(process.env.SPACES_ENDPOINT || "").replace(/\/+$/, "");
  const bucket = String(process.env.SPACES_BUCKET || "").replace(/^\/+|\/+$/g, "");
  if (endpoint && bucket) {
    const prefix = `${endpoint}/${bucket}/`;
    if (url.startsWith(prefix)) {
      try { return decodeURIComponent(url.slice(prefix.length)); }
      catch { return url.slice(prefix.length); }
    }
  }
  return "";
};

const embedStudentPhoto = async (pdf, student) => {
  const photo = student?.studentImage;
  if (!photo || (!photo.key && !photo.url)) return null;

  const key = getStudentPhotoObjectKey(photo);
  if (!key) {
    console.warn(`Student photo URL is not a recognized Spaces object for SRN ${student.studentSrn || "unknown"}`);
    return null;
  }

  try {
    const bytes = await getObjectBufferForSpacesKey(key);
    const mime = String(photo.mimeType || "").toLowerCase();
    const isPng = mime.includes("png") || (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47);
    const isJpeg = mime.includes("jpeg") || mime.includes("jpg") || (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff);

    if (isPng) return await pdf.embedPng(bytes);
    if (isJpeg) return await pdf.embedJpg(bytes);

    // pdf-lib supports JPEG and PNG natively. Avoid failing the entire admit card
    // when a legacy WEBP/unsupported image exists; keep the photo frame placeholder.
    console.warn(`Unsupported student photo format (${mime || "unknown"}) for SRN ${student.studentSrn || "unknown"}; expected JPG or PNG.`);
    return null;
  } catch (error) {
    console.error(`Unable to load student photo for SRN ${student.studentSrn || "unknown"}:`, error?.message || error);
    return null;
  }
};

export const buildHs100AdmitCardPdf = async (student, card) => {
  // Match the acknowledgement-slip PDF-lib workflow: load the original static
  // PDF and draw only dynamic fields over it. Logos, watermark, instructions,
  // border, signature and stamp remain untouched.
  //
  // The previous code used NotoSansDevanagari-Bold for English headings and
  // labels. That font has no Latin glyphs, which caused the square characters
  // visible in the generated PDF. Use the same Helvetica fonts as the
  // acknowledgement-slip generator for English dynamic content.
  const examType = String(card.examType || student.examType || "HS100").toUpperCase();
  const templateFile = examType === "MB" ? "MBadmitcardl1.pdf" : "hs100admitcardl1.pdf";
  const templatePath = path.resolve(__dirname, "../../../public/template", templateFile);
  const templateBytes = await fs.readFile(templatePath);
  const pdf = await PDFDocument.load(templateBytes);
  pdf.registerFontkit(fontkit);

  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.getPages()[0];
  if (!page) throw new Error(`${examType} L1 admit-card template has no pages`);

  const { width: pageWidth, height: pageHeight } = page.getSize();
  const black = rgb(0.08, 0.08, 0.08);
  const green = rgb(48 / 255, 105 / 255, 57 / 255);
  const border = rgb(65 / 255, 65 / 255, 65 / 255);

  const drawTopText = (text, x, top, size, font = regular, color = black, align = "left") => {
    const value = String(text ?? "").trim();
    if (!value) return;
    const textWidth = font.widthOfTextAtSize(value, size);
    const drawX = align === "center" ? x - textWidth / 2 : align === "right" ? x - textWidth : x;
    page.drawText(value, {
      x: drawX,
      y: pageHeight - top - size,
      size,
      font,
      color,
      maxWidth: Math.max(1, pageWidth - drawX - 12),
    });
  };

  const centerTopText = (text, top, size, font = bold, color = green) =>
    drawTopText(text, pageWidth / 2, top, size, font, color, "center");

  const formatOrdinalDate = (value) => {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-IN", {
      day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata",
    }).formatToParts(date);
    const day = Number(parts.find((part) => part.type === "day")?.value || 0);
    const suffix = day % 100 >= 11 && day % 100 <= 13
      ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[day % 10] || "th");
    return `${day}${suffix} ${parts.find((part) => part.type === "month")?.value || ""}, ${parts.find((part) => part.type === "year")?.value || ""}`;
  };

  const formatDob = (value) => {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
  };

  // Header typography and student table are positioned to match the supplied
  // acknowledgement-slip reference. Keep the original admit-card template as
  // the background so its logos, watermark, instructions, border and stamps
  // are not redrawn or disturbed.
  centerTopText("Directorate of School Education (DSE) Shiksha Sadan, Haryana", 52, 13, bold, green);
  centerTopText(examType === "MB" ? "Mission Buniyaad Level 1 Exam (2027-29)" : "Haryana Super 100 Level 1 Exam (2027-29)", 78, 14, bold, green);
  centerTopText("E – Admit Card", 105, 12.5, bold, black);
  centerTopText(`Examination Date: ${formatOrdinalDate(card.L1ExaminationDate)}`, 124, 10.8, bold, black);
  centerTopText("Reporting Time: 11:00 AM, Exam Time: 12:00 PM to 02:00 PM (2 Hours)", 139, 9.8, bold, black);

  const rows = [
    ["Student Name", student.name],
    ["Father's Name", student.fatherName],
    ["Date of Birth", formatDob(student.dob)],
    ["Category", student.category],
    ["SRN Number", student.studentSrn],
    ["Exam Roll Number", card.l1RollNumber],
    ["Aadhar Number", student.aadhar || student.aadhaar || student.aadhaarNumber || ""],
    ["Mobile Number", student.mobile || student.personalContact || student.parentContact || ""],
    ["District", `${student.districtId?.districtName || ""} (${student.districtId?.districtId || ""})`],
    ["Block", `${student.blockDistrictId?.blockName || ""} (${student.blockDistrictId?.blockId || ""})`],
    ["Examination Centre", `${card.L1ExaminationCenter?.examinationCenter || ""} (${card.L1ExaminationCenter?.examinationCenterCode || ""}), ${card.L1ExaminationCenter?.blockName || ""}`],
  ].map(([label, value]) => [label, String(value ?? "").trim().toUpperCase()]);

  // A4 layout: the table grows horizontally for longer examination-centre
  // names, while the photograph placeholder remains passport size (35 x 45 mm).
  const tableX = 48;
  const tableTop = 180;
  const labelW = 130;
  const minTableW = 320;
  const maxTableW = Math.max(minTableW, pageWidth - tableX - 14 - (35 * 72 / 25.4) - 42);
  const photoW = 35 * 72 / 25.4;
  const photoH = 45 * 72 / 25.4;
  const rowFontSize = 9.2;
  const labelFontSize = 9.2;
  const cellPadX = 5;
  const cellPadY = 4.5;
  const rowMinH = 20;
  const valueFont = regular;
  const labelFont = bold;
  const centreValue = String(rows[rows.length - 1][1] ?? "").trim();
  const centreTextWidth = valueFont.widthOfTextAtSize(centreValue, rowFontSize);
  const desiredTableW = Math.max(minTableW, labelW + cellPadX * 2 + centreTextWidth + 12);
  const tableW = Math.min(maxTableW, desiredTableW);
  const valueW = tableW - labelW;
  const photoX = tableX + tableW + 14;

  const wrapCellText = (text, font, size, maxWidth) => {
    const value = String(text ?? "").trim() || "-";
    const words = value.split(/\s+/);
    const lines = [];
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth || !line) {
        if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
          line = candidate;
        } else {
          // Split a single unusually long token without clipping it.
          let chunk = "";
          for (const char of word) {
            const next = chunk + char;
            if (chunk && font.widthOfTextAtSize(next, size) > maxWidth) {
              lines.push(chunk);
              chunk = char;
            } else chunk = next;
          }
          line = chunk;
        }
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
    return lines.length ? lines : [""];
  };

  const preparedRows = rows.map(([label, value]) => {
    const labelLines = wrapCellText(label, labelFont, labelFontSize, labelW - cellPadX * 2);
    const valueLines = wrapCellText(value, valueFont, rowFontSize, valueW - cellPadX * 2);
    const lineCount = Math.max(labelLines.length, valueLines.length);
    return { labelLines, valueLines, height: Math.max(rowMinH, lineCount * 9 + cellPadY * 2) };
  });
  const tableH = preparedRows.reduce((sum, row) => sum + row.height, 0);

  const drawCellLines = (lines, x, rowTop, rowHeight, width, size, font) => {
    const lineHeight = size + 1.8;
    const blockHeight = lines.length * lineHeight;
    let baselineTop = rowTop + Math.max(cellPadY, (rowHeight - blockHeight) / 2);
    for (const line of lines) {
      drawTopText(line, x + cellPadX, baselineTop, size, font, black);
      baselineTop += lineHeight;
    }
  };

  let currentTop = tableTop;
  preparedRows.forEach((row) => {
    const bottom = pageHeight - currentTop - row.height;
    page.drawRectangle({
      x: tableX, y: bottom, width: tableW, height: row.height,
      borderColor: border, borderWidth: 1.15,
    });
    page.drawLine({
      start: { x: tableX + labelW, y: bottom },
      end: { x: tableX + labelW, y: bottom + row.height },
      thickness: 1.15, color: border,
    });
    drawCellLines(row.labelLines, tableX, currentTop, row.height, labelW, labelFontSize, labelFont);
    drawCellLines(row.valueLines, tableX + labelW, currentTop, row.height, valueW, rowFontSize, valueFont);
    currentTop += row.height;
  });

  // Passport photograph placeholder: 35 mm x 45 mm, vertically centred beside
  // the student table, matching the acknowledgement-slip proportions.
  const photoTop = tableTop;
  const photoY = pageHeight - photoTop - photoH;
  page.drawRectangle({
    x: photoX, y: photoY,
    width: photoW, height: photoH, borderColor: black, borderWidth: 1,
  });

  const studentPhoto = await embedStudentPhoto(pdf, student);
  if (studentPhoto) {
    // Fit the complete uploaded photograph inside the fixed 35 x 45 mm
    // frame without stretching or allowing it to overlap the student table.
    const sourceWidth = studentPhoto.width;
    const sourceHeight = studentPhoto.height;
    const scale = Math.min(photoW / sourceWidth, photoH / sourceHeight);
    const width = sourceWidth * scale;
    const height = sourceHeight * scale;
    page.drawImage(studentPhoto, {
      x: photoX + (photoW - width) / 2,
      y: photoY + (photoH - height) / 2,
      width,
      height,
      opacity: 1,
    });
    // Draw the frame on top so its border remains crisp.
    page.drawRectangle({
      x: photoX, y: photoY,
      width: photoW, height: photoH, borderColor: black, borderWidth: 1,
    });
  } else {
    drawTopText("Attest the passport-", photoX + photoW / 2, photoTop + photoH / 2 - 5, 7.5, regular, black, "center");
    drawTopText("size photograph", photoX + photoW / 2, photoTop + photoH / 2 + 7, 7.5, regular, black, "center");
  }

  return Buffer.from(await pdf.save());
};

export const previewPublicHs100AdmitCard = asyncHandler(async (req, res) => {
  const examType = String(req.query.examType || "HS100").toUpperCase();
  const { student, card, verificationStatus } = await findPublicAdmitCard(req.params.srn, examType);
  if (verificationStatus !== "Verified") throw new ApiError(403, verificationStatus === "Rejected"
    ? "Your Form is rejected. You can't download your admit card."
    : "Your Verification is pending.");
  const buffer = await buildHs100AdmitCardPdf(student, card);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${student.studentSrn}_${examType}_L1AdmitCard.pdf"`);
  res.send(buffer);
});

export const downloadPublicHs100AdmitCard = asyncHandler(async (req, res) => {
  const examType = String(req.query.examType || "HS100").toUpperCase();
  const { student, card, verificationStatus } = await findPublicAdmitCard(req.params.srn, examType);
  if (verificationStatus !== "Verified") throw new ApiError(403, verificationStatus === "Rejected"
    ? "Your Form is rejected. You can't download your admit card."
    : "Your Verification is pending.");
  const buffer = await buildHs100AdmitCardPdf(student, card);
  await AdmitCard.updateOne({ _id: card._id }, { $set: { L1AdmitCardDownloaded: true } });
  const filename = `${student.studentSrn}_${examType.toLowerCase()}_l1admitcard.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
});

export const getAdmitCardGenerationProgress = asyncHandler(async (req, res) => {
  const job = admitCardGenerationJobs.get(String(req.params.jobId));
  if (!job) throw new ApiError(404, "Generation progress not found or expired");
  const { task, ...publicJob } = job;
  res.json(new ApiResponse(200, publicJob, "Generation progress fetched"));
});

export const exportAdmitCardGenerationFailures = asyncHandler(async (req, res) => {
  const job = admitCardGenerationJobs.get(String(req.params.jobId));
  if (!job) throw new ApiError(404, "Generation report not found or expired");
  const rows = (job.failures || []).map((failure, index) => ({
    "S. No.": index + 1, "Student ID": failure.studentId, "Student SRN": failure.studentSrn,
    "Student Name": failure.studentName, District: failure.district,
    "Roll Number": failure.rollNumber, "Assigned Center": failure.center, "Failure Reason": failure.error,
  }));
  const worksheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{ Message: "No failed entries" }]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Failed Entries");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="admit-card-generation-failures-${job.jobId}.xlsx"`);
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


  // Separate revised version of the first-tab allocation:
  // students with a valid preference keep that center, while each school without
  // a valid preference is assigned as one indivisible group to its block's
  // currently least-loaded active center.
  const revisedAllocationCounts = new Map(centers.map(center => [String(center._id), 0]));
  const revisedPendingByBlock = new Map();
  for (const student of students) {
    const schoolKey = student.schoolDistrictId ? String(student.schoolDistrictId) : "";
    const preferredId = schoolCenter.get(schoolKey) || blockCenter.get(schoolKey);
    if (preferredId && centerById.has(preferredId)) {
      revisedAllocationCounts.set(
        preferredId,
        (revisedAllocationCounts.get(preferredId) || 0) + 1
      );
      continue;
    }

    const blockId = String(student.blockDistrictId || "");
    const schoolIdentity = getSchoolIdentity(student);
    if (!revisedPendingByBlock.has(blockId)) revisedPendingByBlock.set(blockId, new Map());
    const schoolGroups = revisedPendingByBlock.get(blockId);
    if (!schoolGroups.has(schoolIdentity.key)) {
      schoolGroups.set(schoolIdentity.key, { school: schoolIdentity.school, students: [] });
    }
    schoolGroups.get(schoolIdentity.key).students.push(student);
  }

  for (const [blockId, schoolGroups] of revisedPendingByBlock) {
    const blockCenters = centers.filter(center => String(center.blockId) === blockId);
    if (!blockCenters.length) continue;

    // Place larger schools first to keep the overall center loads as balanced as possible.
    const orderedSchoolGroups = [...schoolGroups.values()].sort((a, b) =>
      b.students.length - a.students.length || a.school.localeCompare(b.school)
    );
    for (const group of orderedSchoolGroups) {
      const target = blockCenters.reduce((best, current) =>
        (revisedAllocationCounts.get(String(current._id)) || 0) <
          (revisedAllocationCounts.get(String(best._id)) || 0) ? current : best
      );
      const targetId = String(target._id);
      revisedAllocationCounts.set(
        targetId,
        (revisedAllocationCounts.get(targetId) || 0) + group.students.length
      );
    }
  }

  const revisedAllocationRows = centers.map(center => ({
    district: center.districtName || "",
    block: center.blockName || "",
    examinationCenter: center.examinationCenter || "",
    examType,
    capacity: Number(center.examinationCenterCapacity || 0),
    studentsAllocation: revisedAllocationCounts.get(String(center._id)) || 0,
  }));

  const revisedAssignedTotal = revisedAllocationRows.reduce(
    (sum, row) => sum + row.studentsAllocation, 0
  );
  if (students.length > revisedAssignedTotal) {
    const blocksWithoutCenters = [...revisedPendingByBlock.keys()].filter(
      blockId => !centers.some(center => String(center.blockId) === blockId)
    );
    if (blocksWithoutCenters.length) {
      const missingBlocks = await Block.find({ _id: { $in: blocksWithoutCenters } })
        .populate("districtId", "districtName").lean();
      const missingBlockMap = new Map(missingBlocks.map(block => [String(block._id), block]));
      for (const blockId of blocksWithoutCenters) {
        const block = missingBlockMap.get(blockId);
        const count = [...(revisedPendingByBlock.get(blockId)?.values() || [])]
          .reduce((sum, group) => sum + group.students.length, 0);
        revisedAllocationRows.push({
          district: block?.districtId?.districtName || "",
          block: block?.blockName || "",
          examinationCenter: "No active center available in this block",
          examType,
          capacity: 0,
          studentsAllocation: count,
          unassigned: true,
        });
      }
    }
  }


  // Separate Excel-only allocation plan. The on-screen preview above remains unchanged.
  // Each center can receive its configured capacity plus 50 students before block-wide
  // equal distribution is used as a final fallback.
  const excelRowsByCenter = new Map();
  const centersByBlock = new Map();
  for (const center of centers) {
    const centerId = String(center._id);
    const blockId = String(center.blockId || "");
    const row = {
      district: center.districtName || "",
      block: center.blockName || "",
      examinationCenter: center.examinationCenter || "",
      examType,
      capacityWithExtraClearance: Number(center.examinationCenterCapacity || 0) + 50,
      preferredAtPreferredCenter: 0,
      preferredRedirected: 0,
      nonPreferred: 0,
      grandTotal: 0,
      _id: centerId,
      _blockId: blockId,
    };
    excelRowsByCenter.set(centerId, row);
    if (!centersByBlock.has(blockId)) centersByBlock.set(blockId, []);
    centersByBlock.get(blockId).push(center);
  }

  const preferredByBlock = new Map();
  const nonPreferredByBlock = new Map();
  for (const student of students) {
    const schoolKey = student.schoolDistrictId ? String(student.schoolDistrictId) : "";
    const preferredId = schoolCenter.get(schoolKey) || blockCenter.get(schoolKey);
    const blockId = String(student.blockDistrictId || "");
    if (preferredId && centerById.has(preferredId)) {
      if (!preferredByBlock.has(blockId)) preferredByBlock.set(blockId, []);
      preferredByBlock.get(blockId).push({ student, preferredId, schoolKey });
    } else {
      if (!nonPreferredByBlock.has(blockId)) nonPreferredByBlock.set(blockId, []);
      nonPreferredByBlock.get(blockId).push(student);
    }
  }

  const chooseCenter = (blockCenters, { excludeId = "", respectClearance = true } = {}) => {
    const candidates = blockCenters
      .filter(center => !excludeId || String(center._id) !== excludeId)
      .filter(center => !respectClearance ||
        excelRowsByCenter.get(String(center._id)).grandTotal <
          excelRowsByCenter.get(String(center._id)).capacityWithExtraClearance);
    if (!candidates.length) return null;
    return candidates.reduce((best, current) => {
      const a = excelRowsByCenter.get(String(current._id));
      const b = excelRowsByCenter.get(String(best._id));
      return a.grandTotal < b.grandTotal ? current : best;
    });
  };

  const addExcelAllocation = (center, category) => {
    const row = excelRowsByCenter.get(String(center._id));
    if (!row) return;
    row[category] += 1;
    row.grandTotal += 1;
  };

  const blockIdsForExcel = new Set([
    ...preferredByBlock.keys(),
    ...nonPreferredByBlock.keys(),
  ]);

  for (const blockId of blockIdsForExcel) {
    const blockCenters = centersByBlock.get(blockId) || [];
    if (!blockCenters.length) continue;

    // Process preferred schools with the highest registration count first for each
    // preferred center, so larger schools retain their requested center priority.
    const preferredEntries = preferredByBlock.get(blockId) || [];
    const preferredGroups = new Map();
    for (const entry of preferredEntries) {
      const key = `${entry.preferredId}|${entry.schoolKey}`;
      if (!preferredGroups.has(key)) preferredGroups.set(key, {
        preferredId: entry.preferredId, schoolKey: entry.schoolKey, students: [],
      });
      preferredGroups.get(key).students.push(entry.student);
    }
    const orderedPreferredGroups = [...preferredGroups.values()].sort((a, b) =>
      b.students.length - a.students.length ||
      a.schoolKey.localeCompare(b.schoolKey)
    );

    const overflowPreferred = [];
    for (const group of orderedPreferredGroups) {
      const preferredCenter = centerById.get(group.preferredId);
      const preferredRow = excelRowsByCenter.get(group.preferredId);
      // A preference is honored only up to that center's capacity + 50 clearance.
      for (const student of group.students) {
        if (preferredRow && preferredRow.grandTotal < preferredRow.capacityWithExtraClearance) {
          addExcelAllocation(preferredCenter, "preferredAtPreferredCenter");
        } else {
          overflowPreferred.push({ preferredId: group.preferredId, student });
        }
      }
    }

    // Overflowing preferred students are redirected only to other centers in the
    // same block, using remaining +50 clearance and balancing the receiving load.
    const redirectedStillWaiting = [];
    for (const entry of overflowPreferred) {
      const target = chooseCenter(blockCenters, { excludeId: entry.preferredId, respectClearance: true });
      if (target) addExcelAllocation(target, "preferredRedirected");
      else redirectedStillWaiting.push(entry);
    }

    // If the block's combined center clearances are exhausted, distribute the
    // remaining preferred students equally across all centers in that block.
    for (const entry of redirectedStillWaiting) {
      const target = chooseCenter(blockCenters, { respectClearance: false });
      if (target) addExcelAllocation(target, "preferredRedirected");
    }

    // Non-preferred students are considered after all preferred students. Use
    // available center clearance first, then balance any remaining students evenly.
    const nonPreferredStudents = nonPreferredByBlock.get(blockId) || [];
    for (const student of nonPreferredStudents) {
      const target = chooseCenter(blockCenters, { respectClearance: true });
      if (target) addExcelAllocation(target, "nonPreferred");
      else {
        const balancedTarget = chooseCenter(blockCenters, { respectClearance: false });
        if (balancedTarget) addExcelAllocation(balancedTarget, "nonPreferred");
      }
    }
  }

  const excelAllocationRows = [...excelRowsByCenter.values()]
    .map(({ _id, _blockId, ...row }) => ({
      District: row.district,
      Block: row.block,
      "Examination Center": row.examinationCenter,
      "Exam Type": row.examType,
      "Capacity extra clearance (50)": row.capacityWithExtraClearance,
      "Student allocation based on preference": row.preferredAtPreferredCenter,
      "Preferred students not allocated at preferred center": row.preferredRedirected,
      "Student allocation of non-preferred students": row.nonPreferred,
      "Grand Total": row.grandTotal,
    }));

  res.json(new ApiResponse(200, {
    examType,
    totalStudents: students.length,
    totalCapacity: rows.reduce((sum, row) => sum + row.capacity, 0),
    totalAllocated: rows.filter(row => !row.unassigned).reduce((sum, row) => sum + row.studentsAllocation, 0),
    unassignedStudents: rows.filter(row => row.unassigned).reduce((sum, row) => sum + row.studentsAllocation, 0),
    rows,
    schoolRows,
    excelAllocationRows,
    revisedAllocationRows,
  }, "Allocation report fetched"));
});
