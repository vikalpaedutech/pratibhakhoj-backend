import mongoose from "mongoose";
import { ExaminationCenter } from "../../models/portal/examinationCenter.models.js";
import { SchoolPreference } from "../../models/portal/schoolPreference.models.js";
import { District } from "../../models/portal/district.models.js";
import { Block } from "../../models/portal/block.models.js";
import { School } from "../../models/portal/school.models.js";
import { BlockCenterRequirement } from "../../models/portal/blockCenterRequirement.models.js";
import { SchoolCenterPreferenceSettings } from "../../models/portal/schoolCenterPreferenceSettings.models.js";
import { BlockSchoolCenterPreference } from "../../models/portal/blockSchoolCenterPreference.models.js";
import { UserRegionAccess } from "../../models/portal/userRegionAccess.models.js";
import { Role } from "../../models/portal/role.models.js";
import { User } from "../../models/portal/user.models.js";
import { Student } from "../../models/portal/student.models.js";
import { ApiError } from "../../utils/api-error.js";
import { ApiResponse } from "../../utils/api-response.js";
import { asyncHandler } from "../../utils/async-handler.js";


const assertPreferenceProgramOpen = async (req, examType) => {
  const program = String(examType || "MB").toUpperCase();
  const settings = await SchoolCenterPreferenceSettings.findOne({ key: "global" }).lean();
  const isOpen = program === "HS100" ? settings?.hs100PreferenceOpen !== false : settings?.mbPreferenceOpen !== false;
  if (isOpen) return;
  const role = await Role.findById(req.user.roleId).select("code").lean();
  if (role?.code !== "ADMIN") throw new ApiError(403, `${program} School Preference is currently closed by administrator.`);
};

const assertDistrictRegionAccess = async (req, districtId) => {
  const role = await Role.findById(req.user.roleId).select("code").lean();
  if (role?.code === "ADMIN") return;
  const access = await UserRegionAccess.find({ userId: req.user._id }).lean();
  if (access.some(row => row.scope === "global")) return;
  const allowedDistricts = new Set(access.filter(row => row.scope === "district" && row.districtId).map(row => String(row.districtId)));
  const blockIds = access.filter(row => row.scope === "block" && row.blockId).map(row => row.blockId);
  const schoolIds = access.filter(row => row.scope === "school" && row.schoolId).map(row => row.schoolId);
  const [blockDistricts, schoolDistricts] = await Promise.all([
    blockIds.length ? Block.find({ _id: { $in: blockIds }, isActive: true }).distinct("districtId") : [],
    schoolIds.length ? School.find({ _id: { $in: schoolIds }, isActive: true }).distinct("districtId") : [],
  ]);
  [...blockDistricts, ...schoolDistricts].forEach(id => allowedDistricts.add(String(id)));
  if (!allowedDistricts.has(String(districtId))) throw new ApiError(403, "You do not have access to this district.");
};

const centerPayload = async (body) => {
  const district = await District.findOne({ _id: body.districtId, isActive: true }).lean();
  const block = await Block.findOne({ _id: body.blockId, districtId: body.districtId, isActive: true }).lean();
  if (!district || !block) throw new ApiError(400, "Valid district and block are required");
  const payload = {
    examinationCenter: String(body.examinationCenter || "").trim(),
    examinationCenterCode: String(body.examinationCenterCode || "").trim().toUpperCase(),
    districtName: district.districtName, districtId: district._id,
    blockName: block.blockName, blockId: block._id,
    examinationCenterCapacity: Number(body.examinationCenterCapacity),
    adjustments: null, examType: body.examType || "",
    examLevel: "1", paperCount: null,
  };
  if (!payload.examinationCenter || !payload.examinationCenterCode || !Number.isFinite(payload.examinationCenterCapacity) || payload.examinationCenterCapacity < 1) {
    throw new ApiError(400, "Please enter center name, center code and a valid capacity (minimum 1).");
  }
  return payload;
};



// Reuse a previously deactivated center with the same code/program instead of
// letting inactive historical records block a new active center.
const createOrReactivateExaminationCenter = async (payload, userId) => {
  const existing = await ExaminationCenter.findOne({
    examinationCenterCode: payload.examinationCenterCode,
    examType: payload.examType,
  });
  if (existing?.isActive) {
    throw new ApiError(409, "An active examination center with this code and exam type already exists.");
  }
  if (existing) {
    Object.assign(existing, payload, { isActive: true, createdBy: userId || null });
    await existing.save();
    return existing;
  }
  return ExaminationCenter.create({ ...payload, isActive: true, createdBy: userId || null });
};

export const listExaminationCenters = asyncHandler(async (req, res) => {
  const filter = { isActive: true };
  for (const key of ["districtId", "blockId"]) if (req.query[key]) filter[key] = req.query[key];
  if (req.query.search) filter.$or = ["examinationCenter", "examinationCenterCode"].map((key) => ({ [key]: { $regex: req.query.search, $options: "i" } }));
  const rows = await ExaminationCenter.find(filter).sort({ districtName: 1, blockName: 1, examinationCenter: 1 }).lean();
  res.json(new ApiResponse(200, rows, "Examination centers fetched"));
});

export const initiateCenterSequence = asyncHandler(async (req, res) => {
  const examType = String(req.body?.examType || "").trim().toUpperCase();
  const offset = Math.max(0, Number.parseInt(req.body?.offset ?? 0, 10) || 0);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.body?.limit ?? 25, 10) || 25));
  if (!["MB", "HS100"].includes(examType)) throw new ApiError(400, "Select a valid exam type (MB or HS100)");

  const centers = await ExaminationCenter.find({ isActive: true, examType })
    .select("_id blockId blockName examinationCenter")
    .sort({ blockName: 1, examinationCenter: 1, _id: 1 })
    .collation({ locale: "en", strength: 2 })
    .lean();

  const grouped = new Map();
  for (const center of centers) {
    const key = String(center.blockId);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(center);
  }
  for (const [blockId, rows] of grouped) {
    if (rows.length > 10) {
      throw new ApiError(400, `Block ${rows[0]?.blockName || blockId} has ${rows.length} active ${examType} centers. The requested roll-number format supports a maximum of 10 centers per block (0-9).`);
    }
  }

  const numbered = [];
  for (const rows of grouped.values()) {
    rows.forEach((center, index) => numbered.push({ _id: center._id, centerNumberInBlock: index }));
  }
  numbered.sort((a, b) => {
    const ai = centers.findIndex(c => String(c._id) === String(a._id));
    const bi = centers.findIndex(c => String(c._id) === String(b._id));
    return ai - bi;
  });

  const batch = numbered.slice(offset, offset + limit);
  if (batch.length) {
    await ExaminationCenter.bulkWrite(batch.map(row => ({
      updateOne: {
        filter: { _id: row._id, examType, isActive: true },
        update: { $set: { centerNumberInBlock: row.centerNumberInBlock } },
      },
    })), { ordered: true });
  }

  const processed = Math.min(offset + batch.length, numbered.length);
  res.json(new ApiResponse(200, {
    examType,
    total: numbered.length,
    processed,
    nextOffset: processed,
    done: processed >= numbered.length,
  }, `Center sequence updated: ${processed} of ${numbered.length}`));
});

export const createExaminationCenter = asyncHandler(async (req, res) => {
  const row = await createOrReactivateExaminationCenter(await centerPayload(req.body), req.user?._id);
  res.status(201).json(new ApiResponse(201, row, "Examination center created"));
});

export const bulkCreateExaminationCenters = asyncHandler(async (req, res) => {
  const rows = Array.isArray(req.body?.centers) ? req.body.centers : [];
  if (!rows.length) throw new ApiError(400, "centers array is required");
  if (rows.length > 2000) throw new ApiError(400, "Maximum 2000 centers per upload");
  const prepared = [];
  for (let i = 0; i < rows.length; i++) {
    try { prepared.push(await centerPayload(rows[i])); }
    catch (e) { throw new ApiError(400, `Row ${i + 1}: ${e.message}`); }
  }
  const operations = prepared.map((item) => ({
    updateOne: {
      filter: { examinationCenterCode: item.examinationCenterCode, examType: item.examType },
      update: { $set: { ...item, isActive: true, createdBy: req.user?._id || null } },
      upsert: true,
    },
  }));
  const result = await ExaminationCenter.bulkWrite(operations, { ordered: true });
  res.status(201).json(new ApiResponse(201, {
    inserted: result.upsertedCount || 0,
    updated: result.modifiedCount || 0,
    matched: result.matchedCount || 0,
  }, "Bulk centers imported"));
});

export const updateExaminationCenter = asyncHandler(async (req, res) => {
  const update = await centerPayload(req.body);
  const row = await ExaminationCenter.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true });
  if (!row) throw new ApiError(404, "Examination center not found");
  await SchoolPreference.updateMany({ examinationCenter: row._id }, { $set: { examinationCenterCode: row.examinationCenterCode, examinationCenterName: row.examinationCenter } });
  res.json(new ApiResponse(200, row, "Examination center updated"));
});

export const disableExaminationCenter = asyncHandler(async (req, res) => {
  const row = await ExaminationCenter.findByIdAndUpdate(req.params.id, { $set: { isActive: false } }, { new: true });
  if (!row) throw new ApiError(404, "Examination center not found");
  res.json(new ApiResponse(200, row, "Examination center disabled"));
});

export const listSchoolPreferences = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.districtId) filter["school.districtId"] = req.query.districtId;
  if (req.query.blockId) filter["school.blockId"] = req.query.blockId;
  const rows = await SchoolPreference.find().populate({ path: "schoolId", select: "schoolCode schoolName districtId blockId", populate: [{ path: "districtId", select: "districtName" }, { path: "blockId", select: "blockName" }] }).populate("examinationCenter", "examinationCenter examinationCenterCode").lean();
  const search = String(req.query.search || "").trim().toLowerCase();
  const result = rows.filter((r) => {
    const s = r.schoolId || {};
    if (req.query.districtId && String(s.districtId?._id || s.districtId) !== String(req.query.districtId)) return false;
    if (req.query.blockId && String(s.blockId?._id || s.blockId) !== String(req.query.blockId)) return false;
    if (search && ![r.schoolName, r.schoolCode, s.schoolName, s.schoolCode].some((v) => String(v || "").toLowerCase().includes(search))) return false;
    return true;
  });
  res.json(new ApiResponse(200, result, "School preferences fetched"));
});

export const saveSchoolPreferences = asyncHandler(async (req, res) => {
  const { examinationCenterId, schoolIds, visibleSchoolIds = schoolIds } = req.body || {};
  if (!examinationCenterId || !Array.isArray(schoolIds) || !Array.isArray(visibleSchoolIds)) throw new ApiError(400, "examinationCenterId, schoolIds and visibleSchoolIds are required");
  const center = await ExaminationCenter.findOne({ _id: examinationCenterId, isActive: true }).lean();
  if (!center) throw new ApiError(404, "Examination center not found");
  const schools = await School.find({ _id: { $in: schoolIds }, isActive: true }).lean();
  if (schools.length !== new Set(schoolIds.map(String)).size) throw new ApiError(400, "One or more selected schools are invalid");
  if (visibleSchoolIds.length) {
    await SchoolPreference.deleteMany({ examinationCenter: center._id, schoolId: { $in: visibleSchoolIds, $nin: schoolIds } });
  }
  const ops = schools.map((school) => ({
    updateOne: {
      filter: { schoolId: school._id },
      update: { $set: { schoolId: school._id, schoolCode: school.schoolCode || "", schoolName: school.schoolName, examinationCenter: center._id, examinationCenterCode: center.examinationCenterCode, examinationCenterName: center.examinationCenter } },
      upsert: true,
    },
  }));
  if (ops.length) await SchoolPreference.bulkWrite(ops);
  res.json(new ApiResponse(200, { saved: schools.length, examinationCenter: center }, "School center preferences saved"));
});



export const getSchoolCenterPreferenceSettings = asyncHandler(async (_req, res) => {
  const settings = await SchoolCenterPreferenceSettings.findOne({ key: "global" }).lean();
  res.json(new ApiResponse(200, {
    mbPreferenceOpen: settings?.mbPreferenceOpen !== false,
    hs100PreferenceOpen: settings?.hs100PreferenceOpen !== false,
  }, "School center preference settings fetched"));
});

export const updateSchoolCenterPreferenceSettings = asyncHandler(async (req, res) => {
  const { mbPreferenceOpen, hs100PreferenceOpen } = req.body || {};
  if (typeof mbPreferenceOpen !== "boolean" || typeof hs100PreferenceOpen !== "boolean") {
    throw new ApiError(400, "Both preference status values must be boolean");
  }
  const settings = await SchoolCenterPreferenceSettings.findOneAndUpdate(
    { key: "global" },
    { $set: { mbPreferenceOpen, hs100PreferenceOpen, updatedBy: req.user._id } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  ).lean();
  res.json(new ApiResponse(200, { mbPreferenceOpen: settings.mbPreferenceOpen, hs100PreferenceOpen: settings.hs100PreferenceOpen }, "School center preference settings updated"));
});

export const listBlockCenterRequirements = asyncHandler(async (req, res) => {
  // Query parameters must contain the district's MongoDB ID, never a
  // populated district object (which becomes "[object Object]" in a URL).
  const districtId = String(req.query.districtId || "").trim();
  if (!districtId) throw new ApiError(400, "districtId is required");
  if (!/^[a-f\d]{24}$/i.test(districtId)) {
    throw new ApiError(400, "Invalid districtId. Please select a valid district.");
  }
  const blocks = await Block.find({ districtId, isActive: true }).sort({ blockName: 1 }).lean();
  const requirements = await BlockCenterRequirement.find({ districtId }).lean();
  const byBlock = new Map(requirements.map((r) => [String(r.blockId), r]));
  const registrationCounts = await Student.aggregate([
    { $match: { blockDistrictId: { $in: blocks.map((b) => b._id) }, isActive: true, examType: { $in: ["MB", "HS100"] } } },
    { $group: { _id: { blockId: "$blockDistrictId", examType: "$examType" }, count: { $sum: 1 } } },
  ]);
  const registrationCountMap = new Map(registrationCounts.map((row) => [`${row._id.blockId}|${row._id.examType}`, row.count]));
  const rows = await Promise.all(blocks.map(async (block) => {
    const requirement = byBlock.get(String(block._id));
    return {
      blockId: block._id, blockName: block.blockName, districtId,
      registrationCountMB: registrationCountMap.get(`${block._id}|MB`) || 0,
      registrationCountHS100: registrationCountMap.get(`${block._id}|HS100`) || 0,
      expectedRegistrationsMB: requirement?.expectedRegistrationsMB ?? "",
      centersRequiredMB: requirement?.centersRequiredMB ?? "",
      expectedRegistrationsHS100: requirement?.expectedRegistrationsHS100 ?? "",
      centersRequiredHS100: requirement?.centersRequiredHS100 ?? "",
      // Legacy response fields retained for older clients.
      numberOfSchools: requirement?.numberOfSchools ?? 0,
      expectedRegistrationCount8: requirement?.expectedRegistrationCount8 ?? 0,
      expectedRegistrationCount10: requirement?.expectedRegistrationCount10 ?? 0,
      totalCentersRequired: requirement?.totalCentersRequired ?? 0,
      isSubmitted: Boolean(requirement),
    };
  }));
  res.json(new ApiResponse(200, rows, "Block center requirements fetched"));
});

export const saveBlockCenterRequirement = asyncHandler(async (req, res) => {
  const block = await Block.findOne({ _id: req.params.blockId, isActive: true }).populate("districtId", "districtName").lean();
  if (!block) throw new ApiError(404, "Block not found");
  await assertDistrictRegionAccess(req, block.districtId?._id || block.districtId);
  const [preferenceSettings, existingRequirement] = await Promise.all([
    SchoolCenterPreferenceSettings.findOne({ key: "global" }).lean(),
    BlockCenterRequirement.findOne({ blockId: block._id }).lean(),
  ]);
  const mbOpen = preferenceSettings?.mbPreferenceOpen !== false;
  const hs100Open = preferenceSettings?.hs100PreferenceOpen !== false;
  const values = {
    expectedRegistrationsMB: mbOpen ? Number(req.body.expectedRegistrationsMB) : (existingRequirement?.expectedRegistrationsMB ?? 0),
    centersRequiredMB: mbOpen ? Number(req.body.centersRequiredMB) : (existingRequirement?.centersRequiredMB ?? 0),
    expectedRegistrationsHS100: hs100Open ? Number(req.body.expectedRegistrationsHS100) : (existingRequirement?.expectedRegistrationsHS100 ?? 0),
    centersRequiredHS100: hs100Open ? Number(req.body.centersRequiredHS100) : (existingRequirement?.centersRequiredHS100 ?? 0),
  };
  const valuesToValidate = [
    ...(mbOpen ? [values.expectedRegistrationsMB, values.centersRequiredMB] : []),
    ...(hs100Open ? [values.expectedRegistrationsHS100, values.centersRequiredHS100] : []),
  ];
  if (valuesToValidate.some(v => !Number.isInteger(v) || v < 0)) {
    throw new ApiError(400, "Open program-wise values must be valid non-negative whole numbers");
  }
  const row = await BlockCenterRequirement.findOneAndUpdate(
    { blockId: block._id },
    { $set: { ...values, blockId: block._id, districtId: block.districtId._id, blockName: block.blockName, districtName: block.districtId.districtName, updatedBy: req.user._id } },
    { upsert: true, new: true, runValidators: true }
  );
  res.json(new ApiResponse(200, row, "Block details saved"));
});

export const listBlockExaminationCenters = asyncHandler(async (req, res) => {
  const block = await Block.findById(req.params.blockId).select("districtId").lean();
  if (!block) throw new ApiError(404, "Block not found");
  await assertDistrictRegionAccess(req, block.districtId);
  const centerFilter = { blockId: req.params.blockId, isActive: true };
  if (["MB", "HS100"].includes(String(req.query.program || "").toUpperCase())) centerFilter.examType = String(req.query.program).toUpperCase();
  const rows = await ExaminationCenter.find(centerFilter).sort({ createdAt: 1 }).lean();
  const counts = await SchoolPreference.aggregate([
    { $match: { examinationCenter: { $in: rows.map((r) => r._id) } } },
    { $group: { _id: "$examinationCenter", count: { $sum: 1 } } },
  ]);
  const countMap = new Map(counts.map((x) => [String(x._id), x.count]));
  const preferenceCounts = await BlockSchoolCenterPreference.aggregate([
    { $match: { preference1: { $in: rows.map(r => r._id) } } },
    { $project: { schoolId: 1, centers: { $setUnion: [["$preference1"], []] } } },
    { $unwind: "$centers" },
    { $match: { centers: { $in: rows.map(r => r._id) } } },
    { $group: { _id: "$centers", schools: { $addToSet: "$schoolId" } } },
    { $project: { count: { $size: "$schools" } } },
  ]);
  const preferenceCountMap = new Map(preferenceCounts.map(x => [String(x._id), x.count]));

  // Count actual registrations from schools whose saved preference points to each center.
  // The same school may have students in different exam programs, so counts are program-specific.
  const directPreferences = rows.length ? await SchoolPreference.find({ examinationCenter: { $in: rows.map((r) => r._id) } }).select("schoolId examinationCenter").lean() : [];
  const blockPreferences = rows.length ? await BlockSchoolCenterPreference.find({ $or: [
    { preference1: { $in: rows.map((r) => r._id) } },
    { preference2: { $in: rows.map((r) => r._id) } },
    { otherBlockPreference: { $in: rows.map((r) => r._id) } },
  ] }).select("schoolId preference1 preference2 otherBlockPreference").lean() : [];
  const centerSchoolIds = new Map(rows.map((r) => [String(r._id), new Set()]));
  for (const pref of directPreferences) {
    if (pref.schoolId) centerSchoolIds.get(String(pref.examinationCenter))?.add(String(pref.schoolId));
  }
  for (const pref of blockPreferences) {
    if (!pref.schoolId) continue;
    for (const centerId of [pref.preference1, pref.preference2, pref.otherBlockPreference].filter(Boolean).map(String)) {
      centerSchoolIds.get(centerId)?.add(String(pref.schoolId));
    }
  }
  const allPreferredSchoolIds = [...new Set([...centerSchoolIds.values()].flatMap((set) => [...set]))].filter((id) => /^[a-f\d]{24}$/i.test(id));
  const studentCounts = allPreferredSchoolIds.length ? await Student.aggregate([
    { $match: { schoolDistrictId: { $in: allPreferredSchoolIds.map((id) => new mongoose.Types.ObjectId(id)) }, isActive: true, examType: { $in: ["MB", "HS100"] } } },
    { $group: { _id: { schoolId: "$schoolDistrictId", examType: "$examType" }, count: { $sum: 1 } } },
  ]) : [];
  const schoolRegistrationMap = new Map(studentCounts.map((row) => [`${row._id.schoolId}|${row._id.examType}`, row.count]));
  res.json(new ApiResponse(200, rows.map((r) => {
    const preferredSchoolIds = centerSchoolIds.get(String(r._id)) || new Set();
    const preferredStudentCount = [...preferredSchoolIds].reduce((sum, schoolId) => sum + (schoolRegistrationMap.get(`${schoolId}|${String(r.examType || "").toUpperCase()}`) || 0), 0);
    const capacityWithClearance = Number(r.examinationCenterCapacity || 0) + 50;
    return { ...r,
      totalPreferredSchools: Math.max(countMap.get(String(r._id)) || 0, preferenceCountMap.get(String(r._id)) || 0),
      preferredStudentCount, capacityWithClearance,
      isOvershooting: preferredStudentCount > capacityWithClearance,
    };
  }), "Block examination centers fetched"));
});

const normalizeCenterSchools = async (blockId, schools = []) => {
  if (!Array.isArray(schools)) throw new ApiError(400, "schools must be an array");
  const result = [];
  const ids = schools.filter((x) => !x.isManual && x.schoolId).map((x) => x.schoolId);
  const found = ids.length ? await School.find({ _id: { $in: ids }, blockId, isActive: true }).lean() : [];
  const schoolMap = new Map(found.map((x) => [String(x._id), x]));
  for (let i = 0; i < schools.length; i++) {
    const item = schools[i];
    const count8 = Number(item.expectedRegistrationCount8 || 0);
    const count10 = Number(item.expectedRegistrationCount10 || 0);
    if (!Number.isInteger(count8) || count8 < 0 || !Number.isInteger(count10) || count10 < 0) throw new ApiError(400, `School row ${i + 1}: expected counts must be non-negative whole numbers`);
    if (item.isManual) {
      const schoolName = String(item.schoolName || "").trim();
      const schoolCode = String(item.schoolCode || "").trim();
      if (!schoolName || !schoolCode) throw new ApiError(400, `School row ${i + 1}: manual school name and code are required`);
      result.push({ blockId, schoolName, schoolCode, isManualSchool: true, expectedRegistrationCount8: count8, expectedRegistrationCount10: count10 });
    } else {
      const school = schoolMap.get(String(item.schoolId));
      if (!school) throw new ApiError(400, `School row ${i + 1}: select a valid school from this block`);
      result.push({ blockId, schoolId: school._id, schoolName: school.schoolName, schoolCode: school.schoolCode || "", isManualSchool: false, expectedRegistrationCount8: count8, expectedRegistrationCount10: count10 });
    }
  }
  return result;
};

export const createBlockExaminationCenter = asyncHandler(async (req, res) => {
  const block = await Block.findOne({ _id: req.params.blockId, isActive: true }).populate("districtId", "districtName").lean();
  if (!block) throw new ApiError(404, "Block not found");
  await assertDistrictRegionAccess(req, block.districtId._id);
  const requirement = await BlockCenterRequirement.findOne({ blockId: block._id }).lean();
  if (!requirement) throw new ApiError(400, "Submit block details before creating center preferences");
  const program = ["MB", "HS100"].includes(String(req.body.examType || "").toUpperCase()) ? String(req.body.examType).toUpperCase() : "MB";
  await assertPreferenceProgramOpen(req, program);
  const requiredCenters = program === "HS100" ? Number(requirement.centersRequiredHS100 ?? requirement.totalCentersRequired ?? 0) : Number(requirement.centersRequiredMB ?? requirement.totalCentersRequired ?? 0);
  const payload = await centerPayload({ ...req.body, examType: program, districtId: block.districtId._id, blockId: block._id });
  const currentCenters = await ExaminationCenter.countDocuments({ blockId: block._id, isActive: true, examType: program });
  if (currentCenters >= requiredCenters) throw new ApiError(400, `Required ${program} center limit reached (${requiredCenters}) for this block`);
  const schoolRows = await normalizeCenterSchools(block._id, req.body.schools || []);
  const center = await createOrReactivateExaminationCenter(payload, req.user?._id);
  if (schoolRows.length) await SchoolPreference.insertMany(schoolRows.map((row) => ({ ...row, examinationCenter: center._id, examinationCenterCode: center.examinationCenterCode, examinationCenterName: center.examinationCenter })));
  res.status(201).json(new ApiResponse(201, { ...center.toObject(), totalPreferredSchools: schoolRows.length }, "Center and school preferences created"));
});

export const getCenterSchoolPreferences = asyncHandler(async (req, res) => {
  const center = await ExaminationCenter.findById(req.params.centerId).lean();
  if (!center) throw new ApiError(404, "Examination center not found");
  await assertDistrictRegionAccess(req, center.districtId);
  const schools = await SchoolPreference.find({ examinationCenter: center._id }).populate("schoolId", "schoolName schoolCode").lean();
  res.json(new ApiResponse(200, { center, schools }, "Center school preferences fetched"));
});

export const updateBlockExaminationCenter = asyncHandler(async (req, res) => {
  const center = await ExaminationCenter.findOne({ _id: req.params.centerId, isActive: true }).lean();
  if (!center) throw new ApiError(404, "Examination center not found");
  const block = await Block.findById(center.blockId).populate("districtId", "districtName").lean();
  await assertDistrictRegionAccess(req, block.districtId?._id || block.districtId);
  await assertPreferenceProgramOpen(req, center.examType);
  const payload = await centerPayload({ ...req.body, examType: center.examType, districtId: block.districtId._id, blockId: block._id });
  const schoolRows = await normalizeCenterSchools(block._id, req.body.schools || []);
  const updated = await ExaminationCenter.findByIdAndUpdate(center._id, { $set: payload }, { new: true, runValidators: true });
  await SchoolPreference.deleteMany({ examinationCenter: center._id });
  if (schoolRows.length) await SchoolPreference.insertMany(schoolRows.map((row) => ({ ...row, examinationCenter: center._id, examinationCenterCode: updated.examinationCenterCode, examinationCenterName: updated.examinationCenter })));
  res.json(new ApiResponse(200, { ...updated.toObject(), totalPreferredSchools: schoolRows.length }, "Center and school preferences updated"));
});


export const removeBlockExaminationCenter = asyncHandler(async (req, res) => {
  const { blockId, centerId } = req.params;
  const center = await ExaminationCenter.findOne({ _id: centerId, blockId, isActive: true });
  if (!center) throw new ApiError(404, "Examination center not found in this block");
  // Clear both preference slots everywhere before deactivating the center.
  // Clear each preference slot independently.
  await BlockSchoolCenterPreference.updateMany({ blockId, preference1: center._id }, { $set: { preference1: null } });
  await BlockSchoolCenterPreference.updateMany({ blockId, preference2: center._id }, { $set: { preference2: null } });
  await SchoolPreference.deleteMany({ examinationCenter: center._id });
  center.isActive = false;
  await center.save();
  res.json(new ApiResponse(200, { centerId: center._id }, "Examination center removed and school preferences cleared"));
});

export const listBlockSchoolCenterPreferences = asyncHandler(async (req, res) => {
  const block = await Block.findOne({ _id: req.params.blockId, isActive: true }).lean();
  if (!block) throw new ApiError(404, "Block not found");
  await assertDistrictRegionAccess(req, block.districtId);
  const program = ["MB", "HS100"].includes(String(req.query.program || "").toUpperCase())
    ? String(req.query.program).toUpperCase()
    : "MB";
  await assertPreferenceProgramOpen(req, program);
  const [schools, centers, saved, registrationCounts] = await Promise.all([
    School.find({ blockId: block._id, isActive: true }).sort({ schoolName: 1 }).lean(),
    ExaminationCenter.find({ blockId: block._id, districtId: block.districtId, isActive: true, examType: program }).sort({ createdAt: 1 }).lean(),
    BlockSchoolCenterPreference.find({ blockId: block._id, program }).lean(),
    Student.aggregate([
      {
        $match: {
          isActive: true,
          examinationLevel: 1,
          examType: program,
          districtId: block.districtId,
          blockDistrictId: block._id,
          schoolDistrictId: { $ne: null },
        },
      },
      { $group: { _id: "$schoolDistrictId", count: { $sum: 1 } } },
    ]),
  ]);
  const savedMap = new Map(saved.map(row => [String(row.schoolId), row]));
  const registrationCountMap = new Map(registrationCounts.map(row => [String(row._id), row.count]));
  const rows = schools.map(school => {
    const pref = savedMap.get(String(school._id));
    return {
      ...school,
      registrationCount: registrationCountMap.get(String(school._id)) || 0,
      preference1: pref?.preference1 || "",
      preference2: pref?.preference2 || "",
    };
  });
  res.json(new ApiResponse(200, { block, schools: rows, centers }, "Block school preferences fetched"));
});

export const saveBlockSchoolCenterPreference = asyncHandler(async (req, res) => {
  let { preference1 = null } = req.body || {};
  // School preference is limited to one center in its own block. Clearing the dropdown clears the saved preference.
  const program = ["MB", "HS100"].includes(String(req.body.program || "").toUpperCase())
    ? String(req.body.program).toUpperCase()
    : "MB";
  await assertPreferenceProgramOpen(req, program);
  const block = await Block.findOne({ _id: req.params.blockId, isActive: true }).lean();
  if (!block) throw new ApiError(404, "Block not found");
  await assertDistrictRegionAccess(req, block.districtId);
  const school = await School.findOne({ _id: req.params.schoolId, blockId: block._id, isActive: true }).lean();
  if (!school) throw new ApiError(404, "School not found in this block");

  // The primary preference remains restricted to centers in the school's own block.
  if (preference1) {
    const ownCenter = await ExaminationCenter.findOne({
      _id: preference1, blockId: block._id, districtId: block.districtId, isActive: true, examType: program,
    }).lean();
    if (!ownCenter) throw new ApiError(400, "Select a valid examination center from this block");
  }


  const row = await BlockSchoolCenterPreference.findOneAndUpdate(
    { blockId: block._id, schoolId: school._id, program },
    { $set: {
      blockId: block._id,
      schoolId: school._id,
      program,
      preference1,
      preference2: null,
      otherBlockPreference: null,
    } },
    { upsert: true, new: true, runValidators: true }
  );
  res.json(new ApiResponse(200, row, "School preferences saved"));
});


// Reporting dashboard for school-to-center preferences.
export const getSchoolPreferenceDashboardReport = asyncHandler(async (req, res) => {
  const allDistricts = await District.find({ isActive: true }).sort({ districtName: 1 }).lean();
  const allowedDistricts = [];
  for (const district of allDistricts) {
    try { await assertDistrictRegionAccess(req, district._id); allowedDistricts.push(district); }
    catch (error) { if (error.statusCode !== 403) throw error; }
  }
  const districtIds = allowedDistricts.map(d => d._id);
  const selectedDistrictId = req.query.districtId && districtIds.some(id => String(id) === String(req.query.districtId))
    ? req.query.districtId : null;
  const blockFilter = { isActive: true, districtId: selectedDistrictId || { $in: districtIds } };
  if (req.query.blockId) blockFilter._id = req.query.blockId;
  const [blocks, filterBlocks] = await Promise.all([
    Block.find(blockFilter).populate("districtId", "districtName").sort({ blockName: 1 }).lean(),
    Block.find({ isActive: true, districtId: { $in: districtIds } }).select("districtId blockName").sort({ blockName: 1 }).lean(),
  ]);
  const blockIds = blocks.map(b => b._id);
  const [centers, prefs, schools, requirements, dssRole, dssUsers] = await Promise.all([
    ExaminationCenter.find({ blockId: { $in: blockIds }, isActive: true, examType: { $in: ["MB", "HS100"] } }).lean(),
    BlockSchoolCenterPreference.find({ blockId: { $in: blockIds }, program: { $in: ["MB", "HS100"] } }).lean(),
    School.find({ blockId: { $in: blockIds }, isActive: true }).select("schoolName schoolCode districtId blockId").lean(),
    BlockCenterRequirement.find({ blockId: { $in: blockIds } }).select("blockId centersRequiredMB centersRequiredHS100 expectedRegistrationsMB expectedRegistrationsHS100").lean(),
    Role.findOne({ code: "DSS", isActive: true }).lean(),
    User.find({ isActive: true }).select("name contact roleId").lean(),
  ]);
  const schoolMap = new Map(schools.map(s => [String(s._id), s]));
  const centerMap = new Map(centers.map(c => [String(c._id), c]));
  const blockMap = new Map(blocks.map(b => [String(b._id), b]));
  const requirementMap = new Map(requirements.map(r => [String(r.blockId), r]));
  const countByCenter = new Map();
  const schoolRowsByProgram = { MB: [], HS100: [] };

  // Count each school once against each center it selected (first or second preference).
  for (const pref of prefs) {
    for (const centerId of [pref.preference1, pref.preference2]) {
      if (!centerId) continue;
      const center = centerMap.get(String(centerId));
      if (!center || center.examType !== pref.program) continue;
      if (!countByCenter.has(String(center._id))) countByCenter.set(String(center._id), new Set());
      countByCenter.get(String(center._id)).add(String(pref.schoolId));
    }
    // Preserve the existing MB/HS100 detailed school report logic and source.
    if (!pref.preference1) continue;
    const center = centerMap.get(String(pref.preference1));
    const school = schoolMap.get(String(pref.schoolId));
    if (!center || !school) continue;
    schoolRowsByProgram[pref.program].push({
      district: blockMap.get(String(pref.blockId))?.districtId?.districtName || center.districtName || "",
      block: blockMap.get(String(pref.blockId))?.blockName || center.blockName || "",
      schoolName: school.schoolName || "",
      centerName: center.examinationCenter || "",
    });
  }

  const summary = blocks.map((block, index) => {
    const requirement = requirementMap.get(String(block._id));
    return {
      sno: index + 1,
      district: block.districtId?.districtName || "",
      districtId: String(block.districtId?._id || block.districtId),
      block: block.blockName,
      blockId: String(block._id),
      // These columns intentionally represent required center counts, not school preference totals.
      mbCount: Number(requirement?.centersRequiredMB || 0),
      hs100Count: Number(requirement?.centersRequiredHS100 || 0),
      expectedRegistrationsMB: Number(requirement?.expectedRegistrationsMB || 0),
      expectedRegistrationsHS100: Number(requirement?.expectedRegistrationsHS100 || 0),
    };
  });
  const centerRows = centers.map((center, index) => ({
    sno: index + 1, district: center.districtName || "",
    block: center.blockName || "", centerName: center.examinationCenter,
    examType: center.examType, preferredSchools: countByCenter.get(String(center._id))?.size || 0,
    blockId: String(center.blockId),
  }));
  const dssUsersOnly = dssRole ? dssUsers.filter(u => String(u.roleId) === String(dssRole._id)) : [];
  const dssIds = dssUsersOnly.map(u => u._id);
  const assignments = dssIds.length ? await UserRegionAccess.find({ userId: { $in: dssIds }, scope: { $in: ["district", "block", "school", "global"] } }).lean() : [];
  const assignedDistrictsByUser = new Map();
  for (const user of dssUsersOnly) assignedDistrictsByUser.set(String(user._id), new Set());
  for (const a of assignments) {
    const userDistricts = assignedDistrictsByUser.get(String(a.userId));
    if (!userDistricts) continue;
    if (a.scope === "global") allowedDistricts.forEach(d => userDistricts.add(String(d._id)));
    if (a.districtId) userDistricts.add(String(a.districtId));
    if (a.blockId) {
      const assignedBlock = await Block.findById(a.blockId).select("districtId").lean();
      if (assignedBlock) userDistricts.add(String(assignedBlock.districtId));
    }
    if (a.schoolId) {
      const assignedSchool = await School.findById(a.schoolId).select("districtId").lean();
      if (assignedSchool) userDistricts.add(String(assignedSchool.districtId));
    }
  }
  const dssRows = [];
  for (const user of dssUsersOnly) {
    const userDistricts = assignedDistrictsByUser.get(String(user._id)) || new Set();
    for (const district of allowedDistricts.filter(d => userDistricts.has(String(d._id)) && (!selectedDistrictId || String(d._id) === String(selectedDistrictId)))) {
      const districtBlockIds = blocks.filter(b => String(b.districtId?._id || b.districtId) === String(district._id)).map(b => String(b._id));
      const districtRequirements = requirements.filter(r => districtBlockIds.includes(String(r.blockId)));
      dssRows.push({
        sno: dssRows.length + 1,
        roleName: dssRole?.name || "DSS",
        assignedDistrict: district.districtName,
        contact: user.contact || "",
        mbCount: districtRequirements.reduce((sum, r) => sum + Number(r.centersRequiredMB || 0), 0),
        hs100Count: districtRequirements.reduce((sum, r) => sum + Number(r.centersRequiredHS100 || 0), 0),
      });
    }
  }
  res.json(new ApiResponse(200, {
    districts: allowedDistricts.map(d => ({ _id: String(d._id), districtName: d.districtName })),
    blocks: filterBlocks.map(b => ({ _id: String(b._id), districtId: String(b.districtId), blockName: b.blockName })),
    summary, centers: centerRows,
    mbSchools: schoolRowsByProgram.MB.map((r, i) => ({ sno: i + 1, ...r })),
    hs100Schools: schoolRowsByProgram.HS100.map((r, i) => ({ sno: i + 1, ...r })),
    dss: dssRows,
  }, "School preference dashboard report fetched"));
});
