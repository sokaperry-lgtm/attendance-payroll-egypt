import { commitPayrollApproval } from "./payroll-approval";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, getStaffAccountById } from "./db";
import * as dbQueries from "./db";
import { redactAuditMetadata, redactStoredAuditMetadata } from "../lib/audit-utils";
import { calculateEgyptPayroll } from "./egypt-payroll";
import { PAYROLL_RULES, calculateAttendanceAccrual, calculateAttendancePenalties, approvedLeaveDates, employeePayrollCutoff, includeEmployeeInPayroll, isEmploymentDate, todayKey } from "../lib/payroll";
import {
  companies, branches, companyMembers, leaveBalances,
  payrollRecords, notifications, subscriptions, auditLogs, staffAccounts,
  attendanceRecords, staffRequests, weeklySchedules, shiftTemplates, salaryAdjustments, salaryAdvances, employeeDocuments
} from "../drizzle/schema";

export type CompanyRole = "owner" | "hr" | "manager" | "supervisor" | "accountant" | "employee";
export const PERMISSION_KEYS = ["dashboard.view","employees.view","employees.manage","attendance.view","attendance.manage","requests.view","requests.review","payroll.view","payroll.manage","payroll.approve","reports.view","reports.export","branches.manage","company.manage","roles.manage","audit.view","documents.view","documents.manage","advances.manage","notifications.manage"] as const;
export type PermissionKey = typeof PERMISSION_KEYS[number];
export type PermissionMap = Record<PermissionKey, boolean>;
const ROLE_DEFAULTS: Record<CompanyRole, PermissionMap> = {
  owner: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true])) as PermissionMap,
  manager: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, !["company.manage"].includes(k)])) as PermissionMap,
  hr: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, ["dashboard.view","employees.view","employees.manage","attendance.view","attendance.manage","requests.view","requests.review","reports.view","reports.export","documents.view","documents.manage","notifications.manage"].includes(k)])) as PermissionMap,
  accountant: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, ["dashboard.view","payroll.view","payroll.manage","payroll.approve","reports.view","reports.export"].includes(k)])) as PermissionMap,
  supervisor: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, ["dashboard.view","attendance.view","attendance.manage","requests.view","requests.review","reports.view","reports.export"].includes(k)])) as PermissionMap,
  employee: Object.fromEntries(PERMISSION_KEYS.map((k) => [k, ["dashboard.view","attendance.view","requests.view","reports.view","notifications.manage"].includes(k)])) as PermissionMap,
};
let salaryAdjustmentDaysSchemaReady: Promise<void> | undefined;
async function ensureSalaryAdjustmentDaysColumn() {
  if (!salaryAdjustmentDaysSchemaReady) {
    salaryAdjustmentDaysSchemaReady = (async () => {
      const database = await getDb();
      if (!database) throw new Error("Database not available");
      // Unit-test database doubles may implement only select/insert/update; the real Drizzle connection exposes execute.
      if (typeof (database as any).execute !== "function") return;
      const result = await database.execute(sql`SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'salary_adjustments' AND COLUMN_NAME = 'deductionDays'`);
      const count = Number((result as any)[0]?.[0]?.count ?? 0);
      if (count === 0) {
        await database.execute(sql.raw("ALTER TABLE salary_adjustments ADD COLUMN deductionDays DECIMAL(5,2) NULL AFTER amount"));
      }
    })();
  }
  try {
    await salaryAdjustmentDaysSchemaReady;
  } catch (error) {
    salaryAdjustmentDaysSchemaReady = undefined;
    throw error;
  }
}

async function ensurePermissionStore() {
  const db = await getDb(); if (!db) return;
  await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS member_permissions (id INT AUTO_INCREMENT PRIMARY KEY, companyId INT NOT NULL, staffAccountId INT NOT NULL UNIQUE, permissions TEXT NOT NULL, updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)"));
}
export async function getEffectivePermissions(staffAccountId: number): Promise<PermissionMap> {
  const membership = await getMembership(staffAccountId); const role = (membership?.role ?? "employee") as CompanyRole; const defaults = { ...ROLE_DEFAULTS[role] };
  if (role === "owner") return defaults; await ensurePermissionStore(); const db = await getDb(); if (!db || !membership) return defaults;
  const rows = await db.execute(sql`SELECT permissions FROM member_permissions WHERE companyId = ${membership.companyId} AND staffAccountId = ${staffAccountId} LIMIT 1`);
  const raw = (rows as any)[0]?.[0]?.permissions; if (!raw) return defaults;
  try { return { ...defaults, ...(JSON.parse(raw) as Partial<PermissionMap>) }; } catch { return defaults; }
}
export async function assertPermission(staffAccountId: number, permission: PermissionKey) { const permissions = await getEffectivePermissions(staffAccountId); if (!permissions[permission]) throw new Error("غير مصرح لهذا الإجراء."); return permissions; }
export async function listPermissionMembers(actorId: number) { const actor = await getCompanyForStaff(actorId); if (!actor || actor.role !== "owner") throw new Error("إدارة الصلاحيات متاحة لمالك الشركة فقط."); const members = await listCompanyMembers(actorId); return Promise.all(members.map(async (member:any) => ({ ...member, permissions: await getEffectivePermissions(Number(member.id)) }))); }
export async function updateMemberPermissions(actorId: number, staffAccountId: number, permissions: Partial<PermissionMap>) {
  const actor = await getCompanyForStaff(actorId); if (!actor || actor.role !== "owner") throw new Error("إدارة الصلاحيات متاحة لمالك الشركة فقط."); const access = await assertStaffInCompany(actorId, staffAccountId);
  if (access.target.role === "owner") throw new Error("لا يمكن تعديل صلاحيات المالك."); await ensurePermissionStore(); const db = await getDb(); if (!db) throw new Error("Database not available");
  const current = await getEffectivePermissions(staffAccountId);
  const next = { ...current } as PermissionMap;
  for (const key of PERMISSION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(permissions, key)) next[key] = Boolean(permissions[key]);
  }
  await db.execute(sql`INSERT INTO member_permissions (companyId, staffAccountId, permissions) VALUES (${actor.companyId}, ${staffAccountId}, ${JSON.stringify(next)}) ON DUPLICATE KEY UPDATE permissions = VALUES(permissions)`);
  await writeAudit(actorId, actor.companyId, "permissions.updated", "staff", String(staffAccountId), next); return next;
}


export async function getMembership(staffAccountId: number) {
  const db = await getDb(); if (!db) return undefined;
  const rows = await db.select().from(companyMembers).where(eq(companyMembers.staffAccountId, staffAccountId)).limit(1);
  const membership = rows[0];
  if (!membership) return undefined;

  // Membership is the source of truth for company permissions.
  // The legacy staff role is kept only for backwards compatibility and must
  // never promote every manager into an owner.
  return membership;
}

export async function ensureCompanyForStaff(staffAccountId: number, companyName = "الشركة الرئيسية") {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const existing = await getMembership(staffAccountId);
  if (existing) return existing;
  // Never attach an unassigned staff account to an arbitrary existing company.
  // A missing membership means this account needs its own initial tenant.
  let company: typeof companies.$inferSelect | undefined = (await db.select().from(companies).limit(1))[0];
  if (company) {
    const hasMembers = (await db.select({ id: companyMembers.id }).from(companyMembers).where(eq(companyMembers.companyId, company.id)).limit(1)).length > 0;
    if (hasMembers) company = undefined;
  }
  if (!company) {
    const result = await db.insert(companies).values({ name: companyName, currency: "EGP", timezone: "Africa/Cairo" });
    company = (await db.select().from(companies).where(eq(companies.id, Number(result[0].insertId))).limit(1))[0];
  }
  if (!company) throw new Error("Company could not be created");
  let branch = (await db.select().from(branches).where(eq(branches.companyId, company.id)).limit(1))[0];
  if (!branch) {
    const result = await db.insert(branches).values({ companyId: company.id, name: "الفرع الرئيسي", address: "القاهرة", latitude: "", longitude: "", radiusMeters: 200 });
    branch = (await db.select().from(branches).where(eq(branches.id, Number(result[0].insertId))).limit(1))[0];
  }
  const staff = (await db.select().from(staffAccounts).where(eq(staffAccounts.id, staffAccountId)).limit(1))[0];
  const role: CompanyRole = staff?.role === "manager" ? "owner" : staff?.role === "supervisor" ? "supervisor" : "employee";
  const result = await db.insert(companyMembers).values({ companyId: company.id, branchId: branch?.id ?? null, staffAccountId, role });
  return (await db.select().from(companyMembers).where(eq(companyMembers.id, Number(result[0].insertId))).limit(1))[0];
}

export async function assertStaffInCompany(actorStaffAccountId: number, targetStaffAccountId: number, allowArchived = false) {
  const actor = await getCompanyForStaff(actorStaffAccountId);
  if (!actor) throw new Error("Company not found");
  const target = await getMembership(targetStaffAccountId);
  if (!target || target.companyId !== actor.companyId || (!allowArchived && !target.active)) throw new Error("الموظف غير موجود في الشركة");
  return { actor, target };
}

export async function assertOperationalTarget(actorStaffAccountId: number, targetStaffAccountId: number, allowArchived = false) {
  const access = await assertStaffInCompany(actorStaffAccountId, targetStaffAccountId, allowArchived);
  if (access.target.role === "owner") {
    if (access.actor.role !== "owner") throw new Error("لا يمكن تعديل بيانات المالك من هذا الحساب.");
    return access;
  }
  // Supervisors are limited to the operational team. HR and management
  // retain broader operational access, while owner remains fully protected.
  if (access.actor.role === "supervisor" && !["employee", "supervisor"].includes(access.target.role)) {
    throw new Error("لا تملك صلاحية إدارة هذا الحساب.");
  }
  return access;
}

export async function getDailyAttendanceOverview(staffAccountId: number, date: string) {
  const db = await getDb(); if (!db) return { date, employees: [] };
  const m = await getCompanyForStaff(staffAccountId);
  if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");

  const members = await db.select().from(companyMembers).where(
    and(eq(companyMembers.companyId, m.companyId), eq(companyMembers.active, true))
  );
  const ids = members.map(x => x.staffAccountId);
  if (!ids.length) return { date, employees: [] };

  const staff = await db.select({
    id: staffAccounts.id,
    name: staffAccounts.name,
    title: staffAccounts.title,
    role: staffAccounts.role,
    active: staffAccounts.active,
    employmentStartedOn: staffAccounts.employmentStartedOn,
    employmentEndedOn: staffAccounts.employmentEndedOn,
  }).from(staffAccounts).where(inArray(staffAccounts.id, ids));

  const rows = await db.select().from(attendanceRecords).where(
    and(eq(attendanceRecords.date, date), inArray(attendanceRecords.staffAccountId, ids))
  );

  const byStaff = new Map(rows.map(row => [row.staffAccountId, row]));
  const employees = staff
    .filter(s => s.active && isEmploymentDate(s,date))
    .map(s => {
      const row = byStaff.get(s.id);
      return {
        staffAccountId: s.id,
        name: s.name,
        title: s.title,
        status: row?.status ?? "غياب",
        checkIn: row?.checkIn ?? null,
        checkOut: row?.checkOut ?? null,
        lateMinutes: Number(row?.lateMinutes ?? 0),
        note: row?.note ?? null,
      };
    })
    .sort((a,b) => {
      const order: Record<string, number> = { "متأخر": 0, "حاضر": 1, "غياب": 2, "إجازة": 3, "مأمورية": 4 };
      return (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.name.localeCompare(b.name, "ar");
    });

  return { date, employees };
}

export async function listCompanyAttendance(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  const m = await getCompanyForStaff(staffAccountId); if (!m) return [];
  if (!["owner","manager","hr","supervisor"].includes(m.role)) throw new Error("غير مصرح");
  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId, m.companyId));
  const visibleMembers = m.role === "supervisor" ? members.filter(x => ["employee","supervisor"].includes(x.role)) : members;
  const ids = visibleMembers.map(x => x.staffAccountId);
  if (!ids.length) return [];
  const staff = await db.select().from(staffAccounts).where(inArray(staffAccounts.id,ids));
  const rows = await db.select().from(attendanceRecords).where(inArray(attendanceRecords.staffAccountId, ids)).orderBy(desc(attendanceRecords.date));
  return rows.filter(row => {const employee=staff.find(s=>s.id===row.staffAccountId);return employee && isEmploymentDate(employee,row.date);});
}

export async function listCompanyStaff(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  const m = await getCompanyForStaff(staffAccountId); if (!m) return [];
  if (!["owner","manager","hr"].includes(m.role)) throw new Error("غير مصرح");
  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId, m.companyId));
  const ids = new Set(members.map(x => x.staffAccountId));
  const rows = ids.size
    ? await db.select({
        id: staffAccounts.id,
        phone: staffAccounts.phone,
        name: staffAccounts.name,
        title: staffAccounts.title,
        department: staffAccounts.department,
        role: staffAccounts.role,
        baseSalary: staffAccounts.baseSalary,
        shiftStart: staffAccounts.shiftStart,
        shiftEnd: staffAccounts.shiftEnd,
        employmentStartedOn: staffAccounts.employmentStartedOn,
        employmentEndedOn: staffAccounts.employmentEndedOn,
        active: staffAccounts.active,
        createdAt: staffAccounts.createdAt,
      }).from(staffAccounts).where(inArray(staffAccounts.id, Array.from(ids))).orderBy(desc(staffAccounts.createdAt))
    : [];
  return rows;
}

export async function getCompanyForStaff(staffAccountId: number) {
  const db = await getDb(); if (!db) return undefined;
  const membership = await getMembership(staffAccountId);
  if (!membership) return ensureCompanyForStaff(staffAccountId);
  return membership;
}

export async function getBranchForStaff(staffAccountId: number) {
  const db = await getDb(); if (!db) return undefined;
  const m = await getCompanyForStaff(staffAccountId);
  if (!m?.branchId) return undefined;
  return (await db.select().from(branches).where(eq(branches.id, m.branchId)).limit(1))[0];
}

export async function getManagementDashboard(staffAccountId: number, month: string) {
  const db = await getDb();
  if (!db) return null;
  const m = await getCompanyForStaff(staffAccountId);
  if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");

  const members = await db.select().from(companyMembers)
    .where(and(eq(companyMembers.companyId, m.companyId), eq(companyMembers.active, true)));
  const staffIds = members.map(member => member.staffAccountId);
  const staff = staffIds.length
    ? await db.select({
        id: staffAccounts.id,
        name: staffAccounts.name,
        title: staffAccounts.title,
        department: staffAccounts.department,
        role: staffAccounts.role,
        employmentStartedOn: staffAccounts.employmentStartedOn,
        employmentEndedOn: staffAccounts.employmentEndedOn,
        active: staffAccounts.active,
      }).from(staffAccounts).where(inArray(staffAccounts.id, staffIds))
    : [];

  const attendance = staffIds.length
    ? await db.select().from(attendanceRecords).where(inArray(attendanceRecords.staffAccountId, staffIds))
    : [];
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());

  const activeStaffIds = new Set(staff.filter(s=>s.active).map(s=>s.id));
  const todayRows = attendance.filter(row => row.date === today && activeStaffIds.has(row.staffAccountId));
  const present = todayRows.filter(row => ["حاضر","متأخر"].includes(row.status)).length;
  const absent = todayRows.filter(row => row.status === "غياب").length;
  const lateMinutes = todayRows.reduce((sum, row) => sum + Number(row.lateMinutes || 0), 0);
  const openShifts = todayRows.filter(row => row.checkIn && !row.checkOut).length;
  const expected = staff.filter(s => s.active).length;
  const attendanceRate = expected ? Math.round((present / expected) * 100) : 0;

  const requests = staffIds.length
    ? await db.select().from(staffRequests).where(inArray(staffRequests.staffAccountId, staffIds))
    : [];
  const pendingRequests = requests.filter(row => row.status === "قيد المراجعة").length;

  const payroll = await db.select().from(payrollRecords).where(
    and(eq(payrollRecords.companyId, m.companyId), eq(payrollRecords.month, month))
  );
  const payrollTotal = payroll.reduce((sum, row) => sum + Number(row.netSalary || 0), 0);
  const payrollApproved = payroll.filter(row => row.status === "approved" || row.status === "مقبول" || row.status === "معتمد").length;

  const staffById = new Map(staff.map(s => [s.id, s]));
  const lateEmployees = todayRows
    .filter(row => Number(row.lateMinutes || 0) > 0)
    .sort((a, b) => Number(b.lateMinutes || 0) - Number(a.lateMinutes || 0))
    .slice(0, 5)
    .map(row => ({
      id: row.staffAccountId,
      name: staffById.get(row.staffAccountId)?.name ?? "موظف",
      minutes: Number(row.lateMinutes || 0),
      status: row.status,
    }));

  const departments = new Map<string, number>();
  staff.filter(s => s.active).forEach(s => {
    const key = s.department?.trim() || "غير محدد";
    departments.set(key, (departments.get(key) || 0) + 1);
  });

  return {
    date: today,
    month,
    team: { total: expected, present, absent, openShifts, lateMinutes, attendanceRate },
    requests: { pending: pendingRequests },
    payroll: { total: payrollTotal, rows: payroll.length, approved: payrollApproved },
    lateEmployees,
    departments: Array.from(departments.entries()).map(([name, count]) => ({ name, count })),
  };
}

export async function getCompanyAdminOverview(staffAccountId: number) {
  const db = await getDb(); if (!db) return null;
  const m = await getCompanyForStaff(staffAccountId); if (!m) return null;
  if (!["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const company = (await db.select().from(companies).where(eq(companies.id, m.companyId)).limit(1))[0];
  if (!company) return null;
  const branchRows = await db.select().from(branches).where(eq(branches.companyId, m.companyId)).orderBy(desc(branches.createdAt));
  const members = await db.select().from(companyMembers).where(and(eq(companyMembers.companyId, m.companyId), eq(companyMembers.active, true)));
  return {
    company,
    branchCount: branchRows.length,
    activeBranchCount: branchRows.filter(b => b.active).length,
    employeeCount: members.length,
  };
}

export async function listCompanyBranches(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  const m = await getCompanyForStaff(staffAccountId); if (!m) return [];
  if (!["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const rows = await db.select().from(branches).where(eq(branches.companyId, m.companyId)).orderBy(desc(branches.createdAt));
  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId, m.companyId));
  const staffIds = members.map(member => member.staffAccountId);
  const staff = staffIds.length
    ? await db.select({ id: staffAccounts.id, name: staffAccounts.name }).from(staffAccounts).where(inArray(staffAccounts.id, staffIds))
    : [];
  return rows.map(branch => {
    const branchMembers = members.filter(member => member.branchId === branch.id && member.active);
    const manager = branchMembers.find(member => member.role === "manager" || member.role === "owner");
    return {
      ...branch,
      employeeCount: branchMembers.length,
      managerName: manager ? (staff.find(s => s.id === manager.staffAccountId)?.name ?? null) : null,
    };
  });
}

export async function listCompanyMembers(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  const m = await getCompanyForStaff(staffAccountId); if (!m) return [];
  if (!["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const members = await db.select().from(companyMembers).where(and(eq(companyMembers.companyId, m.companyId), eq(companyMembers.active, true)));
  const staffIds = members.map(member => member.staffAccountId);
  const staff = staffIds.length
    ? await db.select({
        id: staffAccounts.id, name: staffAccounts.name, phone: staffAccounts.phone,
        title: staffAccounts.title, department: staffAccounts.department, role: staffAccounts.role, active: staffAccounts.active,
      }).from(staffAccounts).where(inArray(staffAccounts.id, staffIds))
    : [];
  const branchRows = await db.select({ id: branches.id, name: branches.name, active: branches.active })
    .from(branches).where(eq(branches.companyId, m.companyId));
  return members.map(member => {
    const person = staff.find(s => s.id === member.staffAccountId);
    const branch = branchRows.find(b => b.id === member.branchId);
    return person ? { ...person, membershipRole: member.role, branchId: member.branchId, branchName: branch?.name ?? null } : null;
  }).filter(Boolean);
}

export async function createBranch(staffAccountId: number, input: { name: string; address: string; latitude: string; longitude: string; radiusMeters: number }) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const name = input.name.trim();
  const address = input.address.trim();
  const latitude = Number(input.latitude);
  const longitude = Number(input.longitude);
  if (!name || !address) throw new Error("اسم الفرع والعنوان مطلوبان");
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("إحداثيات GPS غير صالحة.");
  }
  const result = await db.insert(branches).values({ ...input, name, address, companyId: m.companyId });
  const branch = (await db.select().from(branches).where(eq(branches.id, Number(result[0].insertId))).limit(1))[0];
  await writeAudit(staffAccountId, m.companyId, "branch.created", "branch", String(branch?.id ?? result[0].insertId), input);
  return branch;
}

export async function updateBranch(staffAccountId: number, branchId: number, input: { name: string; address: string; latitude: string; longitude: string; radiusMeters: number }) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const branch = (await db.select().from(branches).where(and(eq(branches.id, branchId), eq(branches.companyId, m.companyId))).limit(1))[0];
  if (!branch) throw new Error("الفرع غير موجود");
  const latitude = Number(input.latitude);
  const longitude = Number(input.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("إحداثيات GPS غير صالحة.");
  }
  await db.update(branches).set({ ...input, name: input.name.trim(), address: input.address.trim(), updatedAt: new Date() }).where(eq(branches.id, branchId));
  await writeAudit(staffAccountId, m.companyId, "branch.updated", "branch", String(branchId), input);
  return (await db.select().from(branches).where(eq(branches.id, branchId)).limit(1))[0];
}

export async function toggleBranch(staffAccountId: number, branchId: number, active: boolean) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const branch = (await db.select().from(branches).where(and(eq(branches.id, branchId), eq(branches.companyId, m.companyId))).limit(1))[0];
  if (!branch) throw new Error("الفرع غير موجود");
  if (!active) {
    const activeBranches = await db.select({ id: branches.id }).from(branches).where(and(eq(branches.companyId, m.companyId), eq(branches.active, true)));
    if (activeBranches.length <= 1) throw new Error("لا يمكن إيقاف الفرع الوحيد النشط.");
  }
  await db.update(branches).set({ active, updatedAt: new Date() }).where(eq(branches.id, branchId));
  await writeAudit(staffAccountId, m.companyId, active ? "branch.activated" : "branch.deactivated", "branch", String(branchId));
  return (await db.select().from(branches).where(eq(branches.id, branchId)).limit(1))[0];
}

export async function assignMemberToBranch(actorId: number, staffAccountId: number, branchId: number | null) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(actorId); if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const access = await assertOperationalTarget(actorId, staffAccountId);
  const target = access.target;
  if (target.companyId !== m.companyId || !target.active) throw new Error("الموظف غير موجود في الشركة");
  if (branchId !== null) {
    const branch = (await db.select().from(branches).where(and(eq(branches.id, branchId), eq(branches.companyId, m.companyId), eq(branches.active, true))).limit(1))[0];
    if (!branch) throw new Error("الفرع غير موجود أو موقوف");
  }
  await db.update(companyMembers).set({ branchId, updatedAt: new Date() })
    .where(and(eq(companyMembers.id, target.id), eq(companyMembers.companyId, m.companyId)));
  await writeAudit(actorId, m.companyId, "member.branch_updated", "staff", String(staffAccountId), { branchId });
  return getMembership(staffAccountId);
}

export async function updateCompanyProfile(staffAccountId: number, input: { name: string; legalName?: string; email?: string; phone?: string }) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const name = input.name.trim();
  if (!name) throw new Error("اسم الشركة مطلوب");
  await db.update(companies).set({
    name,
    legalName: input.legalName?.trim() || null,
    email: input.email?.trim() || null,
    phone: input.phone?.trim() || null,
    updatedAt: new Date(),
  }).where(eq(companies.id, m.companyId));
  await writeAudit(staffAccountId, m.companyId, "company.updated", "company", String(m.companyId), input);
  return (await db.select().from(companies).where(eq(companies.id, m.companyId)).limit(1))[0];
}

export async function listCompanySchedules(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  const m = await getCompanyForStaff(staffAccountId); if (!m) return [];
  if (!["owner","manager","hr","supervisor"].includes(m.role)) throw new Error("غير مصرح");
  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId, m.companyId));
  const visibleMembers = m.role === "supervisor" ? members.filter(x => ["employee","supervisor"].includes(x.role)) : members;
  const ids = new Set(visibleMembers.map(row => row.staffAccountId));
  const rows = await db.select().from(weeklySchedules).orderBy(desc(weeklySchedules.scheduleDate));
  const shifts = await db.select().from(shiftTemplates).where(eq(shiftTemplates.active, true));
  return rows.filter(row => ids.has(row.staffAccountId)).map(row => ({ ...row, shift: shifts.find(item => item.id === row.shiftTemplateId) ?? null }));
}

export async function setMemberRole(actorId: number, staffAccountId: number, role: CompanyRole) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const actor = await getCompanyForStaff(actorId);
  if (!actor || !["owner","manager"].includes(actor.role)) throw new Error("غير مصرح");

  // The owner is the tenant root account and can only be changed by the owner.
  // Managers may manage ordinary members, but cannot demote or replace the owner.
  const target = await getMembership(staffAccountId);
  if (!target || target.companyId !== actor.companyId || !target.active) {
    throw new Error("الموظف غير موجود في الشركة");
  }
  if (target.role === "owner") {
    throw new Error("لا يمكن تغيير صلاحيات حساب المالك.");
  }
  if (role === "owner") throw new Error("لا يمكن تعيين دور المالك من شاشة الموظفين.");
  if (role === "manager" && actor.role !== "owner") throw new Error("تعيين دور المدير متاح لمالك الشركة فقط.");
  if (staffAccountId === actorId) {
    throw new Error("لا يمكن تغيير دور حسابك من هذه الشاشة.");
  }

  // Managers can manage operational roles, but only the owner can grant
  // company-wide HR or accounting access.
  if (actor.role === "manager" && ["hr", "accountant"].includes(role)) {
    throw new Error("تعيين HR أو المحاسب متاح لمالك الشركة فقط.");
  }

  // Keep the legacy staff role aligned with the company role. Only the
  // manager/supervisor/employee roles grant staff-level middleware access.
  // HR/accountant remain company roles without accidentally becoming a
  // global manager and bypassing supervisor-only boundaries.
  const staffRole: "manager" | "supervisor" | "employee" =
    role === "manager" ? "manager" :
    role === "supervisor" ? "supervisor" :
    "employee";

  await db.update(companyMembers)
    .set({ role, updatedAt: new Date() })
    .where(and(eq(companyMembers.staffAccountId, staffAccountId), eq(companyMembers.companyId, actor.companyId)));

  await db.update(staffAccounts)
    .set({ role: staffRole, updatedAt: new Date() })
    .where(eq(staffAccounts.id, staffAccountId));

  await writeAudit(actorId, actor.companyId, "role.updated", "staff", String(staffAccountId), { role });
  return getMembership(staffAccountId);
}

export async function ensureLeaveBalance(staffAccountId: number, year: number) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m) throw new Error("Company not found");
  const existing = (await db.select().from(leaveBalances).where(and(eq(leaveBalances.staffAccountId, staffAccountId), eq(leaveBalances.companyId, m.companyId), eq(leaveBalances.year, year))).limit(1))[0];
  if (existing) return existing;
  const result = await db.insert(leaveBalances).values({ companyId: m.companyId, staffAccountId, year });
  return (await db.select().from(leaveBalances).where(eq(leaveBalances.id, Number(result[0].insertId))).limit(1))[0];
}

export async function getLeaveBalance(staffAccountId: number, year: number) {
  return ensureLeaveBalance(staffAccountId, year);
}

export async function listNotifications(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  return db.select().from(notifications).where(eq(notifications.staffAccountId, staffAccountId)).orderBy(desc(notifications.createdAt)).limit(50);
}

export async function createNotification(staffAccountId: number, type: string, title: string, body: string) {
  const db = await getDb(); if (!db) return undefined;
  const membership = await getMembership(staffAccountId);
  if (!membership || !membership.active) return undefined;
  const result = await db.insert(notifications).values({ staffAccountId, type, title, body });
  return (await db.select().from(notifications).where(eq(notifications.id, Number(result[0].insertId))).limit(1))[0];
}

export async function notifyCompanyRoles(actorId: number, roles: CompanyRole[], type: string, title: string, body: string) {
  const db = await getDb(); if (!db) return 0;
  const actor = await getCompanyForStaff(actorId);
  if (!actor) return 0;
  const members = await db.select({ staffAccountId: companyMembers.staffAccountId, role: companyMembers.role })
    .from(companyMembers)
    .where(and(eq(companyMembers.companyId, actor.companyId), eq(companyMembers.active, true)));
  let sent = 0;
  for (const member of members) {
    if (member.staffAccountId === actorId || !roles.includes(member.role as CompanyRole)) continue;
    const created = await createNotification(member.staffAccountId, type, title, body);
    if (created) sent += 1;
  }
  return sent;
}

export async function getUnreadNotificationCount(staffAccountId: number) {
  const db = await getDb(); if (!db) return 0;
  const rows = await db.select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.staffAccountId, staffAccountId), isNull(notifications.readAt)));
  return rows.length;
}

export async function markNotificationRead(staffAccountId: number, id: number) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  await db.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.id, id), eq(notifications.staffAccountId, staffAccountId)));
  return { success: true };
}

export async function markAllNotificationsRead(staffAccountId: number) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  await db.update(notifications).set({ readAt: new Date() })
    .where(and(eq(notifications.staffAccountId, staffAccountId), isNull(notifications.readAt)));
  return { success: true };
}

export async function getSubscription(staffAccountId: number) {
  const db = await getDb(); if (!db) return undefined;
  const m = await getCompanyForStaff(staffAccountId); if (!m) return undefined;
  let sub = (await db.select().from(subscriptions).where(eq(subscriptions.companyId, m.companyId)).limit(1))[0];
  if (!sub) {
    const result = await db.insert(subscriptions).values({ companyId: m.companyId, plan: "trial", status: "trialing", seats: 10, monthlyPrice: 0, trialEndsAt: new Date(Date.now()+14*86400000) });
    sub = (await db.select().from(subscriptions).where(eq(subscriptions.id, Number(result[0].insertId))).limit(1))[0];
  }
  return sub;
}

export async function updateSubscription(staffAccountId: number, plan: string) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const plans: Record<string,{seats:number;price:number}> = { trial:{seats:10,price:0}, starter:{seats:25,price:999}, growth:{seats:75,price:2499}, scale:{seats:250,price:5999} };
  const p=plans[plan]; if (!p) throw new Error("الباقة غير صحيحة");
  const current = await getSubscription(staffAccountId);
  if (!current) throw new Error("Subscription unavailable");
  await db.update(subscriptions).set({ plan, status:"active", seats:p.seats, monthlyPrice:p.price, currentPeriodStart:new Date(), currentPeriodEnd:new Date(Date.now()+30*86400000), updatedAt:new Date() }).where(eq(subscriptions.id,current.id));
  await writeAudit(staffAccountId,m.companyId,"subscription.updated","subscription",String(current.id),{plan});
  return getSubscription(staffAccountId);
}

function minutesOf(time: string) {
  const [h, m] = time.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function shiftMinutes(start: string, end: string, crossesMidnight = false) {
  const a = minutesOf(start);
  let b = minutesOf(end);
  if (crossesMidnight || b < a) b += 24 * 60;
  return Math.max(0, b - a);
}

export function overtimeAfterShiftEndMinutes(
  checkIn: string,
  checkOut: string,
  shiftStart: string,
  shiftEnd: string,
  crossesMidnight = false,
) {
  const startMinutes = minutesOf(shiftStart);
  const inferredCrossesMidnight = crossesMidnight || minutesOf(shiftEnd) < startMinutes;
  const scheduledEnd = minutesOf(shiftEnd) + (inferredCrossesMidnight ? 24 * 60 : 0);
  let actualCheckout = minutesOf(checkOut);
  const actualCheckIn = minutesOf(checkIn);

  // The checkout may be on the next calendar day even when the scheduled
  // shift is a morning/between (daytime) shift extended by overtime.
  // Roll the actual checkout forward independently from the scheduled shift.
  if (actualCheckout < actualCheckIn) actualCheckout += 24 * 60;

  return Math.max(0, actualCheckout - scheduledEnd);
}

function dateRange(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  const days = new Date(year, monthNumber, 0).getDate();
  return Array.from({ length: days }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

function isApprovedLeave(requests: Array<typeof staffRequests.$inferSelect>, staffAccountId: number, date: string) {
  return requests.some(request =>
    request.staffAccountId === staffAccountId &&
    request.status === "مقبول" &&
    request.fromDate <= date &&
    request.toDate >= date &&
    (request.type.includes("إجاز") || request.type.includes("اجاز") || request.type.includes("مرض"))
  );
}

export async function syncMonthlyAttendance(staffAccountId: number, month: string) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId); if (!m) throw new Error("Company not found");
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("صيغة الشهر غير صحيحة. استخدم YYYY-MM.");

  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId, m.companyId));
  const visibleMembers = m.role === "supervisor" ? members.filter(x => ["employee","supervisor"].includes(x.role)) : members;
  const ids = new Set(visibleMembers.map(x => x.staffAccountId));
  const staff = (await db.select().from(staffAccounts).where(eq(staffAccounts.active, true))).filter(x => ids.has(x.id));
  const schedules = await db.select().from(weeklySchedules);
  const shifts = await db.select().from(shiftTemplates).where(eq(shiftTemplates.active, true));
  const requests = await db.select().from(staffRequests);
  const existing = await db.select().from(attendanceRecords);
  // A closed payroll month is immutable: do not auto-create or rewrite attendance
  // for employees whose payroll is already approved.
  const approvedPayrollRows = await db.select({
    staffAccountId: payrollRecords.staffAccountId,
  }).from(payrollRecords).where(and(
    eq(payrollRecords.companyId, m.companyId),
    eq(payrollRecords.month, month),
    inArray(payrollRecords.status, ["approved", "مقبول", "معتمد"]),
  ));
  const closedStaffIds = new Set(approvedPayrollRows.map(row => row.staffAccountId));

  let createdAbsences = 0;
  let markedLeaves = 0;

  for (const employee of staff) {
    if (closedStaffIds.has(employee.id)) continue;
    for (const date of dateRange(month)) {
      if (!isEmploymentDate(employee,date)) continue;
      const todayParts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Cairo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(new Date());
      const todayValues = Object.fromEntries(todayParts.map(part => [part.type, part.value]));
      const today = `${todayValues.year}-${todayValues.month}-${todayValues.day}`;
      if (date > today) continue;

      const scheduled = schedules.find(x => x.staffAccountId === employee.id && x.scheduleDate === date);
      const shift = scheduled ? shifts.find(x => x.id === scheduled.shiftTemplateId) : undefined;

      // Weekly rest and unpaid leave are schedule exceptions, not absences.
      if (shift?.kind === "weekly_off" || shift?.kind === "unpaid_leave") continue;

      // Rest is defined only by the employee schedule, never by a fixed weekday.

      const record = existing.find(x => x.staffAccountId === employee.id && x.date === date);
      const onLeave = isApprovedLeave(requests, employee.id, date);

      if (onLeave) {
        // Never overwrite a manager's attendance decision while syncing approved leave.
        const hasReviewedException = Boolean(record?.note && (
          record.note.includes("تم اعتماد التأخير") ||
          record.note.includes("تم اعتماد الانصراف المبكر") ||
          record.note.includes("تم اعتماد الغياب") ||
          record.note.includes("تم إلغاء التأخير") ||
          record.note.includes("تم إلغاء الانصراف المبكر") ||
          record.note.includes("تم إلغاء الغياب")
        ));
        if (hasReviewedException) continue;
        if (!record) {
          await dbQueries.upsertAttendance({
            staffAccountId: employee.id,
            date,
            checkIn: null,
            checkOut: null,
            status: "إجازة",
            lateMinutes: 0,
            distanceMeters: null,
            note: "إجازة معتمدة",
          });
          markedLeaves++;
        } else if (record.status === "غياب" && !record.checkIn && !record.checkOut) {
          await dbQueries.upsertAttendance({ ...record, status: "إجازة", note: "إجازة معتمدة" });
          markedLeaves++;
        }
        continue;
      }

      if (!record) {
        // Do not mark today absent before the employee's scheduled shift has ended.
        // For overnight shifts, the shift ends on the following calendar day.
        const todayParts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Cairo",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).formatToParts(new Date());
        const todayValues = Object.fromEntries(todayParts.map(part => [part.type, part.value]));
        const today = `${todayValues.year}-${todayValues.month}-${todayValues.day}`;
        if (date === today) {
          const shiftStart = minutesOf(shift?.startTime ?? employee.shiftStart);
          const shiftEnd = minutesOf(shift?.endTime ?? employee.shiftEnd);
          // Legacy schedules may omit the explicit overnight flag. Infer it
          // safely from an end time earlier than the start time.
          const crossesMidnight = (shift?.crossesMidnight ?? false) || shiftEnd < shiftStart;

          const nowTimeParts = new Intl.DateTimeFormat("en-GB", {
            timeZone: "Africa/Cairo",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          }).formatToParts(new Date());
          const nowValues = Object.fromEntries(nowTimeParts.map(part => [part.type, part.value]));
          const nowMinutes = Number(nowValues.hour) * 60 + Number(nowValues.minute);

          // For an overnight shift, today's row represents the shift that
          // starts today and ends tomorrow. It must never become absent today.
          // Tomorrow's sync will evaluate the previous date after the real
          // shift end has passed.
          if (crossesMidnight) continue;

          // For a normal same-day shift, wait until the scheduled end before
          // auto-creating an absence.
          if (nowMinutes < shiftEnd) continue;

          // Avoid creating an absence before the employee's shift starts.
          if (nowMinutes < shiftStart) continue;
        }
        await dbQueries.upsertAttendance({
          staffAccountId: employee.id,
          date,
          checkIn: null,
          checkOut: null,
          status: "غياب",
          lateMinutes: 0,
          distanceMeters: null,
          note: "غياب تلقائي — لا يوجد تسجيل حضور",
        });
        createdAbsences++;
      }
    }
  }

  if (createdAbsences || markedLeaves) {
    await writeAudit(staffAccountId, m.companyId, "attendance.auto_sync", "attendance", month, { createdAbsences, markedLeaves });
  }

  return { month, createdAbsences, markedLeaves };
}

export async function getAttendanceWorkSummary(staffAccountId: number, month: string) {
  const db = await getDb(); if (!db) return { employees: [], totalWorkMinutes: 0, totalOvertimeMinutes: 0 };
  const m = await getCompanyForStaff(staffAccountId); if (!m) return { employees: [], totalWorkMinutes: 0, totalOvertimeMinutes: 0 };
  if (!["owner","manager","hr","supervisor"].includes(m.role)) throw new Error("غير مصرح");

  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId, m.companyId));
  const visibleMembers = m.role === "supervisor" ? members.filter(x => ["employee","supervisor"].includes(x.role)) : members;
  const ids = new Set(visibleMembers.map(x => x.staffAccountId));
  const staff = (await db.select().from(staffAccounts).where(eq(staffAccounts.active, true))).filter(x => ids.has(x.id));
  const attendance = (await db.select().from(attendanceRecords)).filter(x => x.date.startsWith(month) && ids.has(x.staffAccountId));
  const schedules = await db.select().from(weeklySchedules);
  const shifts = await db.select().from(shiftTemplates).where(eq(shiftTemplates.active, true));
  const approvedOvertime = await db.select().from(staffRequests).where(and(
    eq(staffRequests.type, "أوفر تايم"),
    eq(staffRequests.status, "مقبول")
  ));

  const employees = staff.map(employee => {
    const rows = attendance.filter(x => x.staffAccountId === employee.id && isEmploymentDate(employee,x.date) && x.checkIn && x.checkOut);
    let workMinutes = 0;
    let approvedOvertimeMinutes = 0;

    for (const row of rows) {
      const schedule = schedules.find(x => x.staffAccountId === employee.id && x.scheduleDate === row.date);
      const shift = schedule ? shifts.find(x => x.id === schedule.shiftTemplateId) : undefined;
      const actual = shiftMinutes(row.checkIn!, row.checkOut!, shift?.crossesMidnight ?? false);
      workMinutes += actual;
    }

    for (const request of approvedOvertime) {
      if (request.staffAccountId !== employee.id || !request.fromDate.startsWith(month)) continue;
      approvedOvertimeMinutes += Math.round(Number(request.hours ?? 0) * 60);
    }

    return {
      staffAccountId: employee.id,
      name: employee.name,
      workMinutes,
      workHours: Number((workMinutes / 60).toFixed(2)),
      overtimeMinutes: approvedOvertimeMinutes,
      overtimeHours: Number((approvedOvertimeMinutes / 60).toFixed(2)),
    };
  });

  return {
    employees,
    totalWorkMinutes: employees.reduce((sum, x) => sum + x.workMinutes, 0),
    totalOvertimeMinutes: employees.reduce((sum, x) => sum + x.overtimeMinutes, 0),
  };
}

export async function recalculateHistoricalPenaltyDeductions(staffAccountId:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(staffAccountId);
  if(!m || !["owner","manager"].includes(m.role)) throw new Error("إعادة حساب الخصومات التاريخية متاحة للمالك أو المدير فقط.");

  const members=await db.select().from(companyMembers).where(eq(companyMembers.companyId,m.companyId));
  const staffIds=new Set(members.map(row=>Number(row.staffAccountId)));
  const staff=(await db.select().from(staffAccounts)).filter(row=>staffIds.has(Number(row.id)));
  const staffById=new Map(staff.map(row=>[Number(row.id),row]));
  const memberRoleById=new Map(members.map(row=>[Number(row.staffAccountId),String(row.role)]));
  const payroll=(await db.select().from(payrollRecords).where(eq(payrollRecords.companyId,m.companyId)))
    .filter(row=>staffIds.has(Number(row.staffAccountId)));
  const approvedStatuses=new Set(["approved","مقبول","معتمد","paid","مدفوع","closed","مغلق","finalized","مقفل"]);
  const approvedCount=payroll.filter(row=>approvedStatuses.has(String(row.status))).length;
  const drafts=payroll.filter(row=>!approvedStatuses.has(String(row.status)));
  const attendance=(await db.select().from(attendanceRecords)).filter(row=>staffIds.has(Number(row.staffAccountId)));
  const permissions=(await db.select().from(staffRequests)).filter(row=>
    staffIds.has(Number(row.staffAccountId)) && row.type==="إذن" && row.status==="مقبول"
  );
  const permissionDates=new Set(permissions.map(row=>String(row.staffAccountId)+":"+String(row.fromDate)));
  const nowParts=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit"}).formatToParts(new Date());
  const nowValues=Object.fromEntries(nowParts.map(part=>[part.type,part.value]));
  const currentMonth=String(nowValues.year)+"-"+String(nowValues.month);
  let updated=0, unchanged=0, oldTotal=0, newTotal=0;
  const changes:Array<{payrollId:number;staffAccountId:number;month:string;oldAbsence:number;newAbsence:number;oldLate:number;newLate:number;oldNet:number;newNet:number}>=[];
  for(const row of drafts) {
    const staffRow=staffById.get(Number(row.staffAccountId));
    if(!staffRow) continue;
    const monthRecords=attendance.filter(a=>Number(a.staffAccountId)===Number(row.staffAccountId) && String(a.date).startsWith(row.month) && isEmploymentDate(staffRow,a.date))
      .sort((a,b)=>String(a.date).localeCompare(String(b.date)));
    const monthlySalary=row.month===currentMonth
      ? Math.max(0,Number(staffRow.baseSalary||0))
      : Math.max(0,Number(row.baseSalary||0));
    const dailyValue=monthlySalary/PAYROLL_RULES.calendarDays;
    const isOwner=memberRoleById.get(Number(row.staffAccountId))==="owner";
    let lateDeduction=0, lateCount=0, absenceDeduction=0, absenceCount=0;
    for(const record of isOwner ? [] : monthRecords) {
      const lateMinutes=Math.max(0,Number(record.lateMinutes||0));
      const note=String(record.note||"");
      if(note.includes("تم اعتماد التأخير") && lateMinutes>=PAYROLL_RULES.lateQuarterDayMinutes) {
        lateCount++;
        const days=lateMinutes>=PAYROLL_RULES.lateFullDayMinutes?1:
          lateMinutes>=PAYROLL_RULES.lateHalfDayMinutes?0.5:0.25;
        lateDeduction+=days*dailyValue*(lateCount>PAYROLL_RULES.repeatPenaltyAfter?2:1);
      }
      if(record.status==="غياب") {
        const permitted=note.includes("بإذن") || permissionDates.has(String(record.staffAccountId)+":"+String(record.date));
        if(permitted) {
          absenceDeduction+=dailyValue;
        } else {
          absenceCount++;
          const multiplier=note.includes("تم اعتماد الغياب") && absenceCount>PAYROLL_RULES.repeatPenaltyAfter?2:1;
          absenceDeduction+=PAYROLL_RULES.absencePenaltyDays*dailyValue*multiplier;
        }
      }
    }
    absenceDeduction=Math.round(absenceDeduction);
    lateDeduction=Math.round(lateDeduction);
    const oldAbsence=Number(row.absenceDeduction||0), oldLate=Number(row.lateDeduction||0), oldNet=Number(row.netSalary||0);
    const newNet=Math.max(0,Number(row.grossSalary||0)-Number(row.employeeSocialInsurance||0)-Number(row.employeeIncomeTax||0)
      -absenceDeduction-lateDeduction-Number(row.earlyDeduction||0)-Number(row.otherDeductions||0)-Number(row.advances||0));
    oldTotal+=oldAbsence+oldLate;
    newTotal+=absenceDeduction+lateDeduction;
    if(oldAbsence===absenceDeduction && oldLate===lateDeduction && oldNet===newNet) { unchanged++; continue; }
    await db.update(payrollRecords).set({
      absenceDeduction,lateDeduction,netSalary:newNet,updatedAt:new Date()
    }).where(and(eq(payrollRecords.id,row.id),eq(payrollRecords.companyId,m.companyId),eq(payrollRecords.status,row.status)));
    changes.push({payrollId:Number(row.id),staffAccountId:Number(row.staffAccountId),month:row.month,oldAbsence,newAbsence:absenceDeduction,oldLate,newLate:lateDeduction,oldNet,newNet});
    updated++;
  }
  await writeAudit(staffAccountId,m.companyId,"payroll.historical_penalties_recalculated","payroll",undefined,{
    updated,unchanged,approvedSkipped:approvedCount,oldPenaltyTotal:oldTotal,newPenaltyTotal:newTotal,
    netDifference:changes.reduce((sum,row)=>sum+row.oldNet-row.newNet,0),changes
  });
  return {updated,unchanged,approvedSkipped:approvedCount,oldPenaltyTotal:oldTotal,newPenaltyTotal:newTotal,
    netDifference:changes.reduce((sum,row)=>sum+row.oldNet-row.newNet,0)};
}

function payrollDateKey(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? "").trim().slice(0, 10);
}

function isUnpaidLeaveTemplate(shift: { kind?: unknown; name?: unknown } | undefined): boolean {
  if (!shift) return false;
  if (String(shift.kind ?? "").trim().toLowerCase() === "unpaid_leave") return true;
  const name = String(shift.name ?? "").normalize("NFKD")
    .replace(/[\\u064B-\\u065F\\u0670\\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/\\s+/g, " ").trim();
  return name === "اجازه بدون مرتب" || name === "بدون اجر";
}

export async function generatePayroll(staffAccountId: number, month: string) {
  await ensureSalaryAdjustmentDaysColumn();
  const db = await getDb(); if (!db) throw new Error("Database not available");
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("صيغة الشهر غير صحيحة. استخدم YYYY-MM.");
  const m = await getCompanyForStaff(staffAccountId);
  // Keep the service-layer payroll permission aligned with the router.
  // Supervisors must never gain payroll generation access through an internal call path.
  if (!m || !["owner","hr","accountant","manager"].includes(m.role)) throw new Error("غير مصرح");
  await syncMonthlyAttendance(staffAccountId, month);
  const members = await db.select().from(companyMembers).where(eq(companyMembers.companyId,m.companyId));
  const ids = new Set(members.map(x=>x.staffAccountId));
  const staff = await db.select().from(staffAccounts);
  const attendance = await db.select().from(attendanceRecords);
  const schedules = await db.select().from(weeklySchedules);
  const shifts = await db.select().from(shiftTemplates);
  const approvedOvertime = await db.select().from(staffRequests).where(and(eq(staffRequests.type,"أوفر تايم"),eq(staffRequests.status,"مقبول")));
  const result=[];
  let skippedApproved=0;
  for(const s of staff.filter(x=>ids.has(x.id) && includeEmployeeInPayroll(x,month,attendance.some(row=>row.staffAccountId===x.id && row.date.startsWith(month))))) {
    const cutoff=employeePayrollCutoff(s);
    const existing=(await db.select().from(payrollRecords).where(and(
      eq(payrollRecords.companyId,m.companyId),
      eq(payrollRecords.staffAccountId,s.id),
      eq(payrollRecords.month,month)
    )).limit(1))[0];
    if(existing && ["approved","مقبول","معتمد"].includes(String(existing.status))) { result.push(existing); skippedApproved++; continue; }
    const records=attendance
      .filter(x=>String(x.staffAccountId)===String(s.id) && payrollDateKey(x.date).startsWith(month) && payrollDateKey(x.date) <= cutoff && isEmploymentDate(s,payrollDateKey(x.date)))
      .map(x=>({...x,date:payrollDateKey(x.date)}))
      .sort((a,b)=>String(a.date).localeCompare(String(b.date)));

    const monthlyBaseSalary = Math.max(0, Math.round(Number(s.baseSalary) || 0));
    const todayCairo = cutoff;
    const staffSchedules = schedules.filter(row => String(row.staffAccountId) === String(s.id));
    const shiftById = new Map(shifts.map(shift => [String(shift.id), shift]));
    const restDates = staffSchedules
      .filter(row => shiftById.get(String(row.shiftTemplateId))?.kind === "weekly_off")
      .map(row => payrollDateKey(row.scheduleDate));
    const unpaidLeaveShiftIds = new Set(shifts
      .filter(shift => isUnpaidLeaveTemplate(shift))
      .map(shift => String(shift.id)));
    const unpaidLeaveDates = [...new Set(staffSchedules
      .filter(row => unpaidLeaveShiftIds.has(String(row.shiftTemplateId)))
      .map(row => payrollDateKey(row.scheduleDate))
      .filter(date => date.startsWith(month)))];
    const unpaidLeaveDateSet = new Set(unpaidLeaveDates);
    console.info("[payroll-unpaid-leave-check]", JSON.stringify({
      staffAccountId: s.id,
      month,
      schedules: staffSchedules.filter(row => payrollDateKey(row.scheduleDate).startsWith(month))
        .map(row => ({ date: payrollDateKey(row.scheduleDate), shiftTemplateId: String(row.shiftTemplateId), kind: shiftById.get(String(row.shiftTemplateId))?.kind ?? null, name: shiftById.get(String(row.shiftTemplateId))?.name ?? null })),
      unpaidLeaveDates,
    }));
    const accrualRecords = records.filter(record => !unpaidLeaveDateSet.has(payrollDateKey(record.date)));
    const leaveRequests = await db.select().from(staffRequests).where(eq(staffRequests.staffAccountId,s.id));
    const accrual = calculateAttendanceAccrual(monthlyBaseSalary, month, accrualRecords, restDates, todayCairo, approvedLeaveDates(leaveRequests), s.employmentStartedOn, unpaidLeaveDates);
    const isOwner = members.some(member => Number(member.staffAccountId) === Number(s.id) && member.role === "owner");
    const earnedBaseSalary = isOwner ? monthlyBaseSalary : accrual.earnedBaseSalary - accrual.restOvertimeValue;
    const dailyValue=monthlyBaseSalary/PAYROLL_RULES.calendarDays;
    const hourlyValue=dailyValue/PAYROLL_RULES.dailyHours;

    // Resolve approved permissions before calculating absence deductions so a
    // permitted absence is not penalized just because its note is added later.
    const approvedPermissionDates = (await db.select().from(staffRequests)
      .where(and(eq(staffRequests.staffAccountId,s.id),eq(staffRequests.type,"إذن"),eq(staffRequests.status,"مقبول"))))
      .filter(r=>String(r.fromDate).startsWith(month))
      .map(r=>String(r.fromDate));
    for (const record of records) {
      if (record.status === "غياب" && approvedPermissionDates.includes(String(record.date)) &&
          !String(record.note || "").includes("بإذن")) {
        record.note = [String(record.note || "").trim(), "بإذن"].filter(Boolean).join(" · ");
      }
    }

    const attendancePenalties = isOwner ? { absenceDeduction: 0, lateDeduction: 0 } : calculateAttendancePenalties(
      monthlyBaseSalary, records, accrual.unpaidAbsenceDays, [...restDates,...approvedLeaveDates(leaveRequests)], unpaidLeaveDates,
    );
    const { absenceDeduction, lateDeduction } = attendancePenalties;

    const earlyMinutes=records.reduce((total, record) => {
      if (!record.checkOut || !String(record.note || "").includes("تم اعتماد الانصراف المبكر")) return total;
      const schedule = schedules.find(item => item.staffAccountId === s.id && item.scheduleDate === record.date);
      const shift = schedule ? shifts.find(item => item.id === schedule.shiftTemplateId) : undefined;
      if (shift?.kind === "weekly_off" || shift?.kind === "unpaid_leave") return total;
      const shiftStart = shift?.startTime ?? s.shiftStart;
      const shiftEnd = shift?.endTime ?? s.shiftEnd;
      const crossesMidnight = (shift?.crossesMidnight ?? false) || minutesOf(shiftEnd) < minutesOf(shiftStart);
      const scheduledEnd = minutesOf(shiftEnd) + (crossesMidnight ? 24 * 60 : 0);
      let actualCheckout = minutesOf(record.checkOut);
      if (crossesMidnight && actualCheckout < minutesOf(shiftStart)) actualCheckout += 24 * 60;
      return total + Math.max(0, scheduledEnd - actualCheckout);
    }, 0);
    const earlyDeduction=isOwner ? 0 : Math.round(hourlyValue*earlyMinutes/60);

    const approvedOvertimeHours=approvedOvertime
      .filter(r=>r.staffAccountId===s.id && r.fromDate.startsWith(month) && r.fromDate <= todayCairo && isEmploymentDate(s,r.fromDate))
      .reduce((sum,r)=>sum+Math.max(0, Number(r.hours ?? 0)),0);
    const overtimeHours=approvedOvertimeHours;
    const overtimeRate=hourlyValue;
    const overtimeValue=Math.round(overtimeHours*overtimeRate) + accrual.restOvertimeValue; // Standard hourly rate; no double multiplier.
    const adjustments=await db.select().from(salaryAdjustments).where(and(
      eq(salaryAdjustments.companyId,m.companyId),
      eq(salaryAdjustments.staffAccountId,s.id),
      eq(salaryAdjustments.month,month)
    ));
    const allowances=adjustments.filter(a=>a.type==="allowance").reduce((sum,a)=>sum+a.amount,0);
    const bonuses=adjustments.filter(a=>a.type==="bonus"||a.type==="incentive").reduce((sum,a)=>sum+a.amount,0);
    const extraDeductions=adjustments.filter(a=>a.type==="penalty"||a.type==="deduction").reduce((sum,a)=>sum+a.amount,0);
    const activeAdvances=await db.select().from(salaryAdvances).where(and(
      eq(salaryAdvances.companyId,m.companyId),
      eq(salaryAdvances.staffAccountId,s.id),
      eq(salaryAdvances.status,"active")
    ));
    const advanceInstallment=activeAdvances.filter(a=>a.startMonth<=month && a.remainingAmount>0).reduce((sum,a)=>sum+Math.min(a.installmentAmount,a.remainingAmount),0);
    const gross=earnedBaseSalary+allowances+overtimeValue+bonuses;
    const egypt = calculateEgyptPayroll({
      monthlyGross: gross,
      insuranceWage: earnedBaseSalary,
      monthlyOtherDeductions: 0,
    });
    const net=Math.max(0, egypt.net-absenceDeduction-lateDeduction-earlyDeduction-extraDeductions-advanceInstallment);
    const values={companyId:m.companyId,staffAccountId:s.id,month,baseSalary:earnedBaseSalary,allowances,bonuses,overtime:overtimeValue,absenceDeduction,lateDeduction,earlyDeduction,otherDeductions:extraDeductions,advances:advanceInstallment,employeeSocialInsurance:egypt.employeeSocialInsurance,employeeIncomeTax:egypt.employeeIncomeTax,grossSalary:gross,netSalary:net,status:"draft"};
    if(existing) await db.update(payrollRecords).set({...values,updatedAt:new Date()}).where(and(eq(payrollRecords.id,existing.id),eq(payrollRecords.status,"draft")));
    else await db.insert(payrollRecords).values(values).onDuplicateKeyUpdate({set:{id:sql`id`}});
    result.push(values);
  }
  await writeAudit(staffAccountId,m.companyId,"payroll.generated","payroll",month,{count:result.length,skippedApproved});
  return db.select().from(payrollRecords).where(and(eq(payrollRecords.companyId,m.companyId),eq(payrollRecords.month,month))).orderBy(desc(payrollRecords.netSalary));
}

export async function approvePayroll(staffAccountId:number, id:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(staffAccountId);
  if(!m || !["owner","manager","hr","accountant"].includes(m.role)) throw new Error("غير مصرح");
  const current=(await db.select().from(payrollRecords).where(and(eq(payrollRecords.id,id),eq(payrollRecords.companyId,m.companyId))).limit(1))[0];
  if(!current) throw new Error("مسير الرواتب غير موجود.");
  if(current.status === "approved") return current;
  await generatePayroll(staffAccountId,current.month);
  return commitPayrollApproval(db,staffAccountId,m.companyId,id);
}

export async function getPayrollPayslip(staffAccountId:number, payrollId:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(staffAccountId); if(!m) throw new Error("Company not found");
  let payroll=(await db.select().from(payrollRecords).where(and(eq(payrollRecords.id,payrollId),eq(payrollRecords.companyId,m.companyId))).limit(1))[0];
  if(!payroll) throw new Error("قسيمة الراتب غير موجودة");
  const payrollAdminRoles: CompanyRole[] = ["owner","manager","hr","accountant"];
  if (payrollAdminRoles.includes(m.role as CompanyRole)) {
    await assertPermission(staffAccountId, "payroll.view");
  } else if (payroll.staffAccountId !== staffAccountId) {
    throw new Error("غير مصرح بالوصول إلى قسيمة موظف آخر");
  }
  const staff=(await db.select().from(staffAccounts).where(eq(staffAccounts.id,payroll.staffAccountId)).limit(1))[0];
  if(!staff) throw new Error("الموظف غير موجود");
  const company=(await db.select().from(companies).where(eq(companies.id,m.companyId)).limit(1))[0];
  const branch=m.branchId ? (await db.select().from(branches).where(eq(branches.id,m.branchId)).limit(1))[0] : undefined;
  if (!["approved","مقبول","معتمد","paid","مدفوع","closed","مغلق","finalized","مقفل"].includes(payroll.status)) {
    const live = await getEmployeeSelfService(payroll.staffAccountId,payroll.month);
    if (live) payroll = {...payroll,...live.livePayroll};
  }
  const { passwordHash: _passwordHash, ...safeStaff } = staff;
  return { payroll, staff:safeStaff, company, branch, employeeId: staff.id, issuedAt: payroll.approvedAt ?? payroll.updatedAt ?? payroll.createdAt };
}


export async function unapprovePayroll(staffAccountId:number, id:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(staffAccountId);
  if(!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  return db.transaction(async tx => {
    const current=(await tx.select().from(payrollRecords).where(and(eq(payrollRecords.id,id),eq(payrollRecords.companyId,m.companyId))).limit(1).for("update"))[0];
    if(!current) throw new Error("مسير الرواتب غير موجود.");
    if(current.status!=="approved") return current;
    if(Number(current.advances||0)>0){
      const approvalAudit=(await tx.select({metadata:auditLogs.metadata})
        .from(auditLogs)
        .where(and(
          eq(auditLogs.companyId,m.companyId),
          eq(auditLogs.action,"payroll.approved"),
          eq(auditLogs.entity,"payroll"),
          eq(auditLogs.entityId,String(id))
        ))
        .orderBy(desc(auditLogs.createdAt))
        .limit(1))[0];
      let allocations:{id:number;amount:number}[]=[];
      try {
        const parsed=approvalAudit?.metadata ? JSON.parse(approvalAudit.metadata) : null;
        allocations=Array.isArray(parsed?.advanceAllocations) ? parsed.advanceAllocations.filter((x:any)=>Number.isInteger(x?.id)&&Number(x?.amount)>0).map((x:any)=>({id:Number(x.id),amount:Number(x.amount)})) : [];
      } catch {}
      if(allocations.length && allocations.reduce((sum,a)=>sum+a.amount,0)!==Number(current.advances)) throw new Error("سجل أقساط السلف لا يطابق المسير. يلزم مراجعته قبل إلغاء الاعتماد.");
      if(allocations.length){
        for(const allocation of allocations){
          const advance=(await tx.select().from(salaryAdvances).where(and(
            eq(salaryAdvances.id,allocation.id),
            eq(salaryAdvances.staffAccountId,current.staffAccountId),
            eq(salaryAdvances.companyId,m.companyId)
          )).limit(1).for("update"))[0];
          if(!advance) throw new Error("تعذر استعادة قسط السلفة: السجل غير موجود.");
          const remaining=Number(advance.remainingAmount)+allocation.amount;
          await tx.update(salaryAdvances).set({remainingAmount:remaining,status:"active",updatedAt:new Date()}).where(eq(salaryAdvances.id,advance.id));
        }
      } else {
        // Legacy approvals created before allocation tracking: keep the old
        // aggregate fallback so unapprove remains backward compatible.
        const advances=await tx.select().from(salaryAdvances).where(and(
          eq(salaryAdvances.staffAccountId,current.staffAccountId),
          eq(salaryAdvances.companyId,m.companyId)
        )).orderBy(salaryAdvances.id).for("update");
        let restore=Number(current.advances||0);
        for(const advance of advances){
          if(restore<=0) break;
          const amount=Math.min(Number(advance.installmentAmount),restore);
          await tx.update(salaryAdvances).set({
            remainingAmount:Number(advance.remainingAmount)+amount,
            status:"active",
            updatedAt:new Date()
          }).where(eq(salaryAdvances.id,advance.id));
          restore-=amount;
        }
      }
    }
    await tx.update(payrollRecords).set({status:"draft",approvedAt:null,updatedAt:new Date()}).where(and(eq(payrollRecords.id,id),eq(payrollRecords.companyId,m.companyId)));
    await tx.insert(auditLogs).values({staffAccountId,companyId:m.companyId,action:"payroll.unapproved",entity:"payroll",entityId:String(id),metadata:JSON.stringify({month:current.month})});
    await tx.insert(notifications).values({staffAccountId:current.staffAccountId,type:"payroll",title:"تم إلغاء اعتماد راتبك",body:"تم فتح مسير راتب شهر "+current.month+" للمراجعة والتعديل."});
    return (await tx.select().from(payrollRecords).where(and(eq(payrollRecords.id,id),eq(payrollRecords.companyId,m.companyId))).limit(1))[0];
  });
}

export async function waiveAttendanceException(actorId:number,input:{staffAccountId:number;date:string;kind:"late"|"early"}) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId);
  if(!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  await assertOperationalTarget(actorId,input.staffAccountId,true);
  await assertPayrollEditable(actorId,input.date.slice(0,7),input.staffAccountId);
  const row=(await db.select().from(attendanceRecords).where(and(eq(attendanceRecords.staffAccountId,input.staffAccountId),eq(attendanceRecords.date,input.date))).limit(1))[0];
  if(!row) throw new Error("سجل الحضور غير موجود.");
  if(input.kind==="late" && Number(row.lateMinutes||0)<=0) throw new Error("لا يوجد تأخير على هذا اليوم.");
  if(input.kind==="early" && !(row.note||"").includes("انصراف مبكر")) throw new Error("لا يوجد انصراف مبكر مسجل على هذا اليوم.");
  const cleanedNote=(row.note||"").replace(/\\s*·\\s*انصراف مبكر:\\s*\\d+\\s*دقيقة/g,"").replace(/\\s*انصراف مبكر:\\s*\\d+\\s*دقيقة/g,"").trim();
  await db.update(attendanceRecords).set({
    lateMinutes: input.kind==="late" ? 0 : row.lateMinutes,
    note: cleanedNote ? cleanedNote+" · تم إلغاء "+(input.kind==="late"?"التأخير":"الانصراف المبكر") : "تم إلغاء "+(input.kind==="late"?"التأخير":"الانصراف المبكر"),
    updatedAt:new Date()
  }).where(eq(attendanceRecords.id,row.id));
  await writeAudit(actorId,m.companyId,"attendance.exception.waived","attendance",String(row.id),input);
  await createNotification(input.staffAccountId,"attendance","تم إلغاء الخصم","تم إلغاء احتساب "+(input.kind==="late"?"التأخير":"الانصراف المبكر")+" ليوم "+input.date+".");
  return (await db.select().from(attendanceRecords).where(eq(attendanceRecords.id,row.id)).limit(1))[0];
}

export async function cancelSalaryAdjustment(actorId:number,id:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId);
  if(!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  const row=(await db.select().from(salaryAdjustments).where(and(eq(salaryAdjustments.id,id),eq(salaryAdjustments.companyId,m.companyId))).limit(1))[0];
  if(!row) throw new Error("الجزاء غير موجود.");
  await assertOperationalTarget(actorId,row.staffAccountId,true);
  await assertPayrollEditable(actorId,row.month,row.staffAccountId);
  await db.delete(salaryAdjustments).where(and(eq(salaryAdjustments.id,id),eq(salaryAdjustments.companyId,m.companyId)));
  await writeAudit(actorId,m.companyId,"salary_adjustment.cancelled","salary_adjustment",String(id),{staffAccountId:row.staffAccountId,month:row.month,title:row.title,amount:row.amount});
  await createNotification(row.staffAccountId,"payroll","تم إلغاء الجزاء","تم إلغاء الجزاء \""+row.title+"\" بقيمة "+row.amount.toLocaleString()+" جنيه.");
  return {success:true};
}

export async function getPayroll(staffAccountId:number, month:string) {
  const db=await getDb(); if(!db) return [];
  const m=await getCompanyForStaff(staffAccountId);
  if(!m || !["owner","manager","hr","accountant"].includes(m.role)) throw new Error("غير مصرح");
  // Recover a leaving-month row even when the employee was archived before
  // anyone generated this month's run. Approved records remain locked.
  // Payroll viewers (including accountants) need this roster without requiring
  // the separate employees-management role used by listCompanyStaff.
  const members = await db.select({staffAccountId:companyMembers.staffAccountId}).from(companyMembers).where(eq(companyMembers.companyId,m.companyId));
  const ids = members.map(member=>member.staffAccountId);
  const companyStaff = ids.length ? await db.select({id:staffAccounts.id,active:staffAccounts.active,employmentStartedOn:staffAccounts.employmentStartedOn,employmentEndedOn:staffAccounts.employmentEndedOn}).from(staffAccounts).where(inArray(staffAccounts.id,ids)) : [];
  const existingRows = await db.select().from(payrollRecords).where(and(eq(payrollRecords.companyId,m.companyId),eq(payrollRecords.month,month)));
  if (companyStaff.some(staff => !staff.active && staff.employmentEndedOn?.slice(0,7) === month && !existingRows.some(row => row.staffAccountId === staff.id))) {
    await generatePayroll(staffAccountId, month);
  }
  const rows = await db.select().from(payrollRecords).where(and(eq(payrollRecords.companyId,m.companyId),eq(payrollRecords.month,month)));
  // Historical payroll rows remain stored, but a former employee must not
  // appear in a month strictly after their final employment month.
  const staffById = new Map(companyStaff.map(staff => [staff.id, staff]));
  const eligibleRows = rows.filter(row => {
    const staff = staffById.get(row.staffAccountId);
    if (!staff) return false;
    if (staff.employmentStartedOn && month < staff.employmentStartedOn.slice(0,7)) return false;
    if (staff.employmentEndedOn && month > staff.employmentEndedOn.slice(0,7)) return false;
    return true;
  });
  const result = await Promise.all(eligibleRows.map(async row => {
    if (["approved","مقبول","معتمد","paid","مدفوع","closed","مغلق","finalized","مقفل"].includes(row.status)) return row;
    const live = await getEmployeeSelfService(row.staffAccountId,month);
    return live ? {...row,...live.livePayroll} : row;
  }));
  return result.sort((a,b)=>b.netSalary-a.netSalary);
}

export async function assertPayrollEditable(staffAccountId:number, month:string, targetStaffAccountId?:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(staffAccountId); if(!m) throw new Error("Company not found");
  const approved=(await db.select({id:payrollRecords.id}).from(payrollRecords).where(and(
    eq(payrollRecords.companyId,m.companyId),
    eq(payrollRecords.month,month),
    inArray(payrollRecords.status, ["approved", "مقبول", "معتمد"]),
    eq(payrollRecords.staffAccountId,targetStaffAccountId ?? staffAccountId)
  )).limit(1))[0];
  if(approved) throw new Error("مسير هذا الشهر تم اعتماده ولا يمكن تعديل الحضور بعد الإغلاق.");
  return true;
}

export async function syncCompanyMemberRole(actorId:number,targetId:number,role:"manager"|"supervisor"|"employee") {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const access=await assertStaffInCompany(actorId,targetId);
  if(!["owner","manager"].includes(access.actor.role)) throw new Error("غير مصرح");
  if(access.target.role === "owner" && access.actor.role !== "owner") {
    throw new Error("لا يمكن لمدير الشركة تغيير صلاحيات المالك.");
  }
  if(role === "manager" && access.actor.role !== "owner") {
    throw new Error("ترقية الموظف إلى مدير متاحة لمالك الشركة فقط.");
  }

  // This helper is only for legacy staff-role changes. Keep both role sources
  // synchronized and never allow it to demote an owner.
  await db.update(companyMembers).set({role,updatedAt:new Date()}).where(and(
    eq(companyMembers.id,access.target.id),
    eq(companyMembers.companyId,access.actor.companyId)
  ));
  await db.update(staffAccounts).set({
    role,
    updatedAt:new Date(),
  }).where(eq(staffAccounts.id,targetId));

  return getMembership(targetId);
}

export async function writeAudit(staffAccountId:number, companyId:number, action:string, entity?:string, entityId?:string, metadata?:unknown) {
  const db=await getDb(); if(!db) return;
  await db.insert(auditLogs).values({staffAccountId,companyId,action,entity:entity??null,entityId:entityId??null,metadata:metadata?JSON.stringify(redactAuditMetadata(metadata)):null});
}

export async function getMonthlyStaffReports(staffAccountId: number, month: string) {
  const m = await getCompanyForStaff(staffAccountId);
  if (!m) throw new Error("Company not found");
  const report = await dbQueries.getMonthlyStaffReports(month, m.companyId);

  // Supervisors can review attendance/workload reports, but payroll-sensitive
  // salary data must not be exposed through the same report endpoint.
  if (m.role === "supervisor") {
    const db = await getDb();
    const visibleMembers = db
      ? await db.select({ staffAccountId: companyMembers.staffAccountId })
          .from(companyMembers)
          .where(and(
            eq(companyMembers.companyId, m.companyId),
            inArray(companyMembers.role, ["employee", "supervisor"])
          ))
      : [];
    const visibleIds = new Set(visibleMembers.map(member => Number(member.staffAccountId)));
    return {
      ...report,
      employees: report.employees
        .filter((employee: any) => visibleIds.has(Number(employee.id)))
        .map((employee: any) => ({ ...employee, baseSalary: null })),
    };
  }

  return report;
}

export async function getSecuritySummary(staffAccountId:number) {
  const m=await getCompanyForStaff(staffAccountId); if(!m) return null;
  return { sessionPolicy:"30 days", passwordHash:"scrypt", tenantIsolation:"company membership", auditLog:true, roleBasedAccess:true };
}

function leaveDays(fromDate:string,toDate:string) {
  const from=new Date(fromDate+"T00:00:00");
  const to=new Date(toDate+"T00:00:00");
  return Math.floor((to.getTime()-from.getTime())/86400000)+1;
}

function leaveKind(type:"إجازة"|"إجازة مرضية"|"إجازة طارئة") {
  return type==="إجازة" ? "annual" : type==="إجازة مرضية" ? "sick" : "emergency";
}

export async function validateLeaveRequest(
  staffAccountId:number,
  fromDate:string,
  toDate:string,
  type:"إجازة"|"إجازة مرضية"|"إجازة طارئة"
) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) throw new Error("صيغة تاريخ الإجازة غير صحيحة.");
  if(fromDate>toDate) throw new Error("تاريخ بداية الإجازة يجب أن يكون قبل أو مساويًا لتاريخ النهاية.");
  if(fromDate.slice(0,4)!==toDate.slice(0,4)) throw new Error("لا يمكن أن تمتد الإجازة بين سنتين. قدم طلبين منفصلين.");
  const days=leaveDays(fromDate,toDate);
  if(days<1 || days>366) throw new Error("مدة الإجازة غير صحيحة.");
  const actor=await getCompanyForStaff(staffAccountId); if(!actor) throw new Error("Company not found");
  await assertPayrollEditable(staffAccountId,fromDate.slice(0,7));
  if(toDate.slice(0,7)!==fromDate.slice(0,7)) await assertPayrollEditable(staffAccountId,toDate.slice(0,7));

  const existing=await db.select().from(staffRequests).where(eq(staffRequests.staffAccountId,staffAccountId));
  const overlap=existing.find(r =>
    ["إجازة","إجازة مرضية","إجازة طارئة"].includes(r.type) &&
    r.status!=="مرفوض" &&
    r.fromDate<=toDate &&
    r.toDate>=fromDate
  );
  if(overlap) throw new Error("يوجد طلب إجازة آخر متداخل مع هذه الفترة.");

  const balance=await ensureLeaveBalance(staffAccountId,Number(fromDate.slice(0,4)));
  if(!balance) throw new Error("تعذر قراءة رصيد الإجازات.");
  const kind=leaveKind(type);
  const available=kind==="annual" ? balance.annualDays-balance.annualUsed : kind==="sick" ? balance.sickDays-balance.sickUsed : balance.emergencyDays-balance.emergencyUsed;
  if(available<days) throw new Error("رصيد الإجازة غير كافٍ لهذه المدة.");
  return {days,available,kind};
}

export async function consumeLeaveBalance(staffAccountId:number, fromDate:string, toDate:string, kind:"annual"|"sick"|"emergency") {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const days=leaveDays(fromDate,toDate);
  if(days<1) throw new Error("مدة الإجازة غير صحيحة.");
  const year=Number(fromDate.slice(0,4));
  const balance=await ensureLeaveBalance(staffAccountId,year);
  if(!balance) throw new Error("تعذر قراءة رصيد الإجازات.");
  const now=new Date();
  if(kind==="annual"){
    if(balance.annualDays-balance.annualUsed<days) throw new Error("رصيد الإجازات السنوية غير كافٍ.");
    const changed=await db.update(leaveBalances).set({annualUsed:balance.annualUsed+days,updatedAt:now}).where(and(eq(leaveBalances.id,balance.id),eq(leaveBalances.annualUsed,balance.annualUsed)));
    if(!changed[0]?.affectedRows) throw new Error("تم تحديث رصيد الإجازات بالفعل. حاول مرة أخرى.");
  } else if(kind==="sick") {
    if(balance.sickDays-balance.sickUsed<days) throw new Error("رصيد الإجازات المرضية غير كافٍ.");
    const changed=await db.update(leaveBalances).set({sickUsed:balance.sickUsed+days,updatedAt:now}).where(and(eq(leaveBalances.id,balance.id),eq(leaveBalances.sickUsed,balance.sickUsed)));
    if(!changed[0]?.affectedRows) throw new Error("تم تحديث رصيد الإجازات بالفعل. حاول مرة أخرى.");
  } else {
    if(balance.emergencyDays-balance.emergencyUsed<days) throw new Error("رصيد الإجازات الطارئة غير كافٍ.");
    const changed=await db.update(leaveBalances).set({emergencyUsed:balance.emergencyUsed+days,updatedAt:now}).where(and(eq(leaveBalances.id,balance.id),eq(leaveBalances.emergencyUsed,balance.emergencyUsed)));
    if(!changed[0]?.affectedRows) throw new Error("تم تحديث رصيد الإجازات بالفعل. حاول مرة أخرى.");
  }
}

export async function reviewLeaveRequest(actorId:number,id:number,status:"مقبول"|"مرفوض") {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const requests=await listCompanyRequests(actorId);
  const existing=requests.find((r:any)=>r.id===id);
  if(!existing || existing.source!=="request") throw new Error("طلب الإجازة غير موجود.");
  if(existing.status!=="قيد المراجعة") throw new Error("هذا الطلب تمت معالجته بالفعل.");
  if(!["إجازة","إجازة مرضية","إجازة طارئة"].includes(existing.type)) throw new Error("نوع الطلب ليس إجازة.");
  await assertOperationalTarget(actorId,existing.staffAccountId);
  await assertPayrollEditable(actorId,existing.fromDate.slice(0,7),existing.staffAccountId);
  if(existing.toDate.slice(0,7)!==existing.fromDate.slice(0,7)) await assertPayrollEditable(actorId,existing.toDate.slice(0,7),existing.staffAccountId);

  const kind=leaveKind(existing.type as "إجازة"|"إجازة مرضية"|"إجازة طارئة");
  let consumed=false;
  if(status==="مقبول"){
    await validateLeaveRequest(existing.staffAccountId,existing.fromDate,existing.toDate,existing.type as "إجازة"|"إجازة مرضية"|"إجازة طارئة");
    await consumeLeaveBalance(existing.staffAccountId,existing.fromDate,existing.toDate,kind);
    consumed=true;
  }
  try {
    const row=await dbQueries.approveRequest(id,actorId,status);
    if(!row) throw new Error("تعذر تحديث طلب الإجازة.");
    if(status==="مقبول") {
      await syncMonthlyAttendance(actorId,existing.fromDate.slice(0,7));
      if(existing.toDate.slice(0,7)!==existing.fromDate.slice(0,7)) await syncMonthlyAttendance(actorId,existing.toDate.slice(0,7));
    }
    const m=await getCompanyForStaff(actorId);
    if(m) await writeAudit(actorId,m.companyId,"leave.request."+status,"request",String(id),{staffAccountId:existing.staffAccountId,type:existing.type,fromDate:existing.fromDate,toDate:existing.toDate,days:leaveDays(existing.fromDate,existing.toDate)});
    await createNotification(existing.staffAccountId,"request","تم تحديث طلب الإجازة","حالة طلب الإجازة أصبحت: "+status);
    return row;
  } catch(error) {
    if(consumed) {
      const balance=await ensureLeaveBalance(existing.staffAccountId,Number(existing.fromDate.slice(0,4)));
      if(kind==="annual") await db.update(leaveBalances).set({annualUsed:Math.max(0,balance.annualUsed-leaveDays(existing.fromDate,existing.toDate)),updatedAt:new Date()}).where(eq(leaveBalances.id,balance.id));
      if(kind==="sick") await db.update(leaveBalances).set({sickUsed:Math.max(0,balance.sickUsed-leaveDays(existing.fromDate,existing.toDate)),updatedAt:new Date()}).where(eq(leaveBalances.id,balance.id));
      if(kind==="emergency") await db.update(leaveBalances).set({emergencyUsed:Math.max(0,balance.emergencyUsed-leaveDays(existing.fromDate,existing.toDate)),updatedAt:new Date()}).where(eq(leaveBalances.id,balance.id));
    }
    throw error;
  }
}

export async function consumeAnnualLeave(staffAccountId:number, fromDate:string, toDate:string) {
  return consumeLeaveBalance(staffAccountId, fromDate, toDate, "annual");
}

export async function updateBranchForStaff(staffAccountId:number,input:{name:string;address:string;latitude:string;longitude:string;radiusMeters:number}) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(staffAccountId); if(!m || !["owner","hr","manager","supervisor"].includes(m.role)) throw new Error("غير مصرح");
  if(!m.branchId) throw new Error("الفرع غير مرتبط بالحساب");
  await db.update(branches).set({...input,updatedAt:new Date()}).where(and(eq(branches.id,m.branchId),eq(branches.companyId,m.companyId)));
  return getBranchForStaff(staffAccountId);
}

export async function listCompanyRequests(staffAccountId:number) {
  const db=await getDb(); if(!db) return [];
  const m=await getCompanyForStaff(staffAccountId); if(!m) return [];
  if (!["owner","manager","hr","supervisor"].includes(m.role)) throw new Error("غير مصرح");
  const members=await db.select().from(companyMembers).where(eq(companyMembers.companyId,m.companyId));
  const visibleMembers=m.role === "supervisor" ? members.filter(x=>["employee","supervisor"].includes(x.role)) : members;
  const ids=visibleMembers.map(x=>x.staffAccountId);
  if(!ids.length) return [];
  const staff=await db.select({id:staffAccounts.id,name:staffAccounts.name,employmentStartedOn:staffAccounts.employmentStartedOn,employmentEndedOn:staffAccounts.employmentEndedOn}).from(staffAccounts);
  const rows=await db.select().from(staffRequests).orderBy(desc(staffRequests.createdAt));
  const penalties=await db.select().from(salaryAdjustments).where(and(eq(salaryAdjustments.companyId,m.companyId),eq(salaryAdjustments.type,"penalty"))).orderBy(desc(salaryAdjustments.createdAt));
  const attendance=await db.select().from(attendanceRecords).orderBy(desc(attendanceRecords.date));
  const regular=rows.filter(r=>ids.includes(r.staffAccountId) && r.fromDate >= "2026-10-01" && r.toDate >= "2026-10-01").map(r=>({...r,source:"request",staffName:staff.find(s=>s.id===r.staffAccountId)?.name ?? "موظف",actionable:r.status==="قيد المراجعة"}));
  const exceptions:any[]=[];
  for(const r of attendance.filter(a=>ids.includes(a.staffAccountId) && a.date >= "2026-10-01" && isEmploymentDate(staff.find(s=>s.id===a.staffAccountId) || {},a.date))){
    const name=staff.find(s=>s.id===r.staffAccountId)?.name ?? "موظف";
    if(Number(r.lateMinutes||0)>0 || (r.note||"").includes("تم إلغاء التأخير")) {
      const status = (r.note||"").includes("تم اعتماد التأخير") ? "مقبول" : (r.note||"").includes("تم إلغاء التأخير") ? "مرفوض" : "قيد المراجعة";
      if(status === "قيد المراجعة") {
        exceptions.push({id:-1000000-r.id,source:"attendance",exceptionKind:"late",staffAccountId:r.staffAccountId,staffName:name,type:"تأخير",fromDate:r.date,toDate:r.date,reason:"تأخير "+r.lateMinutes+" دقيقة",status,createdAt:r.createdAt,attendanceId:r.id,actionable:true});
      }
    }
    if((r.note||"").includes("انصراف مبكر:") || (r.note||"").includes("تم إلغاء الانصراف المبكر")) {
      const status = (r.note||"").includes("تم اعتماد الانصراف المبكر") ? "مقبول" : (r.note||"").includes("تم إلغاء الانصراف المبكر") ? "مرفوض" : "قيد المراجعة";
      if(status === "قيد المراجعة") {
        exceptions.push({id:-2000000-r.id,source:"attendance",exceptionKind:"early",staffAccountId:r.staffAccountId,staffName:name,type:"انصراف مبكر",fromDate:r.date,toDate:r.date,reason:((r.note||"").match(/انصراف مبكر:\s*[^·]+/)||[])[0] ?? "انصراف مبكر",status,createdAt:r.createdAt,attendanceId:r.id,actionable:true});
      }
    }
    if(r.status==="غياب" || (r.note||"").includes("تم إلغاء الغياب") || (r.note||"").includes("تم اعتماد الغياب")) {
      const status = (r.note||"").includes("تم اعتماد الغياب") ? "مقبول" : (r.note||"").includes("تم إلغاء الغياب") ? "مرفوض" : "قيد المراجعة";
      if(status === "قيد المراجعة") {
        exceptions.push({id:-4000000-r.id,source:"attendance",exceptionKind:"absence",staffAccountId:r.staffAccountId,staffName:name,type:"غياب",fromDate:r.date,toDate:r.date,reason:"غياب — لا يوجد تسجيل حضور",status,createdAt:r.createdAt,attendanceId:r.id,actionable:true});
      }
    }
  }
  const penaltyRows=penalties.filter(p=>ids.includes(p.staffAccountId) && p.month >= "2026-10").map(p=>({...p,id:-3000000-p.id,source:"penalty",adjustmentId:p.id,staffName:staff.find(s=>s.id===p.staffAccountId)?.name ?? "موظف",fromDate:p.month+"-01",toDate:p.month+"-01",type:"جزاء",reason:p.title+(p.note?" · "+p.note:"")+" · "+p.amount.toLocaleString()+" جنيه",status:"مخصوم",actionable:true}));
  return [...regular,...exceptions,...penaltyRows].sort((a,b)=>new Date(b.createdAt).getTime()-new Date(a.createdAt).getTime());
}

export async function reviewAttendanceException(actorId:number,input:{staffAccountId:number;date:string;kind:"late"|"early"|"absence";action:"approve"|"cancel"}) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId);
  if(!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  await assertOperationalTarget(actorId,input.staffAccountId);
  await assertPayrollEditable(actorId,input.date.slice(0,7),input.staffAccountId);
  const row=(await db.select().from(attendanceRecords).where(and(eq(attendanceRecords.staffAccountId,input.staffAccountId),eq(attendanceRecords.date,input.date))).limit(1))[0];
  if(!row) throw new Error("سجل الحضور غير موجود.");
  if(input.kind==="late" && Number(row.lateMinutes||0)<=0) throw new Error("لا يوجد تأخير على هذا اليوم.");
  if(input.kind==="early" && !(row.note||"").includes("انصراف مبكر:")) throw new Error("لا يوجد انصراف مبكر مسجل على هذا اليوم.");
  if(input.kind==="absence" && row.status!=="غياب") throw new Error("لا يوجد غياب على هذا اليوم.");
  const approvedMarker = "تم اعتماد "+(input.kind==="late"?"التأخير":input.kind==="early"?"الانصراف المبكر":"الغياب");
  const cancelledMarker = "تم إلغاء "+(input.kind==="late"?"التأخير":input.kind==="early"?"الانصراف المبكر":"الغياب");
  const noteText = row.note || "";
  if(input.action==="approve" && noteText.includes(approvedMarker)) throw new Error("تم اعتماد هذه المخالفة بالفعل.");
  if(input.action==="cancel" && noteText.includes(cancelledMarker)) throw new Error("تم إلغاء هذه المخالفة بالفعل.");
  if(input.action==="approve" && noteText.includes(cancelledMarker)) throw new Error("تم إلغاء هذه المخالفة بالفعل ولا يمكن اعتمادها مرة أخرى.");
  // Reversing an approved attendance deduction is allowed only before payroll approval; assertPayrollEditable above enforces the lock.
  let nextNote=noteText.split(/\s*·\s*/).filter(part=>part.trim()!==approvedMarker && part.trim()!==cancelledMarker).join(" · ").trim();
  if(input.action==="cancel"){
    if(input.kind==="late") row.lateMinutes=0;
    if(input.kind==="absence") row.status="مستثنى";
    if(input.kind==="early") nextNote=nextNote.replace(/انصراف مبكر:\s*\d+\s*دقيقة/g,"").trim();
    nextNote=(nextNote?nextNote+" · ":"")+"تم إلغاء "+(input.kind==="late"?"التأخير":input.kind==="early"?"الانصراف المبكر":"الغياب");
  }
  if(input.action==="approve"){
    nextNote=(nextNote?nextNote+" · ":"")+"تم اعتماد "+(input.kind==="late"?"التأخير":input.kind==="early"?"الانصراف المبكر":"الغياب");
  }
  await db.update(attendanceRecords).set({lateMinutes:row.lateMinutes,status:row.status,note:nextNote,updatedAt:new Date()}).where(eq(attendanceRecords.id,row.id));
  await writeAudit(actorId,m.companyId,"attendance.exception."+input.action,"attendance",String(row.id),input);
  await createNotification(input.staffAccountId,"attendance",input.action==="approve"?"تم اعتماد مخالفة الحضور":"تم إلغاء مخالفة الحضور","تم "+(input.action==="approve"?"اعتماد":"إلغاء")+" "+(input.kind==="late"?"التأخير":input.kind==="early"?"الانصراف المبكر":"الغياب")+" ليوم "+input.date+".");
  return (await db.select().from(attendanceRecords).where(eq(attendanceRecords.id,row.id)).limit(1))[0];
}

export async function listAttendancePenaltyRequests(staffAccountId:number, month?:string) {
  const db=await getDb(); if(!db) return [];
  const m=await getCompanyForStaff(staffAccountId); if(!m || !["owner","manager"].includes(m.role)) return [];
  const staff=await db.select({id:staffAccounts.id,name:staffAccounts.name,employmentStartedOn:staffAccounts.employmentStartedOn,employmentEndedOn:staffAccounts.employmentEndedOn}).from(staffAccounts).innerJoin(companyMembers,eq(companyMembers.staffAccountId,staffAccounts.id)).where(eq(companyMembers.companyId,m.companyId));
  const names=new Map(staff.map(x=>[x.id,x.name]));
  const ids=staff.map(member=>member.id);
  if(!ids.length) return [];
  const rows=await db.select().from(attendanceRecords).where(and(inArray(attendanceRecords.staffAccountId,ids),month ? sql`LEFT(${attendanceRecords.date}, 7) = ${month}` : undefined)).orderBy(desc(attendanceRecords.date));
  return rows.filter(r=>names.has(r.staffAccountId) && isEmploymentDate(staff.find(s=>s.id===r.staffAccountId) || {},r.date)).flatMap(r=>{
    const note=String(r.note||"");
    const latePending=Number(r.lateMinutes||0)>=PAYROLL_RULES.lateQuarterDayMinutes && !note.includes("تم اعتماد التأخير") && !note.includes("تم إلغاء التأخير");
    const lateApproved=Number(r.lateMinutes||0)>=PAYROLL_RULES.lateQuarterDayMinutes && note.includes("تم اعتماد التأخير") && !note.includes("تم إلغاء التأخير");
    const earlyPending=note.includes("انصراف مبكر:") && !note.includes("تم اعتماد الانصراف المبكر") && !note.includes("تم إلغاء الانصراف المبكر");
    const earlyApproved=note.includes("انصراف مبكر:") && note.includes("تم اعتماد الانصراف المبكر") && !note.includes("تم إلغاء الانصراف المبكر");
    const absencePending=r.status==="غياب" && !note.includes("تم اعتماد الغياب") && !note.includes("تم إلغاء الغياب");
    const absenceApproved=r.status==="غياب" && note.includes("تم اعتماد الغياب") && !note.includes("تم إلغاء الغياب");
    const out=[];
    if(latePending || lateApproved) out.push({id:"late-"+r.id,staffAccountId:r.staffAccountId,staffName:names.get(r.staffAccountId)??"موظف",fromDate:r.date,exceptionKind:"late",minutes:Number(r.lateMinutes||0),title:"تأخير",status:lateApproved?"معتمد":"قيد المراجعة"});
    if(earlyPending || earlyApproved) out.push({id:"early-"+r.id,staffAccountId:r.staffAccountId,staffName:names.get(r.staffAccountId)??"موظف",fromDate:r.date,exceptionKind:"early",minutes:0,title:"انصراف مبكر",status:earlyApproved?"معتمد":"قيد المراجعة"});
    if(absencePending || absenceApproved) out.push({id:"absence-"+r.id,staffAccountId:r.staffAccountId,staffName:names.get(r.staffAccountId)??"موظف",fromDate:r.date,exceptionKind:"absence",minutes:0,title:"غياب",status:absenceApproved?"معتمد":"قيد المراجعة"});
    return out;
  });
}

export async function listAuditLogs(staffAccountId:number, limit=100) {
  const db=await getDb(); if(!db) return [];
  const m=await getCompanyForStaff(staffAccountId); if(!m) return [];
  if (!["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  // Return the actor name with each event so the audit center is useful to
  // managers without exposing unrelated company records.
  const rows = await db.select({
    id: auditLogs.id,
    companyId: auditLogs.companyId,
    staffAccountId: auditLogs.staffAccountId,
    staffName: staffAccounts.name,
    action: auditLogs.action,
    entity: auditLogs.entity,
    entityId: auditLogs.entityId,
    metadata: auditLogs.metadata,
    createdAt: auditLogs.createdAt,
  })
    .from(auditLogs)
    .leftJoin(staffAccounts, eq(auditLogs.staffAccountId, staffAccounts.id))
    .where(eq(auditLogs.companyId,m.companyId))
    .orderBy(desc(auditLogs.createdAt))
    .limit(Math.min(Math.max(limit,1),250));
  return rows.map(row => ({...row,metadata:redactStoredAuditMetadata(row.metadata)}));
}

export async function getEmployeeSelfService(staffAccountId:number, month:string) {
  const db=await getDb(); if(!db) return null;
  const m=await getCompanyForStaff(staffAccountId); if(!m) return null;
  const membership=await getMembership(staffAccountId); if(!membership || membership.companyId!==m.companyId) return null;
  const staff=(await db.select().from(staffAccounts).where(eq(staffAccounts.id,staffAccountId)).limit(1))[0];
  if(!staff) return null;
  const attendance=await db.select().from(attendanceRecords).where(eq(attendanceRecords.staffAccountId,staffAccountId)).orderBy(desc(attendanceRecords.date));
  const requests=await db.select().from(staffRequests).where(eq(staffRequests.staffAccountId,staffAccountId)).orderBy(desc(staffRequests.createdAt));
  const payroll=(await db.select().from(payrollRecords).where(and(eq(payrollRecords.companyId,m.companyId),eq(payrollRecords.staffAccountId,staffAccountId),eq(payrollRecords.month,month))).limit(1))[0] ?? null;

  const cairoToday = employeePayrollCutoff(staff);
  const isCurrentMonth = month === todayKey().slice(0, 7);
  const schedules = await db.select().from(weeklySchedules).where(eq(weeklySchedules.staffAccountId,staffAccountId));
  // Historical schedules retain their meaning even if a template is now inactive.
  const shifts = await db.select().from(shiftTemplates);
  const shiftById = new Map(shifts.map(shift => [String(shift.id), shift]));
  const restDates = schedules
    .filter(row => shiftById.get(String(row.shiftTemplateId))?.kind === "weekly_off")
    .map(row => payrollDateKey(row.scheduleDate));
  const unpaidLeaveShiftIds = new Set(shifts
    .filter(shift => isUnpaidLeaveTemplate(shift))
    .map(shift => String(shift.id)));
  const unpaidLeaveDates = [...new Set(schedules
    .filter(row => unpaidLeaveShiftIds.has(String(row.shiftTemplateId)))
    .map(row => payrollDateKey(row.scheduleDate))
    .filter(date => date.startsWith(month)))];
  const unpaidLeaveDateSet = new Set(unpaidLeaveDates);
  console.info("[payroll-unpaid-leave-check]", JSON.stringify({
    staffAccountId,
    month,
    schedules: schedules.filter(row => String(row.staffAccountId) === String(staffAccountId) && payrollDateKey(row.scheduleDate).startsWith(month))
      .map(row => ({ date: payrollDateKey(row.scheduleDate), shiftTemplateId: String(row.shiftTemplateId), kind: shiftById.get(String(row.shiftTemplateId))?.kind ?? null, name: shiftById.get(String(row.shiftTemplateId))?.name ?? null })),
    unpaidLeaveDates,
  }));
  const accrualAttendance = attendance
    .filter(row => !unpaidLeaveDateSet.has(payrollDateKey(row.date)))
    .map(row => ({...row,date:payrollDateKey(row.date)}));
  const accrual = calculateAttendanceAccrual(
    Number(staff.baseSalary), month, accrualAttendance, restDates, cairoToday,
    approvedLeaveDates(requests), staff.employmentStartedOn, unpaidLeaveDates,
  );
  const isOwner = m.role === "owner";
  const earnedBaseSalaryToDate = isOwner ? Math.max(0, Number(staff.baseSalary) || 0) : accrual.earnedBaseSalary - accrual.restOvertimeValue;
  const workedDaysToDate = accrual.workedDays;
  const paidRestDaysToDate = accrual.paidRestDays;

  const currentRecords = attendance.filter(row => row.date.startsWith(`${month}-`) && row.date <= cairoToday && isEmploymentDate(staff,row.date));
  const permissionDates = new Set((await db.select().from(staffRequests).where(and(
    eq(staffRequests.staffAccountId,staffAccountId), eq(staffRequests.type,"إذن"), eq(staffRequests.status,"مقبول")
  ))).map(row => row.fromDate));
  const penalties = isOwner ? { absenceDeduction: 0, lateDeduction: 0 } : calculateAttendancePenalties(Number(staff.baseSalary), currentRecords.map(row => ({...row,
    note: permissionDates.has(row.date) ? `${row.note || ""} بإذن` : row.note,
  })), accrual.unpaidAbsenceDays, [...restDates,...approvedLeaveDates(requests)], unpaidLeaveDates);
  const overtime = (await db.select().from(staffRequests).where(and(
    eq(staffRequests.staffAccountId,staffAccountId), eq(staffRequests.type,"أوفر تايم"), eq(staffRequests.status,"مقبول")
  ))).filter(row => row.fromDate.startsWith(`${month}-`) && row.fromDate <= cairoToday && isEmploymentDate(staff,row.fromDate))
    .reduce((sum,row) => sum + Math.max(0,Number(row.hours) || 0),0) * Number(staff.baseSalary) / 30 / 9 + accrual.restOvertimeValue;
  const earlyMinutes = currentRecords.reduce((total,record) => {
    if (!record.checkOut || !String(record.note || "").includes("تم اعتماد الانصراف المبكر")) return total;
    const schedule = schedules.find(row => row.scheduleDate === record.date);
    const shift = shifts.find(row => row.id === schedule?.shiftTemplateId);
    if (shift?.kind === "weekly_off" || shift?.kind === "unpaid_leave") return total;
    const start = shift?.startTime ?? staff.shiftStart;
    const end = shift?.endTime ?? staff.shiftEnd;
    const overnight = Boolean(shift?.crossesMidnight) || minutesOf(end) < minutesOf(start);
    let checkout = minutesOf(record.checkOut);
    if (overnight && checkout < minutesOf(start)) checkout += 1440;
    return total + Math.max(0,minutesOf(end)+(overnight ? 1440 : 0)-checkout);
  },0);
  const earlyDeduction = isOwner ? 0 : Math.round(Number(staff.baseSalary)/30/9*earlyMinutes/60);
  const adjustments = await db.select().from(salaryAdjustments).where(and(
    eq(salaryAdjustments.companyId,m.companyId),eq(salaryAdjustments.staffAccountId,staffAccountId),eq(salaryAdjustments.month,month)
  ));
  const allowances = adjustments.filter(row => row.type === "allowance").reduce((sum,row)=>sum+row.amount,0);
  const bonuses = adjustments.filter(row => ["bonus","incentive"].includes(row.type)).reduce((sum,row)=>sum+row.amount,0);
  const otherDeductions = adjustments.filter(row => ["penalty","deduction"].includes(row.type)).reduce((sum,row)=>sum+row.amount,0);
  const advances = (await db.select().from(salaryAdvances).where(and(
    eq(salaryAdvances.companyId,m.companyId),eq(salaryAdvances.staffAccountId,staffAccountId),eq(salaryAdvances.status,"active")
  ))).filter(row => row.startMonth <= month && row.remainingAmount > 0)
    .reduce((sum,row)=>sum+Math.min(row.installmentAmount,row.remainingAmount),0);
  const grossSalary = earnedBaseSalaryToDate + allowances + bonuses + Math.round(overtime);
  const egypt = calculateEgyptPayroll({monthlyGross:grossSalary,insuranceWage:earnedBaseSalaryToDate,monthlyOtherDeductions:0});
  const livePayroll = {...payroll, ...penalties, baseSalary:earnedBaseSalaryToDate, allowances, bonuses, otherDeductions, advances, earlyDeduction,
    overtime:Math.round(overtime), grossSalary, employeeSocialInsurance:egypt.employeeSocialInsurance, employeeIncomeTax:egypt.employeeIncomeTax,
    netSalary:Math.max(0,egypt.net-penalties.absenceDeduction-penalties.lateDeduction-earlyDeduction-otherDeductions-advances)};

  const balance=await ensureLeaveBalance(staffAccountId,Number(month.slice(0,4)));
  const { passwordHash: _passwordHash, ...safeStaff } = staff;
  return { staff:safeStaff, attendance: attendance.filter(row=>isEmploymentDate(staff,row.date)).slice(0,90), requests, payroll, leaveBalance: balance, livePayroll, earnedBaseSalaryToDate, workedDaysToDate, paidRestDaysToDate, isCurrentMonth };
}

export function toCsv(rows: Array<Record<string, unknown>>) {
  if(!rows.length) return "";
  const headers=Object.keys(rows[0]);
  const escape=(value:unknown)=>`"${String(value??"").replace(/"/g,'""')}"`;
  return [headers.map(escape).join(","),...rows.map(row=>headers.map(h=>escape(row[h])).join(","))].join("\r\n");
}


async function ensureDefaultPenaltyPolicies(staffAccountId:number, companyId:number) {
  const db=await getDb(); if(!db) return;
  const defaults=[
    ["تأخير 15 دقيقة فأكثر وحتى أقل من 30 دقيقة","حضور وانصراف","days",0.25,"فترة السماح من 1 إلى 14 دقيقة بدون خصم؛ من 15 إلى 29 دقيقة خصم ربع يوم"],
    ["تأخير 30 دقيقة فأكثر وحتى أقل من ساعة","حضور وانصراف","days",0.5,"من 30 إلى 59 دقيقة خصم نصف يوم"],
    ["تأخير ساعة فأكثر","حضور وانصراف","days",1,"من 60 دقيقة فأكثر خصم يوم كامل"],
    ["غياب بدون إذن","حضور وانصراف","days",3,"إجمالي خصم الغياب بدون إذن ثلاثة أيام"],
    ["غياب بإذن","حضور وانصراف","days",1,"إجمالي خصم الغياب بإذن يوم واحد"],
    ["انصراف مبكر","حضور وانصراف","hours",1,"يحسب حسب مدة الانصراف المبكر"],
    ["تكرار المخالفة بعد المرة الثالثة","حضور وانصراف","percentage",100,"يتضاعف الجزاء من المخالفة الرابعة وفق اللائحة"],
    ["أوفر تايم معتمد","وقت إضافي","percentage",100,"ساعة الأوفر تايم تحسب بسعر الساعة العادية بدون مضاعفة"],
  ] as const;
  const rows=await db.execute(sql`SELECT title FROM penalty_policies WHERE companyId = ${companyId}`);
  const existingTitles=new Set(((rows as any)[0] ?? []).map((row:any)=>String(row.title)));
  for(const item of defaults) {
    if(existingTitles.has(item[0])) {
      // Keep the company's existing policy row and ID, but synchronize the official rules.
      await db.execute(sql`UPDATE penalty_policies SET category=${item[1]}, deductionType=${item[2]}, deductionValue=${item[3]}, note=${item[4]}, active=TRUE WHERE companyId=${companyId} AND title=${item[0]}`);
    } else {
      await db.execute(sql`INSERT INTO penalty_policies (companyId,title,category,deductionType,deductionValue,note,active,createdBy)
        VALUES (${companyId},${item[0]},${item[1]},${item[2]},${item[3]},${item[4]},TRUE,${staffAccountId})`);
    }
  }
}
export async function listPenaltyPolicies(staffAccountId: number) {
  const db = await getDb(); if (!db) return [];
  const m = await getCompanyForStaff(staffAccountId);
  if (!m || !["owner","manager","hr"].includes(m.role)) throw new Error("غير مصرح");
  await ensureDefaultPenaltyPolicies(staffAccountId,m.companyId);
  return db.execute(sql`SELECT id, companyId, title, category, deductionType, deductionValue, note, active, createdBy, createdAt, updatedAt FROM penalty_policies WHERE companyId = ${m.companyId} ORDER BY active DESC, id DESC`).then((rows:any) => rows[0] ?? []);
}

export async function createPenaltyPolicy(staffAccountId: number, input: { title: string; category: string; deductionType: "fixed"|"percentage"|"days"|"hours"; deductionValue: number; note?: string }) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId);
  if (!m || !["owner","manager","hr"].includes(m.role)) throw new Error("غير مصرح");
  if (!input.title.trim()) throw new Error("اسم المخالفة مطلوب.");
  if (!Number.isFinite(input.deductionValue) || input.deductionValue <= 0) throw new Error("قيمة الخصم يجب أن تكون أكبر من صفر.");
  const result = await db.execute(sql`INSERT INTO penalty_policies (companyId,title,category,deductionType,deductionValue,note,active,createdBy) VALUES (${m.companyId},${input.title.trim()},${input.category.trim() || "أخرى"},${input.deductionType},${Number(input.deductionValue)},${input.note?.trim() || null},TRUE,${staffAccountId})`);
  const id = Number((result as any)[0]?.insertId);
  await writeAudit(staffAccountId,m.companyId,"penalty_policy.created","penalty_policy",String(id),input);
  return id;
}

export async function togglePenaltyPolicy(staffAccountId: number, id: number, active: boolean) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const m = await getCompanyForStaff(staffAccountId);
  if (!m || !["owner","manager","hr"].includes(m.role)) throw new Error("غير مصرح");
  await db.execute(sql`UPDATE penalty_policies SET active=${active} WHERE id=${id} AND companyId=${m.companyId}`);
  await writeAudit(staffAccountId,m.companyId,"penalty_policy.toggled","penalty_policy",String(id),{active});
  return true;
}

export async function listCompanySalaryAdjustments(staffAccountId:number, month?:string) {
  await ensureSalaryAdjustmentDaysColumn();
  const db=await getDb(); if(!db) return [];
  const m=await getCompanyForStaff(staffAccountId); if(!m) return [];
  if (!["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  return month ? db.select().from(salaryAdjustments).where(and(eq(salaryAdjustments.companyId,m.companyId),eq(salaryAdjustments.month,month))).orderBy(desc(salaryAdjustments.createdAt))
    : db.select().from(salaryAdjustments).where(eq(salaryAdjustments.companyId,m.companyId)).orderBy(desc(salaryAdjustments.createdAt));
}
export function calculateDayBasedDeduction(baseSalary:number, deductionDays:number):number {
  if (!Number.isFinite(baseSalary) || baseSalary < 0) throw new Error("المرتب الأساسي غير صحيح.");
  if (![0.25,0.5,1,2,3].includes(deductionDays)) throw new Error("اختار ربع يوم أو نصف يوم أو يوم أو يومين أو 3 أيام.");
  return Math.round((baseSalary / 30) * deductionDays);
}

export async function createSalaryAdjustment(actorId:number,input:{staffAccountId:number;month:string;type:"allowance"|"bonus"|"incentive"|"penalty"|"deduction";title:string;amount?:number;deductionDays?:0.25|0.5|1|2|3;note?:string}) {
  await ensureSalaryAdjustmentDaysColumn();
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId); if(!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  if (!/^\d{4}-\d{2}$/.test(input.month)) throw new Error("صيغة الشهر غير صحيحة. استخدم YYYY-MM.");
  await assertOperationalTarget(actorId,input.staffAccountId);
  await assertPayrollEditable(actorId,input.month,input.staffAccountId);
  const isDeduction=input.type==="penalty" || input.type==="deduction";
  let amount:number;
  let deductionDays:string|null=null;
  if(isDeduction) {
    if(input.deductionDays===undefined) throw new Error("اختار عدد أيام الخصم.");
    const employee=await getStaffAccountById(input.staffAccountId);
    if(!employee) throw new Error("الموظف غير موجود.");
    amount=calculateDayBasedDeduction(Number(employee.baseSalary)||0,input.deductionDays);
    if(amount<=0) throw new Error("قيمة الخصم المحسوبة يجب أن تكون أكبر من صفر.");
    deductionDays=String(input.deductionDays);
  } else {
    if(input.deductionDays!==undefined) throw new Error("اختيار أيام الخصم متاح للجزاءات والخصومات فقط.");
    if(!Number.isFinite(input.amount) || Number(input.amount)<=0) throw new Error("قيمة الإضافة يجب أن تكون أكبر من صفر.");
    amount=Number(input.amount);
  }
  const values={staffAccountId:input.staffAccountId,month:input.month,type:input.type,title:input.title,amount,deductionDays,note:input.note,companyId:m.companyId,createdBy:actorId};
  const result=await db.insert(salaryAdjustments).values(values);
  await writeAudit(actorId,m.companyId,"salary_adjustment.created","salary_adjustment",String(result[0].insertId),{...values,amount});
  await createNotification(input.staffAccountId,"payroll","إضافة جديدة على راتبك",input.title+": "+amount.toLocaleString()+" جنيه.");
  return (await db.select().from(salaryAdjustments).where(eq(salaryAdjustments.id,Number(result[0].insertId))).limit(1))[0];
}
export async function createSalaryAdvance(actorId:number,input:{staffAccountId:number;amount:number;installmentAmount:number;startMonth:string;note?:string}) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId); if(!m || !["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  await assertOperationalTarget(actorId,input.staffAccountId);
  if(!/^\d{4}-\d{2}$/.test(input.startMonth)) throw new Error("صيغة شهر بدء السلفة غير صحيحة. استخدم YYYY-MM.");
  await assertPayrollEditable(actorId,input.startMonth,input.staffAccountId);
  if(input.amount<=0 || input.installmentAmount<=0) throw new Error("قيمة السلفة والقسط يجب أن تكون أكبر من صفر.");
  if(input.installmentAmount>input.amount) throw new Error("قيمة القسط لا يمكن أن تتجاوز قيمة السلفة.");
  const result=await db.insert(salaryAdvances).values({...input,remainingAmount:input.amount,companyId:m.companyId,createdBy:actorId});
  await writeAudit(actorId,m.companyId,"salary_advance.created","salary_advance",String(result[0].insertId),input);
  await createNotification(input.staffAccountId,"payroll","تم تسجيل سلفة جديدة","قيمة السلفة "+input.amount.toLocaleString()+" جنيه.");
  return (await db.select().from(salaryAdvances).where(eq(salaryAdvances.id,Number(result[0].insertId))).limit(1))[0];
}
export async function listCompanyAdvances(actorId:number, targetStaffAccountId?:number) {
  const db=await getDb(); if(!db) return [];
  const m=await getCompanyForStaff(actorId); if(!m) return [];
  if (!["owner","manager"].includes(m.role)) throw new Error("غير مصرح");
  if (targetStaffAccountId !== undefined) await assertOperationalTarget(actorId,targetStaffAccountId);
  const conditions = [eq(salaryAdvances.companyId,m.companyId)];
  if (targetStaffAccountId !== undefined) conditions.push(eq(salaryAdvances.staffAccountId,targetStaffAccountId));
  return db.select().from(salaryAdvances).where(and(...conditions)).orderBy(desc(salaryAdvances.createdAt));
}
export async function listEmployeeDocuments(actorId:number,targetId:number) {
  const actor=await getCompanyForStaff(actorId);
  if(!actor || !["owner","manager","hr"].includes(actor.role)) throw new Error("غير مصرح");
  await assertOperationalTarget(actorId,targetId);
  const db=await getDb(); if(!db) throw new Error("Database not available");
  return db.select().from(employeeDocuments).where(eq(employeeDocuments.staffAccountId,targetId)).orderBy(desc(employeeDocuments.createdAt));
}

export async function createEmployeeDocument(actorId:number,input:{staffAccountId:number;type:string;title:string;documentNumber?:string;expiryDate?:string;note?:string}) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId);
  if(!m || !["owner","manager","hr"].includes(m.role)) throw new Error("غير مصرح");
  await assertOperationalTarget(actorId,input.staffAccountId);
  const result=await db.insert(employeeDocuments).values({...input,companyId:m.companyId,createdBy:actorId,status:"active"});
  await writeAudit(actorId,m.companyId,"employee_document.created","employee_document",String(result[0].insertId),input);
  return (await db.select().from(employeeDocuments).where(eq(employeeDocuments.id,Number(result[0].insertId))).limit(1))[0];
}

export async function deleteEmployeeDocument(actorId:number,documentId:number) {
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const m=await getCompanyForStaff(actorId); if(!m || !["owner","manager","hr"].includes(m.role)) throw new Error("غير مصرح");
  const row=(await db.select().from(employeeDocuments).where(eq(employeeDocuments.id,documentId)).limit(1))[0];
  if(!row || row.companyId!==m.companyId) throw new Error("المستند غير موجود.");
  await assertOperationalTarget(actorId,row.staffAccountId);
  await db.delete(employeeDocuments).where(eq(employeeDocuments.id,documentId));
  await writeAudit(actorId,m.companyId,"employee_document.deleted","employee_document",String(documentId),{staffAccountId:row.staffAccountId,title:row.title});
  return {success:true};
}

export async function listEmployee360(actorId:number,targetId:number) {
  const actor = await getCompanyForStaff(actorId);
  if (!actor || !["owner","manager","hr"].includes(actor.role)) throw new Error("غير مصرح");
  await assertOperationalTarget(actorId,targetId);
  const db=await getDb(); if(!db) throw new Error("Database not available");
  const staff=await getStaffAccountById(targetId);
  if(!staff) throw new Error("الموظف غير موجود");

  const safe = async <T>(query: Promise<T>, fallback: T): Promise<T> => {
    try { return await query; } catch { return fallback; }
  };

  const attendance = await safe(
    db.select().from(attendanceRecords).where(eq(attendanceRecords.staffAccountId,targetId)).orderBy(desc(attendanceRecords.date)),
    []
  );
  const requests = await safe(
    db.select().from(staffRequests).where(eq(staffRequests.staffAccountId,targetId)).orderBy(desc(staffRequests.createdAt)),
    []
  );
  const adjustments = await safe(
    db.select().from(salaryAdjustments).where(eq(salaryAdjustments.staffAccountId,targetId)).orderBy(desc(salaryAdjustments.createdAt)),
    []
  );
  const advances = await safe(
    db.select().from(salaryAdvances).where(eq(salaryAdvances.staffAccountId,targetId)).orderBy(desc(salaryAdvances.createdAt)),
    []
  );
  const documents = await safe(
    db.select().from(employeeDocuments).where(eq(employeeDocuments.staffAccountId,targetId)).orderBy(desc(employeeDocuments.createdAt)),
    []
  );

  const schedules = await safe(
    db.select().from(weeklySchedules).where(eq(weeklySchedules.staffAccountId,targetId)).orderBy(desc(weeklySchedules.scheduleDate)),
    []
  );
  const shifts = await safe(
    db.select().from(shiftTemplates).where(eq(shiftTemplates.active,true)),
    []
  );
  const employeeSchedules = schedules.map(row => ({
    ...row,
    shift: shifts.find(item => item.id === row.shiftTemplateId) ?? null,
  }));

  const m=await getCompanyForStaff(actorId);
  const permissions = await getEffectivePermissions(actorId);
  const payroll = m && permissions["payroll.view"] ? await safe(
    db.select().from(payrollRecords)
      .where(and(eq(payrollRecords.companyId,m.companyId),eq(payrollRecords.staffAccountId,targetId)))
      .orderBy(desc(payrollRecords.month)),
    []
  ) : [];

  // Keep sensitive Employee 360 sections behind their explicit permissions.
  // The UI receives empty arrays when a section is not authorized.
  const companyAdjustments = m && permissions["payroll.view"] ? await safe(
    db.select().from(salaryAdjustments)
      .where(and(eq(salaryAdjustments.companyId,m.companyId),eq(salaryAdjustments.staffAccountId,targetId)))
      .orderBy(desc(salaryAdjustments.createdAt)),
    []
  ) : [];
  const companyAdvances = m && permissions["advances.manage"] ? await safe(
    db.select().from(salaryAdvances)
      .where(and(eq(salaryAdvances.companyId,m.companyId),eq(salaryAdvances.staffAccountId,targetId)))
      .orderBy(desc(salaryAdvances.createdAt)),
    []
  ) : [];
  const companyDocuments = m && permissions["documents.view"] ? await safe(
    db.select().from(employeeDocuments)
      .where(and(eq(employeeDocuments.companyId,m.companyId),eq(employeeDocuments.staffAccountId,targetId)))
      .orderBy(desc(employeeDocuments.createdAt)),
    []
  ) : [];

  const companyAudit = m && permissions["audit.view"] ? await safe(
    db.select().from(auditLogs)
      .where(eq(auditLogs.companyId,m.companyId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(250),
    []
  ) : [];

  const employeeAudit = companyAudit.filter((log:any) => {
    if (String(log.entityId ?? "") === String(targetId)) return true;
    const metadata = String(log.metadata ?? "");
    return metadata.includes(`"staffAccountId":${targetId}`) || metadata.includes(`"staffAccountId": ${targetId}`);
  });

  const { passwordHash: _passwordHash, ...safeStaff } = staff;
  return {staff:safeStaff,attendance:attendance.filter(row=>isEmploymentDate(staff,row.date)),requests,adjustments:companyAdjustments,advances:companyAdvances,documents:companyDocuments,payroll,schedules:employeeSchedules,audit:employeeAudit.map(log => ({...log,metadata:redactStoredAuditMetadata(log.metadata)}))};
}
