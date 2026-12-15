import mongoose from "mongoose";
import XLSX from "xlsx";

import { Student } from "../../models/portal/student.models.js";
import { AdmitCard } from "../../models/portal/admitCard.models.js";
import { ExamControllerSettings } from "../../models/portal/examControllerSettings.models.js";
import { StudentLog } from "../../models/portal/studentLog.models.js";
import { School } from "../../models/portal/school.models.js";
import { District } from "../../models/portal/district.models.js";
import { Block } from "../../models/portal/block.models.js";
import { UserRegionAccess } from "../../models/portal/userRegionAccess.models.js";
import { VerificationUser } from "../../models/portal/verificationUser.models.js";
import { UserDashboardAccess, DASHBOARD_ACCESS_CODES } from "../../models/portal/userDashboardAccess.models.js";
import { Role } from "../../models/portal/role.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";
import { generateSlipId } from "../../utils/portal.utils.js";
import { saveUploadedFile } from "../../utils/file.utils.js";
import { deleteFromSpaces, getSignedUrlForSpacesKey } from "../../utils/space.utils.js";
import { createL1AcknowledgementSlip } from "../acknowledgment-slips/L1AcknowledgementSlip.js";
import { createZip } from "../../utils/zip.utils.js";
import { hasEffectiveDashboardAccess, hasAllRegistrationAccess } from "../../services/portal/dashboardAccess.services.js";
import { assertRegistrationOpen } from "./examController.controllers.js";
import { buildHs100AdmitCardPdf } from "./admitCard.controllers.js";

const examConfig = {
  MB: { name: "Mission Buniyaad", classOfStudent: 8 },
  HS100: { name: "Haryana Super 100", classOfStudent: 10 },
};

const getExam = (examType) => {
  const config = examConfig[String(examType || "").toUpperCase()];
  if (!config) throw new ApiError(400, "examType must be MB or HS100");
  return { code: String(examType).toUpperCase(), ...config };
};
// Bulk HS100 registration is closed for non-admin officials. Keep the check
// server-side as well as in the UI so direct API calls cannot bypass it.
const assertBulkExamAllowed = async (user, examType) => {
  const code = String(examType || "").toUpperCase();
  if (code !== "HS100") return;
  const role = await Role.findById(user?.roleId).select("code").lean();
  if (role?.code !== "ADMIN") {
    throw new ApiError(403, "Registration Closed: Haryana Super 100 bulk registration is closed.");
  }
};


const cleanString = (value) => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text || null;
};

// Bulk registration templates expose ONLY region names.
// The user never enters Mongo ObjectIds in Excel. The backend resolves:
// districtName -> District._id
// blockName    -> Block._id (inside that district)
// schoolName   -> School._id (inside that district + block)
//
// Names are matched case-insensitively after trimming. The hierarchy is
// always used so the same block/school name can safely exist elsewhere.
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const resolveBulkRegion = async (row, cache = new Map()) => {
  const districtName = cleanString(row.districtName);
  const blockName = cleanString(row.blockName);
  const schoolName = cleanString(row.schoolName);

  if (!districtName || !blockName || !schoolName) {
    throw new ApiError(400, "districtName, blockName and schoolName are required in the bulk template");
  }

  const cacheKey = `${districtName.toLowerCase()}|${blockName.toLowerCase()}|${schoolName.toLowerCase()}`;
  if (cache.has(cacheKey)) {
    return { ...row, ...cache.get(cacheKey) };
  }

  const district = await District.findOne({
    districtName: { $regex: `^${escapeRegex(districtName)}$`, $options: "i" },
    isActive: true,
  }).lean();

  if (!district) {
    throw new ApiError(400, `District not found: ${districtName}`);
  }

  const block = await Block.findOne({
    districtId: district._id,
    blockName: { $regex: `^${escapeRegex(blockName)}$`, $options: "i" },
    isActive: true,
  }).lean();

  if (!block) {
    throw new ApiError(400, `Block not found: ${blockName} in ${districtName}`);
  }

  const school = await School.findOne({
    districtId: district._id,
    blockId: block._id,
    schoolName: { $regex: `^${escapeRegex(schoolName)}$`, $options: "i" },
    isActive: true,
  }).lean();

  if (!school) {
    throw new ApiError(400, `School not found: ${schoolName} in ${blockName}, ${districtName}`);
  }

  const resolvedRegion = {
    districtId: String(district._id),
    blockDistrictId: String(block._id),
    schoolDistrictId: String(school._id),
    schoolEntry: "db",
    schoolNameManual: null,
  };

  cache.set(cacheKey, resolvedRegion);

  return {
    ...row,
    ...resolvedRegion,
  };
};

const normalizeDob = (value) => {
  if (value === undefined || value === null || value === "") return null;

  if (value instanceof Date) return value;

  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (parsed?.y && parsed?.m && parsed?.d) {
      return new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d));
    }
  }

  const text = String(value).trim();
  let match = text.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (match) {
    const [, day, month, year] = match;
    return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  }

  return value;
};

const sanitize = (payload, examType, { bulk = false, allowClassChange = false } = {}) => {
  const exam = getExam(examType);

  return {
    studentSrn: String(payload.studentSrn || payload.srn || "").trim(),
    name: String(payload.name || "").trim(),
    fatherName: String(payload.fatherName || payload.father || "").trim(),
    motherName: cleanString(payload.motherName || payload.mother),
    dob: normalizeDob(payload.dob ?? payload["dob (dd-mm-yyyy)"]),
    gender: (() => { const value = String(payload.gender ?? payload["gender (M/F/OTHER)"] ?? "").trim().toUpperCase(); return ({ M: "Boy", MALE: "Boy", F: "Girl", FEMALE: "Girl", OTHER: "Other", GIRL: "Girl", BOY: "Boy" })[value] || cleanString(payload.gender ?? payload["gender (M/F/OTHER)"]); })(),
    category: (() => { const value = String(payload.category ?? payload["category (BCA/BCB/GEN/SC/ST/OTHER)"] ?? "").trim().toUpperCase(); return ({ "BC-A": "BCA", BCA: "BCA", "BC-B": "BCB", BCB: "BCB", GEN: "General", GENERAL: "General", BCA: "BCA", BCB: "BCB", SC: "SC", ST: "ST", OTHER: "Other" })[value] || cleanString(payload.category ?? payload["category (BCA/BCB/GEN/SC/ST/OTHER)"]); })(),
    aadhar: cleanString(payload.aadhar),
    mobile: cleanString(payload.mobile),
    whatsapp: cleanString(payload.whatsapp),
    houseNumber: cleanString(payload.houseNumber),
    cityTownVillage: cleanString(payload.cityTownVillage),
    addressBlock: bulk ? null : cleanString(payload.addressBlock),
    addressDistrict: bulk ? null : cleanString(payload.addressDistrict),
    addressState: bulk ? null : "Haryana",

    districtId: payload.districtId || null,
    blockDistrictId: payload.blockDistrictId || null,
    schoolDistrictId: payload.schoolDistrictId || null,
    schoolEntry: payload.schoolEntry === "manual" ? "manual" : "db",
    schoolNameManual: cleanString(payload.schoolNameManual),

    previousClassAnnualExamPercentage:
      payload.previousClassAnnualExamPercentage === "" ||
      payload.previousClassAnnualExamPercentage === null ||
      payload.previousClassAnnualExamPercentage === undefined
        ? null
        : Number(payload.previousClassAnnualExamPercentage),

    // For bulk uploads, the Class column in the uploaded template is the source of truth.
    // Non-bulk registration continues to use the examination configuration.
    classOfStudent: bulk ? Number(payload.class) : (allowClassChange && payload.classOfStudent ? Number(payload.classOfStudent) : exam.classOfStudent),
  };
};

const validateStudent = async (data, examType, { bulk = false, allowBlankMotherName = false, allowExistingSrn = false } = {}) => {
  const exam = getExam(examType);

  const required = [
    "studentSrn",
    "name",
    "fatherName",
    ...(bulk || allowBlankMotherName ? [] : ["motherName"]),
    "dob",
    "gender",
    "category",
    "mobile",
    "districtId",
    "blockDistrictId",
  ];

  const missing = required.filter((field) => !data[field]);
  if (missing.length) {
    throw new ApiError(400, `Missing required fields: ${missing.join(", ")}`);
  }

  if (!allowExistingSrn && !/^\d{10}$/.test(data.studentSrn)) {
    throw new ApiError(400, "SRN must be exactly 10 digits");
  }

  if (!/^\d{10}$/.test(data.mobile)) {
    throw new ApiError(400, "Mobile number must be exactly 10 digits");
  }

  if (data.aadhar && !/^\d{12}$/.test(data.aadhar)) {
    throw new ApiError(400, "Aadhar must be exactly 12 digits");
  }

  if (![8, 10].includes(Number(data.classOfStudent))) {
    throw new ApiError(400, "Class in the uploaded template must be either 8 or 10");
  }

  if (data.previousClassAnnualExamPercentage !== null) {
    if (
      Number.isNaN(data.previousClassAnnualExamPercentage) ||
      data.previousClassAnnualExamPercentage < 0 ||
      data.previousClassAnnualExamPercentage > 100
    ) {
      throw new ApiError(400, "Previous annual exam percentage must be between 0 and 100");
    }
  }

  if (data.schoolEntry === "db") {
    if (!data.schoolDistrictId) throw new ApiError(400, "School is required");

    const school = await School.findOne({
      _id: data.schoolDistrictId,
      districtId: data.districtId,
      blockId: data.blockDistrictId,
      isActive: true,
    });

    if (!school) throw new ApiError(400, "Selected school does not belong to the selected district and block");
  }

  if (data.schoolEntry === "manual" && !data.schoolNameManual) {
    throw new ApiError(400, "Manual school name is required");
  }

  return exam;
};

const getStoredFileKey = (fileMeta) => {
  if (!fileMeta) return null;
  if (fileMeta.key) return fileMeta.key;

  const endpoint = String(process.env.SPACES_ENDPOINT || "").replace(/\/+$/, "");
  const bucket = String(process.env.SPACES_BUCKET || "").replace(/^\/+|\/+$/g, "");
  const url = String(fileMeta.url || "");

  if (endpoint && bucket) {
    const prefix = `${endpoint}/${bucket}/`;
    if (url.startsWith(prefix)) return url.slice(prefix.length);
  }

  return null;
};

const saveFiles = async (files = {}) => {
  const result = {};

  if (files.studentImage?.[0]) {
    result.studentImage = await saveUploadedFile(
      files.studentImage[0],
      "pratibhakhoj/students/images"
    );
  }

  if (files.previousClassResult?.[0]) {
    result.previousClassResult = await saveUploadedFile(
      files.previousClassResult[0],
      "pratibhakhoj/students/previous-class-results"
    );
  }

  return result;
};

const replaceUploadedFiles = async (current, files = {}) => {
  const fileData = await saveFiles(files);
  const oldKeys = [];

  if (fileData.studentImage) {
    const oldKey = getStoredFileKey(current.studentImage);
    if (oldKey) oldKeys.push(oldKey);
  }

  if (fileData.previousClassResult) {
    const oldKey = getStoredFileKey(current.previousClassResult);
    if (oldKey) oldKeys.push(oldKey);
  }

  return { fileData, oldKeys };
};

const deleteOldFiles = async (keys = []) => {
  for (const key of [...new Set(keys.filter(Boolean))]) {
    try {
      await deleteFromSpaces(key);
    } catch (error) {
      console.error(`Unable to delete replaced Spaces object: ${key}`, error);
    }
  }
};

const BULK_VERIFICATION_REMARK =
  "Bulk upload is allowed to not be part of verificatin process as it is considered that the registrations done by officials are genuine.";

const createStudent = async (
  payload,
  {
    examType,
    userId = null,
    isBulkRegistered = false,
    verified = false,
    verificationRemark = null,
    verifiedByUserId = null,
    files = {},
  }
) => {
  const data = sanitize(payload, examType, { bulk: isBulkRegistered });
  await validateStudent(data, examType, { bulk: isBulkRegistered });

  const exists = await Student.findOne({
    studentSrn: data.studentSrn,
    examType: getExam(examType).code,
    isActive: true,
  });

  if (exists) {
    throw new ApiError(409, "This SRN is already registered. Use the acknowledgement page to edit or download the slip.");
  }

  const fileData = await saveFiles(files);
  let slipId = generateSlipId(data.name, data.studentSrn);
  let slipAttempts = 0;
  while (await Student.exists({ slipId })) {
    slipAttempts += 1;
    if (slipAttempts >= 10) {
      throw new ApiError(409, "Unable to generate a unique acknowledgement slip ID. Please try again.");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
    slipId = generateSlipId(data.name, data.studentSrn);
  }

  return Student.create({
    ...data,
    ...fileData,
    examType: getExam(examType).code,
    examinationLevel: 1,
    slipId,
    isRegisteredBy: userId,
    isBulkRegistered,
    isVerified: verified,
    verificationStatus: verified ? "Verified" : "Pending",
    verifiedBy: verified ? verifiedByUserId : null,
    registrationFormVerificationRemark: verified ? verificationRemark : null,
  });
};

const regionStudentFilter = async (userId) => {
  const access = await UserRegionAccess.find({ userId }).lean();

  if (!access.length) return { _id: null };
  if (access.some((item) => item.scope === "global")) return {};

  const clauses = [];

  const districtIds = access
    .filter((item) => item.scope === "district")
    .map((item) => item.districtId)
    .filter(Boolean);

  const blockIds = access
    .filter((item) => item.scope === "block")
    .map((item) => item.blockId)
    .filter(Boolean);

  const schoolIds = access
    .filter((item) => item.scope === "school")
    .map((item) => item.schoolId)
    .filter(Boolean);

  if (districtIds.length) clauses.push({ districtId: { $in: districtIds } });
  if (blockIds.length) clauses.push({ blockDistrictId: { $in: blockIds } });
  if (schoolIds.length) clauses.push({ schoolDistrictId: { $in: schoolIds } });

  return clauses.length ? { $or: clauses } : { _id: null };
};

const ensureStudentInRegion = async (userId, student) => {
  const filter = await regionStudentFilter(userId);
  if (filter._id === null) throw new ApiError(403, "You do not have access to this student's region");

  const visible = await Student.exists({ _id: student._id, ...filter });
  if (!visible) throw new ApiError(403, "You do not have access to this student's region");
};

const ensurePayloadInRegion = async (userId, payload) => {
  const filter = await regionStudentFilter(userId);
  if (filter._id === null) throw new ApiError(403, "You do not have access to this student's region");

  const visible = await Student.exists({
    ...filter,
    districtId: payload.districtId,
    blockDistrictId: payload.blockDistrictId,
    ...(payload.schoolEntry === "db" && payload.schoolDistrictId
      ? { schoolDistrictId: payload.schoolDistrictId }
      : {}),
  });

  if (visible) return;

  const access = await UserRegionAccess.find({ userId }).lean();
  if (access.some((item) => item.scope === "global")) return;

  const districtAllowed = access.some(
    (item) => item.scope === "district" && String(item.districtId) === String(payload.districtId)
  );
  const blockAllowed = access.some(
    (item) => item.scope === "block" && String(item.blockId) === String(payload.blockDistrictId)
  );
  const schoolAllowed = payload.schoolEntry === "db" && access.some(
    (item) => item.scope === "school" && String(item.schoolId) === String(payload.schoolDistrictId)
  );

  if (!districtAllowed && !blockAllowed && !schoolAllowed) {
    throw new ApiError(403, "You do not have access to the selected district, block or school");
  }
};

const studentResponse = (student) => student;

const requireAllRegistrationDashboardAccess = async (req, examType) => {
  if (!(await hasAllRegistrationAccess(req.user, examType))) {
    throw new ApiError(403, "You do not have access to this all-registration dashboard");
  }
};

const assertRegistrationOpenForAuthorizedEdit = async (req, examType) => {
  // Permission to the corresponding /official/registrations/MB or HS100 page
  // is the only non-admin exception to the registration-closed restriction.
  if (await hasAllRegistrationAccess(req.user, examType)) return;
  await assertRegistrationOpen(examType);
};

const normalizeObjectIdUpdateFields = (update) => {
  const normalized = { ...update };
  for (const field of ["districtId", "blockDistrictId", "schoolDistrictId"]) {
    if (normalized[field] === "") normalized[field] = null;
  }
  return normalized;
};

const STUDENT_DETAIL_LOG_FIELDS = [
  "name", "fatherName", "motherName", "dob", "gender", "category",
  "aadhar", "mobile", "whatsapp", "houseNumber", "cityTownVillage",
  "addressBlock", "addressDistrict", "addressState", "districtId",
  "blockDistrictId", "schoolDistrictId", "schoolEntry", "schoolNameManual",
  "previousClassAnnualExamPercentage", "previousClassResult", "studentImage",
  "classOfStudent", "rollNumber", "L1ShortlistOrWaitlist", "L2ShortlistOrWaitlist",
  "L3ShortlistOrWaitlist", "finalSelection",
];

const toAuditValue = (value) => {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (value?._bsontype === "ObjectId" || value?.constructor?.name === "ObjectId") return String(value);
  if (Array.isArray(value)) return value.map(toAuditValue);
  if (typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = toAuditValue(item);
    return result;
  }
  return value;
};

const collectStudentDetailChanges = (before, after) => {
  const changes = [];
  for (const field of STUDENT_DETAIL_LOG_FIELDS) {
    const oldValue = toAuditValue(before?.[field]);
    const newValue = toAuditValue(after?.[field]);
    if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
      changes.push({ field, oldValue, newValue });
    }
  }
  return changes;
};

const createStudentUpdateLog = async ({ student, before, updatedBy, source, slipId = null }) => {
  const changes = collectStudentDetailChanges(before, student);
  if (!changes.length) return null;
  try {
    return await StudentLog.create({
      studentId: student._id,
      updatedBy: updatedBy || null,
      slipId: slipId || null,
      examType: student.examType,
      examinationLevel: student.examinationLevel || 1,
      action: "UPDATE",
      source,
      changedFields: changes.map((change) => change.field),
      changes,
    });
  } catch (error) {
    console.error("Unable to create StudentLog audit record", error);
    return null;
  }
};

const buildAllRegistrationFilter = (req) => {
  const examType = getExam(req.params.examType || req.query.examType).code;
  const filter = {
    isActive: true,
    examinationLevel: 1,
    examType,
  };

  for (const [queryKey, field] of [
    ["districtId", "districtId"],
    ["blockDistrictId", "blockDistrictId"],
    ["schoolDistrictId", "schoolDistrictId"],
  ]) {
    if (req.query[queryKey]) {
      if (!mongoose.Types.ObjectId.isValid(req.query[queryKey])) {
        throw new ApiError(400, `Invalid ${queryKey}`);
      }
      filter[field] = req.query[queryKey];
    }
  }

  if (req.query.search?.trim()) {
    const regex = { $regex: escapeRegex(String(req.query.search).trim()), $options: "i" };
    filter.$or = [
      { studentSrn: regex },
      { name: regex },
      { fatherName: regex },
      { slipId: regex },
    ];
  }

  return { examType, filter };
};

export const allRegistrationsDashboard = asyncHandler(async (req, res) => {
  const { examType, filter } = buildAllRegistrationFilter(req);
  await requireAllRegistrationDashboardAccess(req, examType);

  const requestedLimit = Number(req.query.limit) || 50;
  const limit = Math.min(Math.max(requestedLimit, 1), 50);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const skip = (page - 1) * limit;

  const [students, total] = await Promise.all([
    Student.find(filter)
      .populate("districtId", "districtName")
      .populate("blockDistrictId", "blockName")
      .populate("schoolDistrictId", "schoolName")
      .populate("isRegisteredBy", "name contact")
      .sort({ _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Student.countDocuments(filter),
  ]);

  res.json(new ApiResponse(200, {
    examType,
    students,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  }, "All Level 1 registrations fetched successfully"));
});

export const exportAdminStudentsDataExcel = asyncHandler(async (req, res) => {
  const { examType, classOfStudent, districtId, blockId, schoolId } = req.body || {};
  const normalizedExam = String(examType || "").trim().toUpperCase();
  if (!["MB", "HS100"].includes(normalizedExam)) {
    throw new ApiError(400, "Please select a valid Exam Type (MB or HS100).");
  }

  const filter = { isActive: true, examinationLevel: 1, examType: normalizedExam };
  if (classOfStudent !== undefined && classOfStudent !== "") {
    const parsedClass = Number(classOfStudent);
    if (![8, 10].includes(parsedClass)) throw new ApiError(400, "Class must be 8 or 10.");
    filter.classOfStudent = parsedClass;
  }

  for (const [value, field, label] of [
    [districtId, "districtId", "district"],
    [blockId, "blockDistrictId", "block"],
    [schoolId, "schoolDistrictId", "school"],
  ]) {
    if (value) {
      if (!mongoose.Types.ObjectId.isValid(value)) throw new ApiError(400, `Invalid ${label} selected.`);
      filter[field] = new mongoose.Types.ObjectId(value);
    }
  }

  // Deliberately do not sort this large export query: sorting an unindexed,
  // highly-filtered result can exceed MongoDB's in-memory sort limit.
  const students = await Student.find(filter)
    .select("_id studentSrn fatherName motherName gender dob category mobile whatsapp districtId blockDistrictId schoolDistrictId schoolNameManual schoolEntry classOfStudent")
    .lean();

  const districtIds = [...new Set(students.map(row => String(row.districtId || "")).filter(Boolean))];
  const blockIds = [...new Set(students.map(row => String(row.blockDistrictId || "")).filter(Boolean))];
  const schoolIds = [...new Set(students.map(row => String(row.schoolDistrictId || "")).filter(Boolean))];
  const [districts, blocks, schools] = await Promise.all([
    districtIds.length ? District.find({ _id: { $in: districtIds } }).select("districtName").lean() : [],
    blockIds.length ? Block.find({ _id: { $in: blockIds } }).select("blockName").lean() : [],
    schoolIds.length ? School.find({ _id: { $in: schoolIds } }).select("schoolName").lean() : [],
  ]);
  const districtMap = new Map(districts.map(row => [String(row._id), row.districtName]));
  const blockMap = new Map(blocks.map(row => [String(row._id), row.blockName]));
  const schoolMap = new Map(schools.map(row => [String(row._id), row.schoolName]));

  const rows = students.map(student => ({
    _id: String(student._id),
    studentSrn: student.studentSrn || "",
    fatherName: student.fatherName || "",
    motherName: student.motherName || "",
    gender: student.gender || "",
    dob: student.dob ? new Date(student.dob).toISOString().slice(0, 10) : "",
    category: student.category || "",
    Mobile: student.mobile || "",
    Whatsapp: student.whatsapp || "",
    districtId: String(student.districtId || ""),
    districtName: districtMap.get(String(student.districtId)) || "",
    blockId: String(student.blockDistrictId || ""),
    blockName: blockMap.get(String(student.blockDistrictId)) || "",
    schoolDistrictId: String(student.schoolDistrictId || ""),
    schoolName: student.schoolEntry === "manual" ? (student.schoolNameManual || "") : (schoolMap.get(String(student.schoolDistrictId)) || student.schoolNameManual || ""),
    classOfStudent: student.classOfStudent ?? "",
  }));

  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(rows, { header: ["_id", "studentSrn", "fatherName", "motherName", "gender", "dob", "category", "Mobile", "Whatsapp", "districtId", "districtName", "blockId", "blockName", "schoolDistrictId", "schoolName", "classOfStudent"] });
  XLSX.utils.book_append_sheet(workbook, worksheet, "Students");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${normalizedExam}_students_data.xlsx"`);
  res.send(buffer);
});



const ADMIN_BULK_UPDATE_FIELDS = [
  "studentSrn", "rollNumber", "name", "fatherName", "motherName", "dob", "gender", "category", "aadhar", "mobile", "whatsapp", "houseNumber", "cityTownVillage", "addressBlock", "addressDistrict", "addressState", "districtId", "blockDistrictId", "schoolDistrictId", "schoolEntry", "schoolNameManual", "previousClassAnnualExamPercentage",
];
const ADMIN_BULK_REQUIRED_FIELDS = new Set(["studentSrn", "name", "fatherName", "dob", "gender", "category", "mobile", "districtId", "blockDistrictId"]);

const getAdminBulkUpdateFilter = (body = {}) => {
  const examType = String(body.examType || "").trim().toUpperCase();
  if (!["MB", "HS100"].includes(examType)) throw new ApiError(400, "Please select a valid Exam Type.");
  const filter = { examType, isActive: true };
  for (const [value, field, label] of [
    [body.districtId, "districtId", "district"],
    [body.blockId, "blockDistrictId", "block"],
    [body.schoolId, "schoolDistrictId", "school"],
  ]) {
    if (!value) continue;
    if (!mongoose.Types.ObjectId.isValid(value)) throw new ApiError(400, `Invalid ${label} selected.`);
    filter[field] = new mongoose.Types.ObjectId(value);
  }
  return { examType, filter };
};

export const downloadAdminBulkUpdateTemplate = asyncHandler(async (req, res) => {
  const { filter, examType } = getAdminBulkUpdateFilter(req.body || {});
  const fields = [...new Set((Array.isArray(req.body.fields) ? req.body.fields : []).map(String))];
  if (!fields.length || fields.some((field) => !ADMIN_BULK_UPDATE_FIELDS.includes(field))) {
    throw new ApiError(400, "Select at least one valid field to update.");
  }
  const students = await Student.find(filter).select(["_id", ...fields].join(" ")).sort({ _id: 1 }).lean();
  const rows = students.map((student) => {
    const row = { _id: String(student._id) };
    for (const field of fields) {
      const value = student[field];
      row[field] = value instanceof Date ? value.toISOString().slice(0, 10) : (value ?? "");
    }
    return row;
  });
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(rows, { header: ["_id", ...fields] });
  XLSX.utils.book_append_sheet(workbook, worksheet, "Update Students");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${examType}_students_update_template.xlsx"`);
  res.send(buffer);
});

export const uploadAdminBulkStudentUpdates = asyncHandler(async (req, res) => {
  if (!req.file?.buffer) throw new ApiError(400, "Please upload the completed Excel template.");
  const { filter, examType } = getAdminBulkUpdateFilter(req.body || {});
  let fields;
  try { fields = JSON.parse(req.body.fields || "[]"); } catch { throw new ApiError(400, "Invalid selected fields metadata."); }
  fields = [...new Set((Array.isArray(fields) ? fields : []).map(String))];
  if (!fields.length || fields.some((field) => !ADMIN_BULK_UPDATE_FIELDS.includes(field))) throw new ApiError(400, "Invalid selected fields.");

  let workbook;
  try { workbook = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true }); }
  catch { throw new ApiError(400, "Unable to read Excel file."); }
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new ApiError(400, "Excel worksheet is missing.");
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: false });
  if (!rows.length) throw new ApiError(400, "Excel file has no student rows.");
  const operations = [];
  const seen = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const id = String(row._id || "").trim();
    if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400, `Invalid or missing _id at Excel row ${index + 2}.`);
    if (seen.has(id)) throw new ApiError(400, `Duplicate _id at Excel row ${index + 2}.`);
    seen.add(id);
    const set = {};
    for (const field of fields) {
      if (ADMIN_BULK_REQUIRED_FIELDS.has(field) && String(row[field] ?? "").trim() === "") {
        throw new ApiError(400, `${field} cannot be blank at Excel row ${index + 2}.`);
      }
      let value = row[field];
      if (typeof value === "string") value = value.trim();
      if (value === "") value = null;
      if (field === "dob" && value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw new ApiError(400, `Invalid dob at Excel row ${index + 2}.`);
        value = date;
      }
      if (field === "previousClassAnnualExamPercentage" && value !== null) {
        value = Number(value);
        if (!Number.isFinite(value) || value < 0 || value > 100) throw new ApiError(400, `Invalid previousClassAnnualExamPercentage at Excel row ${index + 2}.`);
      }
      if (["districtId", "blockDistrictId", "schoolDistrictId"].includes(field) && value) {
        if (!mongoose.Types.ObjectId.isValid(String(value))) throw new ApiError(400, `Invalid ${field} at Excel row ${index + 2}.`);
        value = new mongoose.Types.ObjectId(String(value));
      }
      if (field === "schoolEntry" && value && !["db", "manual"].includes(value)) throw new ApiError(400, `schoolEntry must be db or manual at Excel row ${index + 2}.`);
      set[field] = value;
    }
    operations.push({ updateOne: { filter: { _id: new mongoose.Types.ObjectId(id), ...filter }, update: { $set: { ...set, updatedBy: req.user._id, updatedAt: new Date() } } } });
  }
  const result = await Student.bulkWrite(operations, { ordered: true });
  res.json(new ApiResponse(200, { matchedCount: result.matchedCount || 0, modifiedCount: result.modifiedCount || 0, submittedRows: rows.length, examType }, "Bulk student updates completed successfully"));
});

export const getAllRegistrationStudentForEdit = asyncHandler(async (req, res) => {
  const examType = getExam(req.query.examType).code;
  await requireAllRegistrationDashboardAccess(req, examType);
  // All-registration users with the MB/HS100 page permission can continue
  // editing existing records even after public registration has closed.
  await assertRegistrationOpenForAuthorizedEdit(req, examType);

  if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(400, "Invalid student ID");
  const student = await Student.findOne({
    _id: req.params.id,
    examType,
    examinationLevel: 1,
    isActive: true,
  }).lean();

  if (!student) throw new ApiError(404, "Level 1 registration not found");
  const responseStudent = { ...student };
  for (const field of ["studentImage", "previousClassResult"]) {
    const key = getStoredFileKey(student[field]);
    if (key) {
      try {
        responseStudent[field] = { ...student[field], previewUrl: await getSignedUrlForSpacesKey(key, 900) };
      } catch { /* keep stored metadata */ }
    }
  }

  res.json(new ApiResponse(200, responseStudent, "All-registration record fetched successfully"));
});

export const updateAllRegistrationStudent = asyncHandler(async (req, res) => {
  const examType = getExam(req.query.examType || req.body.examType).code;
  await requireAllRegistrationDashboardAccess(req, examType);
  await assertRegistrationOpenForAuthorizedEdit(req, examType);

  if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(400, "Invalid student ID");

  const current = await Student.findOne({
    _id: req.params.id,
    examType,
    examinationLevel: 1,
    isActive: true,
  });

  if (!current) throw new ApiError(404, "Level 1 registration not found");
  const requestedSrn = String(req.body.studentSrn ?? current.studentSrn).trim();
  const requestedClass = Number(req.body.classOfStudent ?? current.classOfStudent);
  if (![8, 10].includes(requestedClass)) throw new ApiError(400, "Class must be 8 or 10.");
  const targetExamType = requestedClass === 8 ? "MB" : "HS100";
  if (targetExamType !== examType) await requireAllRegistrationDashboardAccess(req, targetExamType);
  // Keep the stored SRN as-is when it has not been changed. Format and
  // duplicate checks apply only to an actual SRN change.
  if (requestedSrn !== String(current.studentSrn || "").trim() || targetExamType !== current.examType) {
    if (!/^\d{10}$/.test(requestedSrn)) {
      throw new ApiError(400, "If you change the SRN, it must be exactly 10 digits.");
    }
    const duplicate = await Student.findOne({ _id: { $ne: current._id }, studentSrn: requestedSrn, examType: targetExamType, isActive: true }).select("_id").lean();
    if (duplicate) throw new ApiError(409, "This SRN is already registered for this examination.");
  }
  const data = sanitize(
    { ...current.toObject(), ...req.body, studentSrn: requestedSrn },
    examType,
    { allowClassChange: true }
  );
  data.classOfStudent = requestedClass;
  await validateStudent(data, targetExamType, {
    allowBlankMotherName: true,
    allowExistingSrn: requestedSrn === String(current.studentSrn || "").trim(),
  });

  const beforeUpdate = current.toObject();
  const { fileData, oldKeys } = await replaceUploadedFiles(current, req.files || {});
  const filesToDelete = [...oldKeys];
  if (String(req.body.removeStudentImage || "").toLowerCase() === "true" && !fileData.studentImage) {
    const key = getStoredFileKey(current.studentImage);
    if (key) filesToDelete.push(key);
    fileData.studentImage = null;
  }
  if (String(req.body.removePreviousClassResult || "").toLowerCase() === "true" && !fileData.previousClassResult) {
    const key = getStoredFileKey(current.previousClassResult);
    if (key) filesToDelete.push(key);
    fileData.previousClassResult = null;
  }
  const newlyUploadedKeys = Object.values(fileData).map((item) => item?.key).filter(Boolean);

  try {
    Object.assign(current, data, fileData);
    current.examType = targetExamType;
    current.updatedBy = req.user._id;
    current.isVerified = false;
    current.verificationStatus = "Pending";
    current.verifiedBy = null;
    current.verifiedAt = null;
    current.registrationFormVerificationRemark = null;
    await current.save();
  } catch (error) {
    await deleteOldFiles(newlyUploadedKeys);
    throw error;
  }

  await deleteOldFiles(filesToDelete);
  await createStudentUpdateLog({
    student: current,
    before: beforeUpdate,
    updatedBy: req.user._id,
    source: "ALL_REGISTRATIONS",
  });
  res.json(new ApiResponse(200, current, "All-registration record updated successfully"));
});

export const deleteAllRegistrationStudent = asyncHandler(async (req, res) => {
  const examType = getExam(req.body?.examType || req.query.examType).code;
  await requireAllRegistrationDashboardAccess(req, examType);
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) throw new ApiError(400, "Invalid student ID");
  const student = await Student.findOne({ _id: req.params.id, examType, examinationLevel: 1, isActive: true });
  if (!student) throw new ApiError(404, "Level 1 registration not found");
  student.isActive = false;
  student.updatedBy = req.user._id;
  await student.save();
  try {
    await StudentLog.create({
      studentId: student._id, updatedBy: req.user._id, examType,
      examinationLevel: 1, action: "DELETE", source: "ALL_REGISTRATIONS",
      changedFields: ["isActive"],
      changes: [{ field: "isActive", oldValue: true, newValue: false }],
    });
  } catch (error) { console.error("Unable to create StudentLog delete record", error); }
  res.json(new ApiResponse(200, { _id: student._id }, "Registration deleted successfully"));
});

export const checkStudentBySrn = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.query.examType);
  const srn = String(req.params.srn || "").trim();
  const examType = getExam(req.query.examType).code;

  if (!/^\d{10}$/.test(srn)) throw new ApiError(400, "SRN must be exactly 10 digits");

  const student = await Student.findOne({
    studentSrn: srn,
    examType,
    isActive: true,
  }).lean();

  if (!student) {
    return res.json(
      new ApiResponse(200, {
        exists: false,
        registered: false,
        srn,
        examType,
      }, "SRN is available for registration")
    );
  }

  res.json(
    new ApiResponse(200, {
      exists: true,
      registered: true,
      srn,
      examType,
      student,
      canEdit: !student.isVerified,
    }, "Student registration found")
  );
});

export const checkOfficialStudentBySrn = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.query.examType);
  const srn = String(req.params.srn || "").trim();
  const examType = getExam(req.query.examType).code;

  if (!/^\d{10}$/.test(srn)) throw new ApiError(400, "SRN must be exactly 10 digits");

  const student = await Student.findOne({ studentSrn: srn, examType, isActive: true }).lean();
  if (!student) {
    return res.json(new ApiResponse(200, { exists: false, registered: false, srn, examType }, "SRN is available for registration"));
  }

  const owned = String(student.isRegisteredBy || "") === String(req.user._id);

  // An unverified registration can be taken over by another official,
  // but only when the student's region is inside the current user's access.
  // The ownership is transferred only when the user actually saves an update.
  if (!owned) {
    if (student.isVerified) {
      return res.json(new ApiResponse(200, {
        exists: true,
        registered: true,
        srn,
        examType,
        canEdit: false,
        takeover: false,
        student: null,
        message: "This SRN is already verified and cannot be taken over by another official."
      }, "SRN is already registered"));
    }

    await ensureStudentInRegion(req.user._id, student);
  }

  const responseStudent = { ...student };
  for (const field of ["studentImage", "previousClassResult"]) {
    const key = getStoredFileKey(student[field]);
    if (key) {
      try {
        responseStudent[field] = { ...student[field], previewUrl: await getSignedUrlForSpacesKey(key, 900) };
      } catch { /* keep stored metadata when preview signing fails */ }
    }
  }

  res.json(new ApiResponse(200, {
    exists: true,
    registered: true,
    srn,
    examType,
    canEdit: true,
    takeover: !owned,
    student: responseStudent,
    message: owned
      ? "Existing registration loaded for editing"
      : "Existing unverified registration loaded. Save the form to assign this registration to your account."
  }, "Official registration found"));
});

export const publicRegisterStudent = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.body.examType);
  const student = await createStudent(req.body, {
    examType: req.body.examType,
    files: req.files || {},
  });

  res.status(201).json(
    new ApiResponse(201, studentResponse(student), "Registration submitted successfully")
  );
});

export const getPublicRegistrationStatus = asyncHandler(async (req, res) => {
  const examType = getExam(req.query.examType).code;
  const student = await Student.findOne({
    studentSrn: req.params.srn,
    examType,
    isActive: true,
  }).select("studentSrn slipId examType isVerified verificationStatus registrationFormVerificationRemark").lean();

  if (!student) throw new ApiError(404, "Student registration not found");

  res.json(new ApiResponse(200, {
    ...student,
    canEdit: student.verificationStatus !== "Verified" && !student.isVerified,
  }, "Registration status fetched successfully"));
});

export const getStudentForEdit = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.query.examType);
  const examType = getExam(req.query.examType).code;
  const student = await Student.findOne({
    studentSrn: req.params.srn,
    examType,
    isActive: true,
  }).lean();

  if (!student) throw new ApiError(404, "Student registration not found");
  if (student.isVerified || student.verificationStatus === "Verified") {
    throw new ApiError(403, "Verified registrations cannot be edited");
  }
  if (!req.user && String(req.query.slipId || "").trim() !== String(student.slipId || "")) {
    throw new ApiError(403, "SRN and Slip ID do not match. Please check your details.");
  }

  const responseStudent = { ...student };

  for (const field of ["studentImage", "previousClassResult"]) {
    const key = getStoredFileKey(student[field]);

    if (key) {
      try {
        responseStudent[field] = {
          ...student[field],
          previewUrl: await getSignedUrlForSpacesKey(key, 900),
        };
      } catch (error) {
        console.error(`Unable to generate preview URL for ${field}`, error);
      }
    }
  }

  res.json(new ApiResponse(200, responseStudent, "Student fetched successfully"));
});

export const updatePublicStudent = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.body.examType || req.query.examType);
  const examType = getExam(req.body.examType || req.query.examType).code;

  const current = await Student.findOne({
    studentSrn: req.params.srn,
    examType,
    isActive: true,
  });

  if (!current) throw new ApiError(404, "Student registration not found");
  if (current.isVerified || current.verificationStatus === "Verified") throw new ApiError(403, "Verified registrations can only be updated by an official");
  if (!req.user && String(req.body.slipId || "").trim() !== String(current.slipId || "")) {
    throw new ApiError(403, "SRN and Slip ID do not match. Registration was not updated.");
  }

  const data = sanitize(
    { ...current.toObject(), ...req.body, studentSrn: req.params.srn },
    examType
  );

  await validateStudent(data, examType);

  const beforeUpdate = current.toObject();
  const { fileData, oldKeys } = await replaceUploadedFiles(current, req.files || {});
  const newlyUploadedKeys = Object.values(fileData)
    .map((item) => item?.key)
    .filter(Boolean);

  try {
    Object.assign(current, data, fileData);
    // Any edit after a rejection/past verification creates a fresh verification cycle.
    current.isVerified = false;
    current.verificationStatus = "Pending";
    current.verifiedBy = null;
    current.verifiedAt = null;
    current.registrationFormVerificationRemark = null;
    await current.save();
  } catch (error) {
    await deleteOldFiles(newlyUploadedKeys);
    throw error;
  }

  await deleteOldFiles(oldKeys);
  await createStudentUpdateLog({
    student: current,
    before: beforeUpdate,
    updatedBy: req.user?._id || null,
    source: "PUBLIC",
    slipId: !req.user ? current.slipId : null,
  });

  res.json(new ApiResponse(200, current, "Registration updated successfully"));
});

export const officialRegisterStudent = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.body.examType);
  const payload = sanitize(req.body, req.body.examType);
  await validateStudent(payload, req.body.examType);
  await ensurePayloadInRegion(req.user._id, payload);

  const student = await createStudent(req.body, {
    examType: req.body.examType,
    userId: req.user._id,
    verified: false,
    files: req.files || {},
  });

  res.status(201).json(
    new ApiResponse(201, studentResponse(student), "Student registered successfully and sent for verification")
  );
});

export const listOfficialStudents = asyncHandler(async (req, res) => {
  const {
    examType,
    classOfStudent,
    isVerified,
    search,
    page = 1,
    limit = 25,
  } = req.query;

  const regionFilter = await regionStudentFilter(req.user._id);
  const andFilters = [{ isActive: true, isRegisteredBy: req.user._id }];

  if (regionFilter._id === null) {
    andFilters.push({ _id: null });
  } else if (regionFilter.$or) {
    andFilters.push({ $or: regionFilter.$or });
  }

  if (examType) andFilters.push({ examType: getExam(examType).code });
  if (classOfStudent) andFilters.push({ classOfStudent: Number(classOfStudent) });
  if (req.query.districtId) andFilters.push({ districtId: req.query.districtId });
  if (req.query.blockDistrictId) andFilters.push({ blockDistrictId: req.query.blockDistrictId });
  if (req.query.schoolDistrictId) andFilters.push({ schoolDistrictId: req.query.schoolDistrictId });
  if (isVerified !== undefined) andFilters.push({ isVerified: isVerified === "true" });

  if (search) {
    const regex = { $regex: String(search), $options: "i" };
    andFilters.push({
      $or: [
        { studentSrn: regex },
        { name: regex },
        { slipId: regex },
      ],
    });
  }

  const filter = andFilters.length === 1 ? andFilters[0] : { $and: andFilters };

  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const skip = (safePage - 1) * safeLimit;

  const [students, total] = await Promise.all([
    Student.find(filter)
      .populate("districtId", "districtName")
      .populate("blockDistrictId", "blockName")
      .populate("schoolDistrictId", "schoolName")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    Student.countDocuments(filter),
  ]);

  res.json(
    new ApiResponse(200, {
      students,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    }, "Students fetched successfully")
  );
});

export const getOfficialStudentForEdit = asyncHandler(async (req, res) => {
  await assertRegistrationOpen(req.query.examType);
  const examType = getExam(req.query.examType).code;
  const student = await Student.findOne({
    studentSrn: req.params.srn,
    examType,
    isActive: true,
    isRegisteredBy: req.user._id,
  }).lean();

  if (!student) throw new ApiError(404, "Your registration for this SRN was not found");
  const responseStudent = { ...student };
  for (const field of ["studentImage", "previousClassResult"]) {
    const key = getStoredFileKey(student[field]);
    if (key) {
      try {
        responseStudent[field] = { ...student[field], previewUrl: await getSignedUrlForSpacesKey(key, 900) };
      } catch { /* keep stored metadata */ }
    }
  }

  res.json(new ApiResponse(200, responseStudent, "Official registration fetched successfully"));
});

export const updateOfficialStudent = asyncHandler(async (req, res) => {
  await assertRegistrationOpen((await Student.findById(req.params.id).select('examType').lean())?.examType);
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    throw new ApiError(400, "Invalid student ID");
  }

  const existing = await Student.findById(req.params.id);
  if (!existing) throw new ApiError(404, "Student not found");

  const ownedByCurrentUser =
    String(existing.isRegisteredBy || "") === String(req.user._id);

  if (!ownedByCurrentUser) {
    // Another official's registration may be taken over only while it is
    // still unverified. The region must also be inside the current user's
    // regionAccess.
    if (existing.isVerified) {
      throw new ApiError(
        403,
        "Verified registrations cannot be taken over by another official"
      );
    }

    await ensureStudentInRegion(req.user._id, existing);
  } else {
    await ensureStudentInRegion(req.user._id, existing);
  }

  const allowed = [
    "name",
    "fatherName",
    "motherName",
    "dob",
    "gender",
    "category",
    "aadhar",
    "mobile",
    "whatsapp",
    "houseNumber",
    "cityTownVillage",
    "addressState",
    "districtId",
    "blockDistrictId",
    "schoolDistrictId",
    "schoolEntry",
    "schoolNameManual",
    "previousClassAnnualExamPercentage",
    "classOfStudent",
    "rollNumber",
    "L1ShortlistOrWaitlist",
    "L2ShortlistOrWaitlist",
    "L3ShortlistOrWaitlist",
    "finalSelection",
  ];

  const update = normalizeObjectIdUpdateFields(Object.fromEntries(
    Object.entries(req.body).filter(([key]) => allowed.includes(key))
  ));

  if (update.districtId || update.blockDistrictId || update.schoolDistrictId || update.schoolEntry) {
    const merged = {
      ...existing.toObject(),
      ...update,
      studentSrn: existing.studentSrn,
      classOfStudent: existing.classOfStudent,
    };

    await validateStudent(merged, existing.examType, {
      allowBlankMotherName: ownedByCurrentUser,
    });
    await ensurePayloadInRegion(req.user._id, merged);
  } else {
    // Validate the existing location as well, so an owner cannot move a
    // registration outside the regionAccess assigned to the account.
    await ensurePayloadInRegion(req.user._id, {
      districtId: existing.districtId,
      blockDistrictId: existing.blockDistrictId,
      schoolDistrictId: existing.schoolDistrictId,
      schoolEntry: existing.schoolEntry,
    });
  }

  const beforeUpdate = existing.toObject();
  const { fileData, oldKeys } = await replaceUploadedFiles(existing, req.files || {});
  const newlyUploadedKeys = Object.values(fileData)
    .map((item) => item?.key)
    .filter(Boolean);

  let student;
  try {
    student = await Student.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          ...update,
          ...fileData,
          // Saving an edited registration always starts a fresh verification cycle.
          isVerified: false,
          verificationStatus: "Pending",
          verifiedBy: null,
          verifiedAt: null,
          registrationFormVerificationRemark: null,
          updatedBy: req.user._id,
          // If another official opened an unverified registration and
          // actually saved changes, ownership moves to the current user.
          isRegisteredBy: req.user._id,
        },
      },
      { new: true, runValidators: true }
    );
  } catch (error) {
    await deleteOldFiles(newlyUploadedKeys);
    throw error;
  }

  await deleteOldFiles(oldKeys);
  await createStudentUpdateLog({
    student,
    before: beforeUpdate,
    updatedBy: req.user._id,
    source: "OFFICIAL",
  });

  res.json(new ApiResponse(200, student, "Student updated successfully"));
});

export const deleteOfficialStudent = asyncHandler(async (req, res) => {
  const existing = await Student.findById(req.params.id);
  if (!existing) throw new ApiError(404, "Student not found");

  await ensureStudentInRegion(req.user._id, existing);

  const student = await Student.findByIdAndUpdate(
    req.params.id,
    { $set: { isActive: false } },
    { new: true }
  );

  res.json(new ApiResponse(200, student, "Student deleted successfully"));
});


const getVerificationPermission = async (userId, examType, districtId) => {
  const permission = await VerificationUser.findOne({
    userId,
    isActive: true,
    examType,
    region: districtId,
  }).lean();

  if (!permission) {
    throw new ApiError(403, "You are not authorized to verify this examination/region");
  }
  return permission;
};

const getVerificationAccess = async (userId, examType = null) => {
  const query = { userId, isActive: true };
  if (examType) query.examType = examType;
  const permissions = await VerificationUser.find(query).lean();
  if (!permissions.length) throw new ApiError(403, "You are not authorized for verification");
  return permissions;
};

const getVerificationRegionIds = (permissions) => [
  ...new Set(permissions.flatMap((permission) => (permission.region || []).map(String))),
];

const getVerificationExamTypes = (permissions) => [
  ...new Set(permissions.flatMap((permission) => permission.examType || [])),
];

const buildVerificationSearch = async (search, allowedDistrictIds) => {
  if (!search?.trim()) return null;
  const value = search.trim();
  const regex = { $regex: value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };

  const [districts, blocks, schools] = await Promise.all([
    District.find({ _id: { $in: allowedDistrictIds }, districtName: regex, isActive: true }).select("_id").lean(),
    Block.find({ districtId: { $in: allowedDistrictIds }, blockName: regex, isActive: true }).select("_id").lean(),
    School.find({ districtId: { $in: allowedDistrictIds }, schoolName: regex, isActive: true }).select("_id").lean(),
  ]);

  return {
    $or: [
      { studentSrn: regex },
      { name: regex },
      { districtId: { $in: districts.map((item) => item._id) } },
      { blockDistrictId: { $in: blocks.map((item) => item._id) } },
      { schoolDistrictId: { $in: schools.map((item) => item._id) } },
    ],
  };
};

export const verifyStudent = asyncHandler(async (req, res) => {
  const status = String(req.body.status || "").trim().toLowerCase();
  const remark = String(req.body.remark || "").trim();

  if (!["verified", "rejected"].includes(status)) {
    throw new ApiError(400, "Status must be Verified or Rejected");
  }
  if (status === "rejected" && !remark) {
    throw new ApiError(400, "Remark is mandatory when rejecting a registration");
  }

  const existing = await Student.findById(req.params.id);
  if (!existing || !existing.isActive) throw new ApiError(404, "Student not found");

  const examType = getExam(existing.examType).code;
  await getVerificationPermission(req.user._id, examType, existing.districtId);

  if (existing.verificationStatus !== "Pending") {
    throw new ApiError(409, "Only Pending registrations can be verified or rejected");
  }

  const student = await Student.findByIdAndUpdate(
    req.params.id,
    {
      $set: {
        isVerified: status === "verified",
        verificationStatus: status === "verified" ? "Verified" : "Rejected",
        verifiedBy: req.user._id,
        verifiedAt: new Date(),
        registrationFormVerificationRemark: remark || null,
      },
    },
    { new: true, runValidators: true }
  );

  res.json(new ApiResponse(
    200,
    student,
    `Student ${status === "verified" ? "verified" : "rejected"} successfully`
  ));
});

export const bulkVerifyStudents = asyncHandler(async (req, res) => {
  const rawIds = Array.isArray(req.body?.studentIds) ? req.body.studentIds : [];
  const studentIds = [...new Set(rawIds.map((id) => String(id)).filter((id) => mongoose.isValidObjectId(id)))];
  if (!studentIds.length) throw new ApiError(400, "Select at least one valid registration.");
  if (studentIds.length > 500) throw new ApiError(400, "A maximum of 500 registrations can be verified at once.");

  const students = await Student.find({
    _id: { $in: studentIds },
    isActive: true,
    verificationStatus: "Pending",
  }).select("_id examType districtId").lean();

  const studentMap = new Map(students.map((student) => [String(student._id), student]));
  const failures = [];
  let verifiedCount = 0;

  for (const studentId of studentIds) {
    const student = studentMap.get(studentId);
    if (!student) {
      failures.push({ studentId, reason: "Registration is not pending or no longer available." });
      continue;
    }
    try {
      await getVerificationPermission(req.user._id, getExam(student.examType).code, student.districtId);
      const result = await Student.updateOne(
        { _id: student._id, isActive: true, verificationStatus: "Pending" },
        {
          $set: {
            isVerified: true,
            verificationStatus: "Verified",
            verifiedBy: req.user._id,
            verifiedAt: new Date(),
            registrationFormVerificationRemark: null,
          },
        }
      );
      if (result.modifiedCount === 1) verifiedCount += 1;
      else failures.push({ studentId, reason: "Registration status changed before verification." });
    } catch (error) {
      failures.push({ studentId, reason: error.message || "Not authorized for this registration." });
    }
  }

  res.json(new ApiResponse(200, {
    totalRequested: studentIds.length,
    verifiedCount,
    failedCount: failures.length,
    failures,
  }, `Bulk verification completed: ${verifiedCount} registration(s) verified.`));
});

export const verificationFilters = asyncHandler(async (req, res) => {
  const examType = getExam(req.query.examType).code;
  const permissions = await getVerificationAccess(req.user._id, examType);
  const districtIds = getVerificationRegionIds(permissions);

  const [districts, blocks, schools] = await Promise.all([
    District.find({ _id: { $in: districtIds }, isActive: true })
      .select("_id districtName")
      .sort({ districtName: 1 })
      .lean(),
    Block.find({ districtId: { $in: districtIds }, isActive: true })
      .select("_id districtId blockName")
      .sort({ blockName: 1 })
      .lean(),
    School.find({ districtId: { $in: districtIds }, isActive: true })
      .select("_id districtId blockId schoolName")
      .sort({ schoolName: 1 })
      .lean(),
  ]);

  res.json(new ApiResponse(200, { districts, blocks, schools }, "Verification filters fetched successfully"));
});

export const verificationSummary = asyncHandler(async (req, res) => {
  const requestedExam = req.query.examType ? getExam(req.query.examType).code : null;
  const permissions = await getVerificationAccess(req.user._id, requestedExam);
  const examTypes = requestedExam ? [requestedExam] : getVerificationExamTypes(permissions);
  const districtIds = getVerificationRegionIds(permissions);

  const base = {
    isActive: true,
    examType: { $in: examTypes },
    districtId: { $in: districtIds },
  };

  const [pending, verified, rejected] = await Promise.all([
    Student.countDocuments({ ...base, verificationStatus: "Pending" }),
    Student.countDocuments({ ...base, verificationStatus: "Verified", verifiedBy: req.user._id }),
    Student.countDocuments({ ...base, verificationStatus: "Rejected", verifiedBy: req.user._id }),
  ]);

  res.json(new ApiResponse(200, { pending, verified, rejected }, "Verification summary fetched successfully"));
});

export const verificationStudents = asyncHandler(async (req, res) => {
  const examType = getExam(req.query.examType).code;
  const permissions = await getVerificationAccess(req.user._id, examType);
  const allowedDistrictIds = getVerificationRegionIds(permissions);

  const filter = {
    isActive: true,
    examType,
    districtId: { $in: allowedDistrictIds },
  };

  const status = String(req.query.status || "Pending");
  if (["Pending", "Rejected", "Verified"].includes(status)) {
    filter.verificationStatus = status;
  }
  if (status === "Verified") filter.verifiedBy = req.user._id;
  if (status === "Rejected") filter.verifiedBy = req.user._id;

  if (req.query.districtId) {
    if (!allowedDistrictIds.includes(String(req.query.districtId))) {
      throw new ApiError(403, "You do not have verification access to this district");
    }
    filter.districtId = req.query.districtId;
  }

  if (req.query.blockDistrictId) {
    const block = await Block.findOne({
      _id: req.query.blockDistrictId,
      districtId: { $in: allowedDistrictIds },
      isActive: true,
    }).select("_id districtId").lean();
    if (!block) throw new ApiError(403, "You do not have verification access to this block");
    filter.blockDistrictId = block._id;
    if (req.query.districtId && String(block.districtId) !== String(req.query.districtId)) {
      throw new ApiError(400, "Selected block does not belong to selected district");
    }
  }

  if (req.query.schoolDistrictId) {
    const school = await School.findOne({
      _id: req.query.schoolDistrictId,
      districtId: { $in: allowedDistrictIds },
      isActive: true,
    }).select("_id districtId blockId").lean();
    if (!school) throw new ApiError(403, "You do not have verification access to this school");
    filter.schoolDistrictId = school._id;
    if (req.query.districtId && String(school.districtId) !== String(req.query.districtId)) {
      throw new ApiError(400, "Selected school does not belong to selected district");
    }
    if (req.query.blockDistrictId && String(school.blockId) !== String(req.query.blockDistrictId)) {
      throw new ApiError(400, "Selected school does not belong to selected block");
    }
  }

  const photoStatus = String(req.query.photoStatus || "All");
  if (photoStatus === "WithPhoto") {
    filter.$and = [{
      $or: [
        { "studentImage.key": { $exists: true, $nin: [null, ""] } },
        { "studentImage.url": { $exists: true, $nin: [null, ""] } },
        { "studentImage.fileName": { $exists: true, $nin: [null, ""] } },
        { "studentImage.originalName": { $exists: true, $nin: [null, ""] } },
      ],
    }];
  } else if (photoStatus === "NoPhoto") {
    filter.$and = [{
      $and: [
        { $or: [{ "studentImage.key": null }, { "studentImage.key": "" }, { "studentImage.key": { $exists: false } }] },
        { $or: [{ "studentImage.url": null }, { "studentImage.url": "" }, { "studentImage.url": { $exists: false } }] },
        { $or: [{ "studentImage.fileName": null }, { "studentImage.fileName": "" }, { "studentImage.fileName": { $exists: false } }] },
        { $or: [{ "studentImage.originalName": null }, { "studentImage.originalName": "" }, { "studentImage.originalName": { $exists: false } }] },
      ],
    }];
  }

  const searchFilter = await buildVerificationSearch(req.query.search, allowedDistrictIds);
  if (searchFilter) filter.$or = searchFilter.$or;

  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 100);
  const skip = Math.max(Number(req.query.skip) || 0, 0);
  const students = await Student.find(filter)
    .populate("districtId", "districtName")
    .populate("blockDistrictId", "blockName")
    .populate("schoolDistrictId", "schoolName")
    .populate("isRegisteredBy", "name contact")
    .sort({ updatedAt: -1 })
    .skip(skip)
    .limit(limit)
    .lean();

  for (const student of students) {
    const key = getStoredFileKey(student.studentImage);
    const directUrl = student.studentImage?.url || null;
    let previewUrl = directUrl;
    if (key) {
      try {
        previewUrl = await getSignedUrlForSpacesKey(key, 900);
      } catch {
        // Fall back to a stored public URL if signing is unavailable.
      }
    }
    if (student.studentImage) {
      student.studentImage = { ...student.studentImage, previewUrl };
    }
  }

  res.json(new ApiResponse(200, { students }, "Verification registrations fetched successfully"));
});

export const dashboard = asyncHandler(async (req, res) => {
  const match = {
    isActive: true,
    isRegisteredBy: req.user._id,
    ...(await regionStudentFilter(req.user._id)),
  };

  const [summary, byExamType, byClass] = await Promise.all([
    Student.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          verified: { $sum: { $cond: [{ $eq: ["$verificationStatus", "Verified"] }, 1, 0] } },
          pending: { $sum: { $cond: [{ $eq: ["$verificationStatus", "Pending"] }, 1, 0] } },
          rejected: { $sum: { $cond: [{ $eq: ["$verificationStatus", "Rejected"] }, 1, 0] } },
        },
      },
    ]),
    Student.aggregate([
      { $match: match },
      { $group: { _id: "$examType", count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    Student.aggregate([
      { $match: match },
      { $group: { _id: "$classOfStudent", count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
  ]);

  res.json(
    new ApiResponse(200, {
      summary: summary[0] || { total: 0, verified: 0, pending: 0, rejected: 0 },
      byExamType,
      byClass,
    }, "Registration dashboard fetched successfully")
  );
});

const parseDashboardCountThreshold = (raw) => {
  const values = String(raw || "").split(",").map(value => value.trim()).filter(Boolean);
  if (!values.length) return null;
  const numbers = values.map(Number);
  if (numbers.some(value => !Number.isFinite(value) || value < 0)) {
    throw new ApiError(400, "Registration count filter must contain non-negative numbers separated by commas");
  }
  return Math.max(...numbers);
};

const parseDashboardSchoolTypes = (raw) => String(raw || "").split(",").map(value => value.trim()).filter(Boolean);

export const publicLevel1DistrictBlockDashboard = asyncHandler(async (req, res) => {
  const examType = getExam(req.params.examType).code;
  const districtId = String(req.query.districtId || "").trim();
  if (districtId && !mongoose.Types.ObjectId.isValid(districtId)) throw new ApiError(400, "Invalid districtId");

  const districtFilter = { isActive: true };
  const blockFilter = { isActive: true };
  const studentMatch = {
    isActive: true, examinationLevel: 1, examType,
    districtId: { $ne: null }, blockDistrictId: { $ne: null },
  };
  if (districtId) {
    districtFilter._id = districtId;
    blockFilter.districtId = districtId;
    studentMatch.districtId = new mongoose.Types.ObjectId(districtId);
  }

  const [districts, blocks, registrationCounts, admitDownloads] = await Promise.all([
    District.find(districtFilter).select("districtName districtId").sort({ districtName: 1 }).lean(),
    Block.find(blockFilter).select("districtId blockName blockId").sort({ blockName: 1 }).lean(),
    Student.aggregate([{ $match: studentMatch }, { $group: { _id: { districtId: "$districtId", blockId: "$blockDistrictId" }, count: { $sum: 1 } } }]),
    AdmitCard.aggregate([{ $match: { examType, examinationLevel: "L1", L1AdmitCardDownloaded: true } }, { $lookup: { from: "students", localField: "studentId", foreignField: "_id", as: "student" } }, { $unwind: "$student" }, { $match: { "student.isActive": true, "student.examinationLevel": 1, "student.examType": examType, ...(districtId ? { "student.districtId": new mongoose.Types.ObjectId(districtId) } : {}) } }, { $group: { _id: { districtId: "$student.districtId", blockId: "$student.blockDistrictId" }, count: { $sum: 1 } } }]),
  ]);
  const counts = new Map(registrationCounts.map(item => [`${String(item._id.districtId)}:${String(item._id.blockId)}`, item.count]));
  const downloadCounts = new Map(admitDownloads.map(item => [`${String(item._id.districtId)}:${String(item._id.blockId)}`, item.count]));
  const blockRowsByDistrict = new Map();
  for (const block of blocks) {
    const key = String(block.districtId);
    const row = { _id: block._id, blockName: block.blockName, count: counts.get(`${key}:${String(block._id)}`) || 0, admitCardDownloads: downloadCounts.get(`${key}:${String(block._id)}`) || 0 };
    if (!blockRowsByDistrict.has(key)) blockRowsByDistrict.set(key, []);
    blockRowsByDistrict.get(key).push(row);
  }
  const result = districts.map(district => {
    const districtBlocks = (blockRowsByDistrict.get(String(district._id)) || []).sort((a,b) => b.count-a.count || a.blockName.localeCompare(b.blockName));
    return { _id: district._id, districtName: district.districtName, count: districtBlocks.reduce((sum,row)=>sum+row.count,0), admitCardDownloads: districtBlocks.reduce((sum,row)=>sum+row.admitCardDownloads,0), blocks: districtBlocks };
  }).sort((a,b)=>b.count-a.count || a.districtName.localeCompare(b.districtName));
  res.json(new ApiResponse(200, {
    examType, selectedDistrictId: districtId || "", totalRegistrations: result.reduce((sum,row)=>sum+row.count,0), districts: result,
  }, "Level 1 district-block dashboard fetched successfully"));
});

export const publicLevel1BlockSchoolDashboard = asyncHandler(async (req, res) => {
  const examType = getExam(req.params.examType).code;
  const districtId = String(req.query.districtId || "").trim();
  const blockId = String(req.query.blockId || "").trim();
  const schoolTypes = parseDashboardSchoolTypes(req.query.schoolTypes);
  const countThreshold = parseDashboardCountThreshold(req.query.registrationCount);
  if (districtId && !mongoose.Types.ObjectId.isValid(districtId)) throw new ApiError(400, "Invalid districtId");
  if (blockId && !mongoose.Types.ObjectId.isValid(blockId)) throw new ApiError(400, "Invalid blockId");

  const blockFilter = { isActive: true };
  const schoolFilter = { isActive: true };
  const studentMatch = { isActive: true, examinationLevel: 1, examType, blockDistrictId: { $ne: null }, schoolDistrictId: { $ne: null } };
  if (districtId) {
    blockFilter.districtId = districtId;
    schoolFilter.districtId = districtId;
    studentMatch.districtId = new mongoose.Types.ObjectId(districtId);
  }
  if (blockId) {
    blockFilter._id = blockId;
    schoolFilter.blockId = blockId;
    studentMatch.blockDistrictId = new mongoose.Types.ObjectId(blockId);
  }
  if (schoolTypes.length) schoolFilter.schoolType = { $in: schoolTypes };

  const [blocks, schools, schoolCounts, downloadedCounts] = await Promise.all([
    Block.find(blockFilter).select("districtId blockName blockId").sort({ blockName: 1 }).lean(),
    School.find(schoolFilter).select("schoolName blockId districtId schoolType").lean(),
    Student.aggregate([{ $match: studentMatch }, { $group: { _id: { blockId: "$blockDistrictId", schoolId: "$schoolDistrictId" }, count: { $sum: 1 } } }]),
    AdmitCard.aggregate([{ $match: { examType, examinationLevel: "L1", L1AdmitCardDownloaded: true } }, { $lookup: { from: "students", localField: "studentId", foreignField: "_id", as: "student" } }, { $unwind: "$student" }, { $match: { "student.isActive": true, "student.examinationLevel": 1, "student.examType": examType, ...(districtId ? { "student.districtId": new mongoose.Types.ObjectId(districtId) } : {}), ...(blockId ? { "student.blockDistrictId": new mongoose.Types.ObjectId(blockId) } : {}) } }, { $group: { _id: { blockId: "$student.blockDistrictId", schoolId: "$student.schoolDistrictId" }, count: { $sum: 1 } } }]),
  ]);
  const counts = new Map(schoolCounts.map(item => [`${String(item._id.blockId)}:${String(item._id.schoolId)}`, item.count]));
  const downloaded = new Map(downloadedCounts.map(item => [`${String(item._id.blockId)}:${String(item._id.schoolId)}`, item.count]));
  const rows = blocks.map(block => {
    const blockSchools = schools.filter(school => String(school.blockId) === String(block._id))
      .map(school => ({
        _id: school._id, schoolName: school.schoolName, schoolType: school.schoolType || "",
        count: counts.get(`${String(block._id)}:${String(school._id)}`) || 0,
        admitCardDownloads: downloaded.get(`${String(block._id)}:${String(school._id)}`) || 0,
      }))
      .filter(school => countThreshold === null || school.count <= countThreshold)
      .sort((a,b)=>b.count-a.count || a.schoolName.localeCompare(b.schoolName));
    return { _id:block._id, districtId:block.districtId, blockName:block.blockName,
      count:blockSchools.reduce((sum,school)=>sum+school.count,0), admitCardDownloads:blockSchools.reduce((sum,school)=>sum+school.admitCardDownloads,0), schools:blockSchools };
  }).sort((a,b)=>b.count-a.count || a.blockName.localeCompare(b.blockName));

  res.json(new ApiResponse(200, {
    examType, selectedDistrictId: districtId || "", selectedBlockId: blockId || "",
    schoolTypes, registrationCount: req.query.registrationCount || "",
    totalRegistrations: rows.reduce((sum,row)=>sum+row.count,0), blocks: rows,
  }, "Level 1 block-school dashboard fetched successfully"));
});

const requireDashboardExportAccess = async (req, examType, view) => {
  const code = `${examType}_${view === "block-school" ? "BLOCK_SCHOOL" : "DISTRICT_BLOCK"}`;
  if (!(await hasEffectiveDashboardAccess(req.user, code))) throw new ApiError(403, "You do not have export access for this dashboard");
};

export const exportPublicLevel1Dashboard = asyncHandler(async (req, res) => {
  req.setTimeout(0); res.setTimeout(0);
  const examType = getExam(req.params.examType).code;
  const view = String(req.query.view || "district-block");
  if (!["district-block", "block-school", "district-wise"].includes(view)) throw new ApiError(400, "Invalid dashboard export type");
  if (view !== "district-wise") await requireDashboardExportAccess(req, examType, view);
  const dashboardSettings = await ExamControllerSettings.findOne({ key: "global" }).select("dashboardAdmitCardControls").lean();
  const controlKey = `${examType}_${view === "block-school" ? "BLOCK_SCHOOL" : "DISTRICT"}`;
  const includeAdmitCardDownloads = dashboardSettings?.dashboardAdmitCardControls?.[controlKey]?.enabled === true;

  if (view === "district-wise") {
    const [districts, registrationCounts] = await Promise.all([
      District.find({ isActive: true }).select("districtName").lean(),
      Student.aggregate([
        { $match: { isActive: true, examinationLevel: 1, examType, districtId: { $ne: null } } },
        { $group: { _id: "$districtId", count: { $sum: 1 } } },
      ]),
    ]);
    const counts = new Map(registrationCounts.map(item => [String(item._id), item.count]));
    const districtDownloads = includeAdmitCardDownloads ? await AdmitCard.aggregate([
      { $match: { examType, examinationLevel: "L1", L1AdmitCardDownloaded: true } },
      { $lookup: { from: "students", localField: "studentId", foreignField: "_id", as: "student" } },
      { $unwind: "$student" },
      { $match: { "student.isActive": true, "student.examinationLevel": 1, "student.examType": examType } },
      { $group: { _id: "$student.districtId", count: { $sum: 1 } } },
    ]) : [];
    const downloadCounts = new Map(districtDownloads.map(item => [String(item._id), item.count]));
    const rows = districts
      .map(district => ({ District: district.districtName, Count: counts.get(String(district._id)) || 0, ...(includeAdmitCardDownloads ? { "Admit Card Downloads": downloadCounts.get(String(district._id)) || 0 } : {}) }))
      .sort((a, b) => b.Count - a.Count || a.District.localeCompare(b.District))
      .map((row, index) => ({ "#": index + 1, ...row }));
    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "District Wise");
    worksheet["!cols"] = [{ wch: 8 }, { wch: 28 }, { wch: 14 }];
    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${examType}_district_wise_report.xlsx"`);
    res.setHeader("Content-Length", String(buffer.length));
    return res.send(buffer);
  }

  const districtId = String(req.query.districtId || "").trim();
  const blockId = String(req.query.blockId || "").trim();
  const schoolTypes = parseDashboardSchoolTypes(req.query.schoolTypes);
  const countThreshold = parseDashboardCountThreshold(req.query.registrationCount);
  if (districtId && !mongoose.Types.ObjectId.isValid(districtId)) throw new ApiError(400, "Invalid districtId");
  if (blockId && !mongoose.Types.ObjectId.isValid(blockId)) throw new ApiError(400, "Invalid blockId");

  let rows = [];
  let filename = "";
  if (view === "district-block") {
    const blockFilter = { isActive: true };
    const studentMatch = { isActive: true, examinationLevel: 1, examType, districtId: { $ne: null }, blockDistrictId: { $ne: null } };
    if (districtId) { blockFilter.districtId = districtId; studentMatch.districtId = new mongoose.Types.ObjectId(districtId); }
    const [districts, blocks, registrationCounts] = await Promise.all([
      District.find({ isActive: true, ...(districtId ? { _id: districtId } : {}) }).select("districtName").lean(),
      Block.find(blockFilter).select("districtId blockName").lean(),
      Student.aggregate([{ $match: studentMatch }, { $group: { _id: { districtId:"$districtId", blockId:"$blockDistrictId" }, count: { $sum:1 } } }]),
    ]);
    const counts = new Map(registrationCounts.map(item=>[`${String(item._id.districtId)}:${String(item._id.blockId)}`,item.count]));
    const districtMap = new Map(districts.map(d=>[String(d._id),d.districtName]));
    rows = blocks.map(block=>({
      District:districtMap.get(String(block.districtId))||"-", Block:block.blockName,
      Count:counts.get(`${String(block.districtId)}:${String(block._id)}`)||0,
    })).sort((a,b)=>b.Count-a.Count||a.District.localeCompare(b.District)||a.Block.localeCompare(b.Block))
      .map((row,index)=>({"#":index+1,...row}));
    filename = `${examType}_district_block_report.xlsx`;
  } else {
    const blockFilter = { isActive:true };
    const schoolFilter = { isActive:true };
    const studentMatch = { isActive:true, examinationLevel:1, examType, blockDistrictId:{ $ne:null }, schoolDistrictId:{ $ne:null } };
    if (districtId) { blockFilter.districtId=districtId; schoolFilter.districtId=districtId; studentMatch.districtId=new mongoose.Types.ObjectId(districtId); }
    if (blockId) { blockFilter._id=blockId; schoolFilter.blockId=blockId; studentMatch.blockDistrictId=new mongoose.Types.ObjectId(blockId); }
    if (schoolTypes.length) schoolFilter.schoolType={ $in:schoolTypes };
    const [blocks,schools,schoolCounts]=await Promise.all([
      Block.find(blockFilter).select("districtId blockName").lean(),
      School.find(schoolFilter).select("districtId blockId schoolName schoolType").lean(),
      Student.aggregate([{ $match:studentMatch },{ $group:{ _id:{ blockId:"$blockDistrictId",schoolId:"$schoolDistrictId" },count:{ $sum:1 } } }]),
    ]);
    const districtIds=[...new Set(blocks.map(b=>String(b.districtId)).filter(Boolean))];
    const districts=await District.find({ _id:{ $in:districtIds } }).select("districtName").lean();
    const districtMap=new Map(districts.map(d=>[String(d._id),d.districtName]));
    const counts=new Map(schoolCounts.map(item=>[`${String(item._id.blockId)}:${String(item._id.schoolId)}`,item.count]));
    const blockMap=new Map(blocks.map(b=>[String(b._id),b]));
    rows=schools.map(school=>{
      const block=blockMap.get(String(school.blockId));
      return { District:districtMap.get(String(school.districtId))||"-",Block:block?.blockName||"-",School:school.schoolName,
        Count:counts.get(`${String(school.blockId)}:${String(school._id)}`)||0 };
    }).filter(row=>countThreshold===null||row.Count<=countThreshold)
      .sort((a,b)=>b.Count-a.Count||a.District.localeCompare(b.District)||a.Block.localeCompare(b.Block)||a.School.localeCompare(b.School))
      .map((row,index)=>({"#":index+1,...row}));
    filename=`${examType}_block_school_report.xlsx`;
  }
  // Include L1 admit-card download counts only when the matching dashboard toggle is enabled.
  if (includeAdmitCardDownloads) {
  const downloadedRows = await AdmitCard.aggregate([
    { $match: { examType, examinationLevel: "L1", L1AdmitCardDownloaded: true } },
    { $lookup: { from: "students", localField: "studentId", foreignField: "_id", as: "student" } },
    { $unwind: "$student" },
    { $match: { "student.isActive": true, "student.examinationLevel": 1, "student.examType": examType,
      ...(districtId ? { "student.districtId": new mongoose.Types.ObjectId(districtId) } : {}),
      ...(blockId ? { "student.blockDistrictId": new mongoose.Types.ObjectId(blockId) } : {}) } },
    { $group: { _id: { districtId: "$student.districtId", blockId: "$student.blockDistrictId", schoolId: "$student.schoolDistrictId" }, count: { $sum: 1 } } },
  ]);
  const downloadedBySchool = new Map(downloadedRows.map(item => [`${String(item._id.blockId)}:${String(item._id.schoolId)}`, item.count]));
  const downloadedByBlock = new Map();
  for (const item of downloadedRows) {
    const key = String(item._id.blockId);
    downloadedByBlock.set(key, (downloadedByBlock.get(key) || 0) + item.count);
  }
  if (view === "block-school") {
    const schoolsForExport = await School.find({ isActive: true, ...(districtId ? { districtId } : {}), ...(blockId ? { blockId } : {}), ...(schoolTypes.length ? { schoolType: { $in: schoolTypes } } : {}) }).select("_id blockId schoolName").lean();
    const blockLookup = await Block.find({ _id: { $in: schoolsForExport.map(school => school.blockId) } }).select("_id blockName districtId").lean();
    const blockById = new Map(blockLookup.map(block => [String(block._id), block]));
    const districtLookup = await District.find({ _id: { $in: blockLookup.map(block => block.districtId) } }).select("_id districtName").lean();
    const districtById = new Map(districtLookup.map(district => [String(district._id), district.districtName]));
    const byName = new Map(schoolsForExport.map(school => { const block = blockById.get(String(school.blockId)); return [`${districtById.get(String(block?.districtId)) || "-"}:${block?.blockName || "-"}:${school.schoolName}`, downloadedBySchool.get(`${String(school.blockId)}:${String(school._id)}`) || 0]; }));
    rows = rows.map(row => ({ ...row, "Admit Card Downloads": byName.get(`${row.District}:${row.Block}:${row.School}`) || 0 }));
  } else {
    const blocksForExport = await Block.find({ isActive: true, ...(districtId ? { districtId } : {}) }).select("_id blockName districtId").lean();
    const districtRows = await District.find({ _id: { $in: blocksForExport.map(block => block.districtId) } }).select("_id districtName").lean();
    const districtNames = new Map(districtRows.map(district => [String(district._id), district.districtName]));
    const byName = new Map(blocksForExport.map(block => [`${districtNames.get(String(block.districtId)) || "-"}:${block.blockName}`, downloadedByBlock.get(String(block._id)) || 0]));
    rows = rows.map(row => ({ ...row, "Admit Card Downloads": byName.get(`${row.District}:${row.Block}`) || 0 }));
  }
  }
  const worksheet=XLSX.utils.json_to_sheet(rows);
  const workbook=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook,worksheet,"Report");
  worksheet["!cols"]=Object.keys(rows[0]||{}).map(key=>({wch:Math.max(8,key.length+4)}));
  const buffer=XLSX.write(workbook,{type:"buffer",bookType:"xlsx"});
  res.setHeader("Content-Type","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition",`attachment; filename="${filename}"`);
  res.setHeader("Content-Length",String(buffer.length));
  res.send(buffer);
});

export const publicLevel1SchoolDashboard = asyncHandler(async (req, res) => {
  const examType = getExam(req.params.examType).code;
  const { districtId, blockId, schoolId } = req.query;

  const districts = await District.find({ isActive: true }).select("districtName").sort({ districtName: 1 }).lean();

  if (!districtId || !blockId || !schoolId) {
    return res.json(new ApiResponse(200, {
      examType,
      districts,
      selected: null,
      students: [],
      total: 0,
    }, "Select district, block and school to view registrations"));
  }

  const school = await School.findOne({
    _id: schoolId,
    districtId,
    blockId,
    isActive: true,
  }).lean();

  if (!school) throw new ApiError(400, "Selected school does not belong to the selected district and block");

  const [district, block, students] = await Promise.all([
    District.findOne({ _id: districtId, isActive: true }).select("districtName").lean(),
    Block.findOne({ _id: blockId, districtId, isActive: true }).select("blockName").lean(),
    Student.find({
      isActive: true,
      examinationLevel: 1,
      examType,
      districtId,
      blockDistrictId: blockId,
      schoolDistrictId: schoolId,
    })
      .select("studentSrn name fatherName studentImage districtId blockDistrictId schoolDistrictId")
      .sort({ name: 1, studentSrn: 1 })
      .limit(5000)
      .lean(),
  ]);

  const downloadedStudentIds = new Set((await AdmitCard.find({ studentId: { $in: students.map(student => student._id) }, examType, examinationLevel: "L1", L1AdmitCardDownloaded: true }).select("studentId").lean()).map(row => String(row.studentId)));
  const output = [];
  for (const student of students) {
    const key = getStoredFileKey(student.studentImage);
    let previewUrl = student.studentImage?.url || null;
    if (key) {
      try {
        previewUrl = await getSignedUrlForSpacesKey(key, 900);
      } catch (error) {
        console.error("Unable to sign public dashboard student image", error);
      }
    }

    output.push({
      _id: student._id,
      studentSrn: student.studentSrn,
      name: student.name,
      fatherName: student.fatherName,
      districtName: district?.districtName || "-",
      blockName: block?.blockName || "-",
      schoolName: school.schoolName,
      studentImage: previewUrl,
      admitCardDownloaded: downloadedStudentIds.has(String(student._id)),
    });
  }

  res.json(new ApiResponse(200, {
    examType,
    selected: {
      districtId,
      blockId,
      schoolId,
      districtName: district?.districtName || "-",
      blockName: block?.blockName || "-",
      schoolName: school.schoolName,
    },
    students: output,
    total: output.length,
  }, "Level 1 school dashboard fetched successfully"));
});

export const downloadAcknowledgement = asyncHandler(async (req, res) => {
  req.setTimeout(0); res.setTimeout(0);
  const student = await Student.findOne({
    slipId: req.params.slipId,
    isActive: true,
  }).lean();

  if (!student) throw new ApiError(404, "Acknowledgement slip not found");

  const isDownloadRequest = String(req.query.download || "") === "1";
  if (!req.user && isDownloadRequest) {
    const requestedSrn = String(req.query.srn || "").trim();
    const requestedMobile = String(req.query.mobile || "").replace(/\\D/g, "");
    const registeredMobile = String(student.mobile || "").replace(/\\D/g, "");

    if (!requestedSrn || !requestedMobile) {
      throw new ApiError(400, "SRN and registered mobile number are required to download the acknowledgement slip.");
    }
    if (
      requestedSrn !== String(student.studentSrn || "").trim() ||
      !registeredMobile ||
      requestedMobile !== registeredMobile
    ) {
      throw new ApiError(403, "SRN or registered mobile number does not match our records. Please check your details.");
    }
  }

  const exam = getExam(student.examType);
  const hideSlipId = !req.user && String(req.query.preview || "") === "1";
  const acknowledgementStudent = hideSlipId ? { ...student, slipId: "" } : student;
  const [district, block, school] = await Promise.all([
    student.districtId ? District.findById(student.districtId).lean() : null,
    student.blockDistrictId ? Block.findById(student.blockDistrictId).lean() : null,
    student.schoolDistrictId ? School.findById(student.schoolDistrictId).lean() : null,
  ]);

  await createL1AcknowledgementSlip({
    student: acknowledgementStudent,
    exam,
    district,
    block,
    school,
    res,
    download: String(req.query.download || "") === "1",
  });
});

export const bulkDownloadAcknowledgements = asyncHandler(async (req, res) => {
  req.setTimeout(0); res.setTimeout(0);
  const ids = Array.isArray(req.body?.studentIds) ? req.body.studentIds.map(String).filter(Boolean) : [];
  const examType = req.body?.examType ? getExam(req.body.examType).code : null;
  const allRegistrations = req.body?.allRegistrations === true;
  if (!ids.length) throw new ApiError(400, "Select at least one student");
  if (ids.length > 100) throw new ApiError(400, "You can download a maximum of 100 acknowledgement slips at once");
  if (allRegistrations && !examType) throw new ApiError(400, "examType is required for all-registration downloads");
  if (allRegistrations) await requireAllRegistrationDashboardAccess(req, examType);

  const filter = {
    _id: { $in: ids.filter((id) => mongoose.Types.ObjectId.isValid(id)) },
    isActive: true,
    ...(allRegistrations ? {} : { isRegisteredBy: req.user._id }),
    ...(examType ? { examType } : {}),
  };
  const students = await Student.find(filter).lean();
  if (!students.length) throw new ApiError(404, "No selected registrations were found");

  const districtIds = [...new Set(students.map((s) => String(s.districtId)).filter(Boolean))];
  const blockIds = [...new Set(students.map((s) => String(s.blockDistrictId)).filter(Boolean))];
  const schoolIds = [...new Set(students.map((s) => String(s.schoolDistrictId)).filter(Boolean))];
  const [districts, blocks, schools] = await Promise.all([
    District.find({ _id: { $in: districtIds } }).lean(),
    Block.find({ _id: { $in: blockIds } }).lean(),
    School.find({ _id: { $in: schoolIds } }).lean(),
  ]);
  const districtMap = new Map(districts.map((item) => [String(item._id), item]));
  const blockMap = new Map(blocks.map((item) => [String(item._id), item]));
  const schoolMap = new Map(schools.map((item) => [String(item._id), item]));

  const files = [];
  for (const student of students) {
    const exam = getExam(student.examType);
    const pdf = await createL1AcknowledgementSlip({
      student,
      exam,
      district: districtMap.get(String(student.districtId)),
      block: blockMap.get(String(student.blockDistrictId)),
      school: schoolMap.get(String(student.schoolDistrictId)),
    });
    files.push({ name: `${student.studentSrn}_${student.slipId}_ack.pdf`, data: pdf });
  }

  const zip = createZip(files);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", 'attachment; filename="student_acknowledgements.zip"');
  res.setHeader("Content-Length", String(zip.length));
  res.send(zip);
});


export const bulkDownloadAdmitCards = asyncHandler(async (req, res) => {
  req.setTimeout(0); res.setTimeout(0);
  const ids = Array.isArray(req.body?.studentIds) ? req.body.studentIds.map(String).filter(Boolean) : [];
  const examType = getExam(req.body?.examType || "HS100").code;
  const allRegistrations = req.body?.allRegistrations === true;
  if (!ids.length) throw new ApiError(400, "Select at least one student");
  if (ids.length > 100) throw new ApiError(400, "You can download a maximum of 100 admit cards at once");
  if (allRegistrations) await requireAllRegistrationDashboardAccess(req, examType);

  const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
  const filter = {
    _id: { $in: validIds },
    examType,
    isActive: true,
    ...(allRegistrations ? {} : { isRegisteredBy: req.user._id }),
  };
  if (!allRegistrations) {
    const regionFilter = await regionStudentFilter(req.user._id);
    if (regionFilter._id === null) throw new ApiError(403, "You do not have access to the selected students' region");
    if (regionFilter.$or) filter.$and = [{ $or: regionFilter.$or }];
  }

  const examName = examType === "MB" ? "Mission Buniyaad" : "Haryana Super 100";
  const filePrefix = examType.toLowerCase();
  const students = await Student.find(filter)
    .populate("districtId", "districtName")
    .populate("blockDistrictId", "blockName")
    .populate("schoolDistrictId", "schoolName")
    .lean();
  if (!students.length) throw new ApiError(404, `No selected ${examName} registrations were found`);
  if (students.length !== validIds.length) {
    throw new ApiError(403, "One or more selected registrations are not available under your access");
  }

  const studentIds = students.map((student) => student._id);
  const cards = await AdmitCard.find({
    studentId: { $in: studentIds },
    examType,
    examinationLevel: "L1",
  }).populate("L1ExaminationCenter", "examinationCenter examinationCenterCode").lean();
  const cardByStudent = new Map(cards.map((card) => [String(card.studentId), card]));
  const missing = students.filter((student) => !cardByStudent.has(String(student._id)));
  if (missing.length) {
    const srns = missing.slice(0, 10).map((student) => student.studentSrn).join(", ");
    throw new ApiError(404, `L1 admit card has not been generated for: ${srns}${missing.length > 10 ? "…" : ""}`);
  }

  const files = [];
  for (const student of students) {
    const card = cardByStudent.get(String(student._id));
    const pdf = await buildHs100AdmitCardPdf(student, card);
    files.push({ name: `${student.studentSrn}_${filePrefix}_l1admitcard.pdf`, data: pdf });
    await AdmitCard.updateOne({ _id: card._id }, { $set: { L1AdmitCardDownloaded: true } });
  }

  const zip = createZip(files);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${examType}_L1_Admit_Cards.zip"`);
  res.setHeader("Content-Length", String(zip.length));
  res.send(zip);
});

// Backward-compatible export name for existing route imports or integrations.
export const bulkDownloadHs100AdmitCards = bulkDownloadAdmitCards;

export const generateBulkTemplate = asyncHandler(async (req, res) => {
  await assertBulkExamAllowed(req.user, req.body.examType);
  req.setTimeout(0); res.setTimeout(0);
  const {
    districtId,
    blockId,
    schoolDistrictId,
    schoolEntry = "db",
    schoolNameManual = "",
    classOfStudent,
    examType,
    count,
  } = req.body;

  if (!districtId || !blockId || !classOfStudent) {
    throw new ApiError(400, "District, block and class are required");
  }

  if (!schoolDistrictId) throw new ApiError(400, "School is required");
  if (!Number.isInteger(Number(count)) || Number(count) < 1 || Number(count) > 500) throw new ApiError(400, "No. of students must be between 1 and 500");

  const district = await District.findOne({ _id: districtId, isActive: true }).lean();
  const block = await Block.findOne({ _id: blockId, districtId, isActive: true }).lean();
  const school = await School.findOne({
    _id: schoolDistrictId,
    districtId,
    blockId,
    isActive: true,
  }).lean();

  if (!district) throw new ApiError(404, "District not found");
  if (!block) throw new ApiError(404, "Block not found");
  if (!school) throw new ApiError(404, "School not found");

  const payload = {
    districtId: district._id,
    blockDistrictId: block._id,
    schoolDistrictId: school._id,
    schoolEntry: "db",
    schoolNameManual: null,
  };

  await ensurePayloadInRegion(req.user._id, payload);

  // Keep the workbook's visible labels user-friendly. Upload processing below
  // maps these labels back to the existing internal field names.
  const templateColumns = [
    "SRN",
    "Name",
    "Father",
    "D.O.B (dd-mm-yyyy)",
    "Gender (M/F/OTHER)",
    "Category (BCA/BCB/GEN/SC/ST/OTHER)",
    "Mobile",
    "District",
    "Block",
    "School",
    `Previous Class Annual Exam Percentage (class ${String(examType).toUpperCase() === "HS100" ? "09th" : "07th"})`,
    "Class",
  ];

  const rows = Array.from(
    { length: Math.min(Math.max(Number(count), 1), 500) },
    () => ({
      SRN: "",
      Name: "",
      Father: "",
      "D.O.B (dd-mm-yyyy)": "",
      "Gender (M/F/OTHER)": "",
      "Category (BCA/BCB/GEN/SC/ST/OTHER)": "",
      Mobile: "",
      District: district.districtName,
      Block: block.blockName,
      School: school.schoolName,
      [templateColumns[10]]: "",
      Class: Number(classOfStudent),
    })
  );

  const worksheet = XLSX.utils.json_to_sheet(rows, { header: templateColumns });
  worksheet["!cols"] = templateColumns.map((header) => ({ wch: Math.max(16, header.length + 2) }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Student Registrations");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="student-registration-template.xlsx"');
  res.send(buffer);
});

export const bulkRegisterStudents = asyncHandler(async (req, res) => {
  await assertBulkExamAllowed(req.user, req.body.examType);
  await assertRegistrationOpen(req.body.examType);
  if (!req.file) throw new ApiError(400, "Excel file is required");

  const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const uploadedRows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
  // Accept the renamed template headers while preserving compatibility with
  // older templates and the existing validation/database field names.
  const headerAliases = {
    SRN: "studentSrn",
    Name: "name",
    Father: "fatherName",
    "D.O.B (dd-mm-yyyy)": "dob (dd-mm-yyyy)",
    "Gender (M/F/OTHER)": "gender (M/F/OTHER)",
    "Category (BCA/BCB/GEN/SC/ST/OTHER)": "category (BCA/BCB/GEN/SC/ST/OTHER)",
    Mobile: "mobile",
    District: "districtName",
    Block: "blockName",
    School: "schoolName",
    "Previous Class Annual Exam Percentage": "previousClassAnnualExamPercentage",
    "Previous Class Annual Exam Percentage (class 09th)": "previousClassAnnualExamPercentage",
    "Previous Class Annual Exam Percentage (class 0th)": "previousClassAnnualExamPercentage",
    Class: "class",
  };
  const rows = uploadedRows.map((row) => Object.entries(row).reduce((normalized, [header, value]) => {
    normalized[headerAliases[header] || header] = value;
    return normalized;
  }, {}));
  const examType = getExam(req.body.examType).code;
  const created = [];
  const updated = [];
  const errors = [];
  // Avoid resolving the same district/block/school combination repeatedly
  // when a template contains many students from the same school.
  const regionCache = new Map();

  for (let index = 0; index < rows.length; index += 1) {
    try {
      const row = rows[index];
      const resolvedRow = await resolveBulkRegion(row, regionCache);
      const payload = sanitize(resolvedRow, examType, { bulk: true });
      await validateStudent(payload, examType, { bulk: true });
      await ensurePayloadInRegion(req.user._id, payload);

      const existing = await Student.findOne({
        studentSrn: payload.studentSrn,
        examType,
        isActive: true,
      });

      if (existing) {
        if (String(existing.isRegisteredBy || "") !== String(req.user._id)) {
          throw new ApiError(409, "This SRN is already registered by another user and cannot be updated from bulk upload");
        }
        if (existing.isVerified) {
          throw new ApiError(409, "This registration is already verified and cannot be updated from bulk upload");
        }


        

        const beforeUpdate = existing.toObject();
        const merged = { ...beforeUpdate, ...payload, examType };
        await validateStudent(merged, examType, { bulk: true });
        const updatedStudent = await Student.findByIdAndUpdate(existing._id, {
          $set: {
            ...payload,
            updatedBy: req.user._id,
            isRegisteredBy: req.user._id,
            isBulkRegistered: true,
            // Bulk registrations are considered genuine and therefore bypass
            // the manual verification workflow. This applies ONLY to bulk uploads.
            isVerified: true,
            verificationStatus: "Verified",
            verifiedBy: null,
            verifiedAt: new Date(),
            registrationFormVerificationRemark: BULK_VERIFICATION_REMARK,
          },
        }, { new: true, runValidators: true });
        await createStudentUpdateLog({
          student: updatedStudent,
          before: beforeUpdate,
          updatedBy: req.user._id,
          source: "BULK",
        });
        updated.push({ row: index + 2, id: existing._id, slipId: existing.slipId });
        continue;
      }

      // IMPORTANT: createStudent must receive the RESOLVED row, not the raw
      // Excel row. The raw row contains districtName/blockName/schoolName;
      // resolvedRow contains the Mongo ObjectIds generated by the backend.
      const student = await createStudent(resolvedRow, {
        examType,
        userId: req.user._id,
        isBulkRegistered: true,
        verified: true,
        verifiedByUserId: null,
        verificationRemark: BULK_VERIFICATION_REMARK,
      });
      created.push({ row: index + 2, id: student._id, slipId: student.slipId });
    } catch (error) {
      errors.push({ row: index + 2, message: error.message, data: rows[index] });
    }
  }

  res.status(201).json(
    new ApiResponse(201, {
      created,
      updated,
      errors,
      totalRows: rows.length,
    }, "Bulk registration processed")
  );
});
