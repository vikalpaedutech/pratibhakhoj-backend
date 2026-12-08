import { ApiError } from "../../utils/api-error.js";
import { hasEffectiveDashboardAccess } from "../../services/portal/dashboardAccess.services.js";
import { getEffectivePermissionCodes } from "../../services/portal/permission.service.js";
import { Role } from "../../models/portal/role.models.js";

export const requireReportDashboard = (code) => async (req, _res, next) => {
  try {
    const role = await Role.findById(req.user.roleId).select("code").lean();
    const hasDashboardAccess = await hasEffectiveDashboardAccess(req.user, code);
    const permissions = role?.code === "ADMIN" ? [] : await getEffectivePermissionCodes(req.user._id, req.user.roleId);
    if (!hasDashboardAccess && !permissions.includes(code)) throw new ApiError(403, "You do not have access to this dashboard");
    next();
  } catch (error) { next(error); }
};
