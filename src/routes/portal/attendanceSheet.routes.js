import { Router } from "express";
import { verifyJWT } from "../../middlewares/auth/auth.middlewares.js";
import { requireAdmin } from "../../middlewares/auth/admin.middlewares.js";
import {
  listAttendanceSheetDistricts,
  downloadAttendanceSheetDlc,
} from "../../controllers/portal/attendanceSheet.controllers.js";
import {
  getRoomAllocationOptions,
  initiateRoomNumberAllocation,
  listHs100AttendanceDistricts,
  listHs100AttendanceCenters,
  listHs100AttendanceRooms,
  downloadHs100AttendanceSheets,
  downloadHs100AttendanceRoom,
  downloadHs100AttendanceTemplate,
  listMbAttendanceDistricts,
  listMbAttendanceCenters,
  listMbAttendanceRooms,
  downloadMbAttendanceSheets,
  downloadMbAttendanceRoom,
  downloadMbAttendanceTemplate,
} from "../../controllers/portal/roomAllocation.controllers.js";

const router = Router();
// Existing DLC attendance-sheet endpoints remain public and unchanged.
router.get("/districts", listAttendanceSheetDistricts);
router.get("/download", downloadAttendanceSheetDlc);

// HS100 attendance sheets are available to authenticated school staff.
router.get("/hs100/districts", listHs100AttendanceDistricts);
router.get("/hs100/centers", listHs100AttendanceCenters);
router.get("/hs100/rooms", listHs100AttendanceRooms);
router.get("/hs100/download", downloadHs100AttendanceSheets);
router.get("/hs100/room-download", downloadHs100AttendanceRoom);
router.get("/hs100/template", downloadHs100AttendanceTemplate);

// Mission Buniyaad Level 1 attendance sheets mirror the HS100 workflow.
router.get("/mb/districts", listMbAttendanceDistricts);
router.get("/mb/centers", listMbAttendanceCenters);
router.get("/mb/rooms", listMbAttendanceRooms);
router.get("/mb/download", downloadMbAttendanceSheets);
router.get("/mb/room-download", downloadMbAttendanceRoom);
router.get("/mb/template", downloadMbAttendanceTemplate);

// Room allocation is an administrator-only operation.
router.get("/room-allocation/options", verifyJWT, requireAdmin, getRoomAllocationOptions);
router.post("/room-allocation/initiate", verifyJWT, requireAdmin, initiateRoomNumberAllocation);

export default router;
