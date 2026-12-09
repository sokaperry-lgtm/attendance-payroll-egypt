import { normalizeCalendarDate } from "../lib/date-input";
import { isCalendarDate } from "../lib/payroll";
import { z } from "zod";
import { parse as parseCookieHeader } from "cookie";
import { getSessionCookieOptions } from "./_core/cookies";
import { INTERNAL_SESSION_COOKIE } from "../shared/const";
import { companyAdminProcedure, payrollAdminProcedure, managerProcedure, supervisorProcedure, publicProcedure, router, staffProcedure, sessionStaffProcedure, hrProcedure, payrollProcedure, reportsProcedure } from "./_core/trpc";
import * as enterprise from "./enterprise";
import * as db from "./db";
import * as staffArchive from "./staff-archive";

function previousCalendarDate(date: string) {
  const d = new Date(date + "T12:00:00");
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

function timeMinutes(value: string) {
  const match = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value);
  if (!match) throw new Error("صيغة الوقت غير صحيحة.");
  const [h,m]=value.split(":").map(Number);
  return h*60+m;
}
function cairoToday() {
  return new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
}
function cairoClock() {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone:"Africa/Cairo", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(part => [part.type,part.value]));
  return {date:`${p.year}-${p.month}-${p.day}`,time:`${p.hour}:${p.minute}`};
}
function gpsDistanceMeters(lat1:number, lon1:number, lat2:number, lon2:number) {
  const earthRadius = 6371000;
  const toRad = (value:number) => value * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}
const gpsCoordinate = z.number().finite();

const loginInput = z.object({ phone: z.string().min(3).max(32), password: z.string().min(4).max(120) });
const staffView = async (staff: Awaited<ReturnType<typeof db.getStaffAccountById>> | null) => {
  if (!staff) return null;
  const membershipRole = (await enterprise.getMembership(staff.id))?.role;
  const effectiveMembershipRole = staff.role === "manager" && membershipRole !== "owner" && membershipRole !== "manager"
    ? "manager"
    : membershipRole ?? (staff.role === "manager" ? "manager" : staff.role === "supervisor" ? "supervisor" : "employee");
  return {
    id: staff.id, phone: staff.phone, name: staff.name, title: staff.title, department: staff.department,
    role: staff.role, baseSalary: staff.baseSalary, shiftStart: staff.shiftStart, shiftEnd: staff.shiftEnd, active: staff.active,
    employmentStartedOn: staff.employmentStartedOn, employmentEndedOn: staff.employmentEndedOn,
    membershipRole: effectiveMembershipRole,
  };
};

const archiveStaffProcedure = hrProcedure.input(z.object({id:z.number().int().positive(),employmentEndedOn:z.string().transform(normalizeCalendarDate).refine(isCalendarDate,"تاريخ آخر يوم عمل غير صحيح").optional()})).mutation(async ({ctx,input})=>{
  const actor=await enterprise.getMembership(ctx.staffUser.id);
  if(!actor?.active || actor.role!=="owner") throw new Error("أرشفة الموظفين متاحة لمالك النظام فقط.");
  return {success:true,employee:await staffArchive.archiveStaffAccount(input.id,ctx.staffUser.id,actor.companyId,input.employmentEndedOn)};
});

export const appRouter = router({
  system: router({
    bootstrapStatus: publicProcedure.query(async () => ({ hasManager: (await db.countStaffAccounts()) > 0 })),
    setupManager: publicProcedure.input(z.object({ phone: z.string().min(3).max(32), password: z.string().min(6).max(120), name: z.string().min(2).max(160) })).mutation(async ({ ctx, input }) => {
      if ((await db.countStaffAccounts()) > 0) throw new Error("تم إعداد حساب المدير بالفعل.");
      const staff = await db.createStaffAccount({ ...input, role: "manager", title: "مدير الشركة" });
      if (staff) await enterprise.ensureCompanyForStaff(staff.id, "الشركة الرئيسية");
      const token = await db.createStaffSession(staff!.id);
      ctx.res.cookie(INTERNAL_SESSION_COOKIE, token, { ...getSessionCookieOptions(ctx.req), maxAge: 1000 * 60 * 60 * 24 * 30 });
      return { token, staff: await staffView(staff) };
    }),
    resetMonth: staffProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), confirm: z.literal("RESET-SEPTEMBER") })).mutation(async ({ ctx, input }) => {
      const membership = await enterprise.getMembership(ctx.staffUser.id);
      if (!membership?.active || membership.role !== "owner") {
        throw new Error("مسح بيانات الشهر متاح لمالك الشركة فقط.");
      }
      if (input.month !== "2026-09") throw new Error("هذه العملية مخصصة لمسح سبتمبر 2026 فقط.");
      await db.resetMonthData(input.month);
      await enterprise.writeAudit(ctx.staffUser.id, membership.companyId, "system.month_reset", "month", input.month, { month: input.month });
      return { success: true, month: input.month };
    }),
    resetAndSetup: staffProcedure.input(z.object({ confirm: z.literal("RESET-STAFF") })).mutation(async ({ ctx }) => {
      const membership = await enterprise.getMembership(ctx.staffUser.id);
      if (!membership?.active || membership.role !== "owner") {
        throw new Error("إعادة ضبط حسابات الموظفين متاحة لمالك الشركة فقط.");
      }
      const staff = await db.resetStaffDataKeepOwner(ctx.staffUser.id);
      const token = await db.createStaffSession(staff.id);
      ctx.res.cookie(INTERNAL_SESSION_COOKIE, token, { ...getSessionCookieOptions(ctx.req), maxAge: 1000 * 60 * 60 * 24 * 30 });
      return { token, staff: await staffView(staff) };
    }),
  }),
  auth: router({
    me: publicProcedure.query(async ({ ctx }) => {
      if (!ctx.staffUser) return null;
      // Self-heal the tenant membership before the client decides which
      // admin tools to render. This also repairs older accounts created
      // before company membership was introduced.
      await enterprise.ensureCompanyForStaff(ctx.staffUser.id);
      const freshStaff = await db.getStaffAccountById(ctx.staffUser.id);
      return await staffView(freshStaff);
    }),
    login: publicProcedure.input(loginInput).mutation(async ({ ctx, input }) => {
      const staff = await db.authenticateStaff(input.phone, input.password);
      if (!staff) throw new Error("رقم الهاتف أو كلمة المرور غير صحيحة.");
      const membership = await enterprise.ensureCompanyForStaff(staff.id);
      await enterprise.writeAudit(staff.id, membership.companyId, "auth.login", "staff", String(staff.id), { role: staff.role });
      const token = await db.createStaffSession(staff.id);
      ctx.res.cookie(INTERNAL_SESSION_COOKIE, token, { ...getSessionCookieOptions(ctx.req), maxAge: 1000 * 60 * 60 * 24 * 30 });
      return { token, staff: await staffView(staff) };
    }),
    changePassword: staffProcedure.input(z.object({ currentPassword: z.string().min(1).max(120), newPassword: z.string().min(6).max(120) })).mutation(async ({ ctx, input }) => {
      await db.changeStaffPassword(ctx.staffUser.id, input.currentPassword, input.newPassword);
      const membership = await enterprise.getCompanyForStaff(ctx.staffUser.id);
      if (membership) await enterprise.writeAudit(ctx.staffUser.id, membership.companyId, "auth.password_changed", "staff", String(ctx.staffUser.id));
      return { success: true };
    }),
    logout: sessionStaffProcedure.mutation(async ({ ctx }) => {
      const authHeader = ctx.req.headers.authorization || ctx.req.headers.Authorization;
      const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
      const cookieToken = parseCookieHeader(ctx.req.headers.cookie ?? "")[INTERNAL_SESSION_COOKIE] ?? null;
      const membership = await enterprise.getCompanyForStaff(ctx.staffUser.id);
      if (membership) await enterprise.writeAudit(ctx.staffUser.id, membership.companyId, "auth.logout", "staff", String(ctx.staffUser.id));
      await db.deleteStaffSession(bearer || cookieToken);
      ctx.res.clearCookie(INTERNAL_SESSION_COOKIE, { ...getSessionCookieOptions(ctx.req), secure: true, sameSite: "none", httpOnly: true, path: "/" });
      return { success: true };
    }),
  }),
  staff: router({
    list: hrProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "employees.view"); const canViewPayroll = (await enterprise.getEffectivePermissions(ctx.staffUser.id))["payroll.view"]; return (await enterprise.listCompanyStaff(ctx.staffUser.id)).map((item) => { if (canViewPayroll) return { ...item }; const { baseSalary: _baseSalary, ...safeItem } = item; return safeItem; }); }),
    create: hrProcedure.input(z.object({ phone: z.string().min(3).max(32), password: z.string().min(6).max(120), name: z.string().min(2).max(160), title: z.string().max(120).optional(), department: z.string().max(120).optional(), baseSalary: z.number().int().min(0).default(0), role: z.enum(["manager","supervisor","employee"]).default("employee"), shiftStart: z.string().max(8).default("08:00"), shiftEnd: z.string().max(8).default("17:00"), employmentStartedOn: z.string().transform(normalizeCalendarDate).refine(isCalendarDate, "تاريخ بدء العمل غير صحيح؛ اختار اليوم والشهر والسنة").optional() })).mutation(async ({ ctx, input }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "employees.manage");
      const actorMembership = await enterprise.getMembership(ctx.staffUser.id);
      if (input.role === "manager" && actorMembership?.role !== "owner") {
        throw new Error("إنشاء حساب مدير متاح لمالك الشركة فقط.");
      }
      const staff = await db.createStaffAccount({ ...input });
      if (staff) {
        const actor = await enterprise.getCompanyForStaff(ctx.staffUser.id);
        if (actor) {
          // A normal manager can create a manager, but must not silently mint
          // another tenant owner. The first setup account is the owner.
          const membershipRole = input.role === "manager" ? "manager" : input.role === "supervisor" ? "supervisor" : "employee";
          const m = await enterprise.getMembership(staff.id);
          if (!m) {
            const dbx = await db.getDb();
            if (dbx) {
              const { companyMembers } = await import("../drizzle/schema");
              await dbx.insert(companyMembers).values({
                companyId: actor.companyId,
                branchId: actor.branchId,
                staffAccountId: staff.id,
                role: membershipRole,
              });
            }
          }
          await enterprise.createNotification(staff.id, "welcome", "مرحبًا بك في الشركة", "تم إنشاء حسابك ويمكنك الآن تسجيل الدخول.");
        }
      }
      return await staffView(staff); }),
    update: hrProcedure.input(z.object({ id: z.number().int(), phone: z.string().min(3).max(32).optional(), password: z.string().min(6).max(120).optional(), name: z.string().min(2).max(160).optional(), title: z.string().max(120).optional(), department: z.string().max(120).optional(), baseSalary: z.number().int().min(0).optional(), role: z.enum(["manager","supervisor","employee"]).optional(), shiftStart: z.string().max(8).optional(), shiftEnd: z.string().max(8).optional(), employmentStartedOn: z.string().transform(normalizeCalendarDate).refine(isCalendarDate, "تاريخ بدء العمل غير صحيح؛ اختار اليوم والشهر والسنة").optional(), active: z.boolean().optional() })).mutation(async ({ ctx, input }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "employees.manage");
      const { id, ...changes } = input;
      const access = await enterprise.assertStaffInCompany(ctx.staffUser.id, id);
      if (id === ctx.staffUser.id && (changes.active === false || changes.role)) throw new Error("لا يمكنك تعطيل حسابك أو تغيير صلاحيتك من هنا.");
      // The owner account is the tenant root. Preserve its identity and access
      // controls, but let the authenticated owner update their own base salary.
      // No other actor may edit an owner, and no other owner fields are editable here.
      if (access.target.role === "owner") {
        const isOwnerEditingSelf = access.actor.role === "owner" && id === ctx.staffUser.id;
        const changedFields = Object.keys(changes);
        if (!isOwnerEditingSelf || changedFields.some((field) => field !== "baseSalary")) {
          throw new Error("يمكن لمالك الشركة تعديل راتبه الأساسي فقط من شاشة الموظفين.");
        }
      }
      // HR can manage employee records, but must not deactivate, reset,
      // or otherwise mutate higher-privilege accounts.
      if (["manager", "hr", "accountant"].includes(access.target.role) && access.actor.role !== "owner" && access.actor.role !== "manager") {
        throw new Error("غير مصرح بإدارة حسابات الإدارة العليا.");
      }
      // Role changes are privileged operations. HR may manage employee data,
      // but only owner/manager can change a member's access level.
      if (changes.role && !["owner", "manager"].includes(access.actor.role)) {
        throw new Error("غير مصرح بتغيير صلاحيات الموظفين.");
      }
      if (changes.role === "manager" && access.actor.role !== "owner") {
        throw new Error("ترقية الموظف إلى مدير متاحة لمالك الشركة فقط.");
      }
      if (changes.role && access.target.role === "owner" && access.actor.role !== "owner") {
        throw new Error("لا يمكن لمدير الشركة تغيير صلاحيات المالك.");
      }
      const updated = await db.updateStaffAccount(id, changes);
      if (changes.role) await enterprise.syncCompanyMemberRole(ctx.staffUser.id, id, changes.role);
      await enterprise.writeAudit(ctx.staffUser.id, (await enterprise.getCompanyForStaff(ctx.staffUser.id))!.companyId, "staff.updated", "staff", String(id), changes);
      return await staffView(updated);
    }),
    // Retain the old route for cached clients, but never erase historical data.
    delete: archiveStaffProcedure,
    archive: archiveStaffProcedure,
  }),
  company: router({
    settings: staffProcedure.query(async ({ctx}) => { const b = await enterprise.getBranchForStaff(ctx.staffUser.id); if (!b) throw new Error("لم يتم إعداد فرع للحساب. تواصل مع مدير الشركة لإعداد موقع GPS."); return b; }),
    updateSettings: managerProcedure.input(z.object({ name: z.string().min(2).max(160), address: z.string().min(2).max(255), latitude: z.string().max(32), longitude: z.string().max(32), radiusMeters: z.number().int().min(50).max(5000) })).mutation(async ({ ctx,input }) => { await enterprise.assertPermission(ctx.staffUser.id, "branches.manage"); return enterprise.updateBranchForStaff(ctx.staffUser.id,input); }),
  }),
  schedule: router({
    templates: staffProcedure.query(() => db.listShiftTemplates()),
    mine: staffProcedure.query(({ ctx }) => db.listSchedules(ctx.staffUser.id)),
    all: supervisorProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.view"); return enterprise.listCompanySchedules(ctx.staffUser.id); }),
    save: supervisorProcedure.input(z.object({ staffAccountId: z.number().int(), scheduleDate: z.string().length(10), shiftTemplateId: z.number().int(), note: z.string().max(255).optional() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage"); await enterprise.assertOperationalTarget(ctx.staffUser.id, input.staffAccountId);
      const target = await db.getStaffAccountById(input.staffAccountId);
      if (!target || !target.active || target.employmentEndedOn) throw new Error("لا يمكن جدولة شيفت لموظف مؤرشف أو موقوف.");
      await enterprise.assertPayrollEditable(ctx.staffUser.id, input.scheduleDate.slice(0,7), input.staffAccountId); return db.saveSchedule(input); }),
    clear: supervisorProcedure.input(z.object({ staffAccountId: z.number().int(), scheduleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).mutation(async ({ ctx, input }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage");
      await enterprise.assertOperationalTarget(ctx.staffUser.id, input.staffAccountId);
      const target = await db.getStaffAccountById(input.staffAccountId);
      if (!target || !target.active || target.employmentEndedOn) throw new Error("لا يمكن تعديل جدول موظف مؤرشف أو موقوف.");
      await enterprise.assertPayrollEditable(ctx.staffUser.id, input.scheduleDate.slice(0,7), input.staffAccountId);
      return db.clearSchedule(input);
    }),
  }),
  attendance: router({
    list: staffProcedure.query(({ ctx }) => db.listAttendance(ctx.staffUser.id)),
    team: supervisorProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.view"); return enterprise.listCompanyAttendance(ctx.staffUser.id); }),
    sync: supervisorProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage"); return enterprise.syncMonthlyAttendance(ctx.staffUser.id, input.month); }),
    workSummary: supervisorProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.view"); return enterprise.getAttendanceWorkSummary(ctx.staffUser.id, input.month); }),
    dailyOverview: managerProcedure.input(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.view"); return enterprise.getDailyAttendanceOverview(ctx.staffUser.id, input.date); }),
    clear: supervisorProcedure.input(z.object({ staffAccountId: z.number().int(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).mutation(async ({ ctx, input }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage");
      const access = await enterprise.assertOperationalTarget(ctx.staffUser.id, input.staffAccountId);
      if (access.target.role === "owner" && access.actor.role !== "owner") throw new Error("لا يمكن تعديل حضور المالك من هذا الحساب.");
      if (input.date > cairoToday()) throw new Error("لا يمكن تعديل حضور بتاريخ مستقبلي.");
      const target = await db.getStaffAccountById(input.staffAccountId);
      if (target?.employmentStartedOn && input.date < target.employmentStartedOn) throw new Error("لا يوجد حضور قبل تاريخ بدء العمل.");
      if (target?.employmentEndedOn && input.date > target.employmentEndedOn) throw new Error("لا يمكن تعديل حضور بعد آخر يوم عمل للموظف المؤرشف.");
      await enterprise.assertPayrollEditable(ctx.staffUser.id, input.date.slice(0, 7), input.staffAccountId);
      return db.clearAttendanceByManager(input);
    }),
    managerUpdate: supervisorProcedure.input(z.object({ staffAccountId: z.number().int(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), checkIn: z.string().max(8).nullable().optional(), checkOut: z.string().max(8).nullable().optional(), status: z.enum(["حاضر", "متأخر", "غياب", "إجازة", "مأمورية"]), lateMinutes: z.number().int().min(0), distanceMeters: z.number().int().min(0).nullable().optional(), note: z.string().max(1000).nullable().optional() })).mutation(async ({ ctx, input }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage");
      const access = await enterprise.assertOperationalTarget(ctx.staffUser.id, input.staffAccountId);
      if (access.target.role === "owner" && access.actor.role !== "owner") throw new Error("لا يمكن تعديل حضور المالك من هذا الحساب.");
      if (input.date > cairoToday()) throw new Error("لا يمكن تسجيل حضور بتاريخ مستقبلي.");
      const targetStaff = await db.getStaffAccountById(input.staffAccountId);
      if (targetStaff?.employmentStartedOn && input.date < targetStaff.employmentStartedOn) throw new Error("لا يمكن تسجيل حضور قبل تاريخ بدء العمل.");
      if (targetStaff?.employmentEndedOn && input.date > targetStaff.employmentEndedOn) throw new Error("لا يمكن إضافة حضور بعد آخر يوم عمل للموظف المؤرشف.");
      if (input.checkIn) timeMinutes(input.checkIn);
      if (input.checkOut) timeMinutes(input.checkOut);
      if (input.checkIn && input.checkOut && timeMinutes(input.checkOut) < timeMinutes(input.checkIn)) {
        const target = await db.getStaffAccountById(input.staffAccountId);
        const scheduled = (await db.listSchedules(input.staffAccountId)).find(r => r.scheduleDate === input.date);
        const shiftStart = scheduled?.shift?.startTime ?? target?.shiftStart ?? null;
        const shiftEnd = scheduled?.shift?.endTime ?? target?.shiftEnd ?? null;
        const crossesMidnight = Boolean(
          scheduled?.shift?.crossesMidnight ||
          (shiftStart && shiftEnd && timeMinutes(shiftEnd) < timeMinutes(shiftStart))
        );
        // A manual checkout earlier than check-in is interpreted as a
        // next-calendar-day checkout. This also covers morning/between shifts
        // that continue past midnight as overtime; the overtime calculator
        // already rolls this checkout into the following day.
        // Keep the explicit overnight-note compatibility for older records.
      }
      await enterprise.assertPayrollEditable(ctx.staffUser.id, input.date.slice(0,7), input.staffAccountId);
      // Manual edits must derive lateness from the actual check-in time, exactly
      // like the employee fingerprint flow. A manager should not have to enter
      // lateMinutes manually.
      let effectiveLateMinutes = input.lateMinutes;
      let effectiveStatus = input.status;
      if (input.checkIn) {
        const target = await db.getStaffAccountById(input.staffAccountId);
        const scheduled = (await db.listSchedules(input.staffAccountId)).find(r => r.scheduleDate === input.date);
        const workingRest = scheduled?.shift?.kind === "weekly_off";
        const shiftStart = workingRest ? target?.shiftStart ?? "08:00" : scheduled?.shift?.startTime ?? target?.shiftStart ?? "08:00";
        const rawLate = workingRest ? 0 : Math.max(0, timeMinutes(input.checkIn) - timeMinutes(shiftStart));
        effectiveLateMinutes = rawLate;
        effectiveStatus = rawLate > 0 ? "متأخر" : "حاضر";
      }
      const effectiveNote = effectiveLateMinutes > 0
        ? ((input.note ?? "").includes("تم اعتماد التأخير") ? input.note : [input.note, "تم اعتماد التأخير تلقائيًا من تعديل الحضور"].filter(Boolean).join(" · "))
        : input.note;
      const row = await db.updateAttendanceByManager({
        ...input,
        lateMinutes: effectiveLateMinutes,
        status: effectiveStatus,
        note: effectiveNote,
      });
      const m = await enterprise.getCompanyForStaff(ctx.staffUser.id);

      // Any manual attendance edit must recalculate overtime from the final
      // saved row, not only when a new checkout is entered. This covers cases
      // such as correcting a fingerprint record from 13:00 to 15:00.
      const finalCheckIn = row?.checkIn ?? input.checkIn ?? null;
      const finalCheckOut = row?.checkOut ?? input.checkOut ?? null;
      if (finalCheckOut) {
        const target = await db.getStaffAccountById(input.staffAccountId);
        const scheduled = (await db.listSchedules(input.staffAccountId)).find(r => r.scheduleDate === input.date);
        const workingRest = scheduled?.shift?.kind === "weekly_off";
        const shiftStart = workingRest ? target?.shiftStart ?? "08:00" : scheduled?.shift?.startTime ?? target?.shiftStart ?? "08:00";
        const shiftEnd = workingRest ? target?.shiftEnd ?? "17:00" : scheduled?.shift?.endTime ?? target?.shiftEnd ?? "17:00";
        const crossesMidnight = Boolean(
          scheduled?.shift?.crossesMidnight ||
          timeMinutes(shiftEnd) < timeMinutes(shiftStart)
        );
        const overtimeMinutes = enterprise.overtimeAfterShiftEndMinutes(
          finalCheckIn ?? "",
          finalCheckOut,
          shiftStart,
          shiftEnd,
          crossesMidnight
        );
        const overtimeHours = Number((overtimeMinutes / 60).toFixed(2));
        const requests = await db.listRequests(input.staffAccountId);
        const automaticRequest = requests.find(request =>
          request.type === "أوفر تايم" &&
          request.fromDate === input.date &&
          request.toDate === input.date &&
          String(request.reason ?? "").startsWith("أوفر تايم تلقائي —")
        );

        if (overtimeMinutes >= 30) {
          const reason = "أوفر تايم تلقائي — الحضور " + (finalCheckIn ?? "—") +
            " والانصراف " + finalCheckOut + " — وقت إضافي " + overtimeHours + " ساعة";
          if (automaticRequest) {
            if (automaticRequest.status === "قيد المراجعة") {
              await db.updateRequest(automaticRequest.id, { hours: overtimeHours, reason });
            }
          } else {
            const overtimeRequest = await db.createRequest({
              staffAccountId: input.staffAccountId,
              type: "أوفر تايم",
              fromDate: input.date,
              toDate: input.date,
              reason,
              hours: overtimeHours,
            });
            if (overtimeRequest && m) {
              const actorName = target?.name || "الموظف";
              await enterprise.notifyCompanyRoles(
                input.staffAccountId,
                ["owner", "manager"],
                "request",
                "طلب أوفر تايم جديد",
                actorName + " لديه " + overtimeHours + " ساعة أوفر تايم تحتاج اعتمادًا."
              );
            }
          }
        } else if (automaticRequest?.status === "قيد المراجعة") {
          // If a later correction removes the overtime, don't leave a stale
          // pending approval that could be approved accidentally.
          await db.updateRequest(automaticRequest.id, {
            status: "مرفوض",
            reviewedBy: ctx.staffUser.id,
            reviewedAt: new Date(),
            reason: String(automaticRequest.reason ?? "") + " — أُلغي تلقائيًا بعد تعديل الحضور"
          });
        }
      }

      if (m) await enterprise.writeAudit(ctx.staffUser.id, m.companyId, "attendance.updated", "attendance", String(row?.id ?? ""), {
        staffAccountId:input.staffAccountId,
        date:input.date,
        status:input.status,
        checkIn:input.checkIn ?? row?.checkIn ?? null,
        checkOut:input.checkOut ?? row?.checkOut ?? null,
      });
      return row;
    }),
    checkIn: staffProcedure.input(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().max(8), status: z.string().max(32), lateMinutes: z.number().int().min(0), latitude: gpsCoordinate.min(-90).max(90), longitude: gpsCoordinate.min(-180).max(180) })).mutation(async ({ ctx, input }) => {
      // Device dates/times are compatibility fields only; live punches use the server clock.
      input = {...input,...cairoClock()};
      const employee = await db.getStaffAccountById(ctx.staffUser.id);
      if (employee?.employmentStartedOn && input.date < employee.employmentStartedOn) throw new Error("لم يحن تاريخ بدء العمل بعد.");
      await enterprise.assertPayrollEditable(ctx.staffUser.id, input.date.slice(0,7));
      const branch = await enterprise.getBranchForStaff(ctx.staffUser.id);
      if (!branch) throw new Error("لم يتم إعداد موقع GPS لهذا الفرع.");
      const branchLatitude = Number(branch.latitude);
      const branchLongitude = Number(branch.longitude);
      if (!Number.isFinite(branchLatitude) || !Number.isFinite(branchLongitude)) throw new Error("إحداثيات الفرع غير صالحة.");
      const distanceMeters = gpsDistanceMeters(branchLatitude, branchLongitude, input.latitude, input.longitude);
      if (distanceMeters > branch.radiusMeters) throw new Error(`أنت خارج نطاق الحضور المسموح (${branch.radiusMeters} متر).`);
      const records = await db.listAttendance(ctx.staffUser.id);
      const existing = records.find(r => r.date === input.date);
      if (existing?.checkIn) throw new Error("تم تسجيل الحضور بالفعل لهذا اليوم.");
      if (records.some(record => record.checkIn && !record.checkOut)) {
        throw new Error("لديك شيفت سابق مفتوح. سجل الانصراف أولًا أو تواصل مع المدير لتصحيح السجل.");
      }

      const scheduled = (await db.listSchedules(ctx.staffUser.id)).find(r => r.scheduleDate === input.date);
      const workingRest = scheduled?.shift?.kind === "weekly_off";
      const shiftStart = workingRest ? ctx.staffUser.shiftStart : scheduled?.shift?.startTime ?? ctx.staffUser.shiftStart;
      const rawLate = Math.max(0, timeMinutes(input.time) - timeMinutes(shiftStart));
      const late = workingRest ? 0 : rawLate;
      const status = late > 0 ? "متأخر" : "حاضر";
      return db.upsertAttendance({ staffAccountId: ctx.staffUser.id, date: input.date, checkIn: input.time, checkOut: null, status, lateMinutes: late, distanceMeters, note: workingRest ? "عمل في يوم الراحة الأسبوعية" : scheduled?.shift ? `حسب جدول: ${scheduled.shift.name}` : null });
    }),
    checkOut: staffProcedure.input(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().max(8), latitude: gpsCoordinate.min(-90).max(90), longitude: gpsCoordinate.min(-180).max(180) })).mutation(async ({ ctx, input }) => {
      input = {...input,...cairoClock()};
      const branch = await enterprise.getBranchForStaff(ctx.staffUser.id);
      if (!branch) throw new Error("لم يتم إعداد موقع GPS لهذا الفرع.");
      const branchLatitude = Number(branch.latitude);
      const branchLongitude = Number(branch.longitude);
      if (!Number.isFinite(branchLatitude) || !Number.isFinite(branchLongitude)) throw new Error("إحداثيات الفرع غير صالحة.");
      const distanceMeters = gpsDistanceMeters(branchLatitude, branchLongitude, input.latitude, input.longitude);
      if (distanceMeters > branch.radiusMeters) throw new Error(`أنت خارج نطاق الانصراف المسموح (${branch.radiusMeters} متر).`);
      const records = await db.listAttendance(ctx.staffUser.id);

      // An overnight shift belongs to the attendance day on which it started.
      // After midnight, the employee must close that open session instead of
      // accidentally starting a new attendance record for the new calendar day.
      const openRecords = records
        .filter((item) => item.checkIn && !item.checkOut && item.date <= input.date)
        .sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const sameDayOpen = openRecords.find((item) => item.date === input.date);
      const previousDayOpen = openRecords.find((item) => item.date !== input.date && item.date === previousCalendarDate(input.date));

      let current = sameDayOpen;
      let attendanceDate = input.date;

      if (!current && previousDayOpen) {
        const previousSchedule = (await db.listSchedules(ctx.staffUser.id))
          .find(r => r.scheduleDate === previousDayOpen.date);
        const previousShiftStart = previousSchedule?.shift?.kind === "weekly_off" ? ctx.staffUser.shiftStart : previousSchedule?.shift?.startTime ?? ctx.staffUser.shiftStart;
        const previousShiftEnd = previousSchedule?.shift?.kind === "weekly_off" ? ctx.staffUser.shiftEnd : previousSchedule?.shift?.endTime ?? ctx.staffUser.shiftEnd;
        const previousCrossesMidnight = Boolean(
          previousSchedule?.shift?.crossesMidnight ||
          timeMinutes(previousShiftEnd) < timeMinutes(previousShiftStart)
        );

        // A regular shift may continue as approved/recorded overtime after
        // midnight. In that case the checkout clock is earlier than the
        // original check-in, even though the scheduled shift itself is not
        // configured as an overnight shift.
        const checkoutContinuedAfterMidnight =
          timeMinutes(input.time) < timeMinutes(previousDayOpen.checkIn!);
        if (previousCrossesMidnight || checkoutContinuedAfterMidnight) {
          current = previousDayOpen;
          attendanceDate = previousDayOpen.date;
        }
      }

      if (!current) {
        const staleOpen = openRecords[0];
        if (staleOpen) {
          throw new Error("لديك تسجيل حضور مفتوح لم يتم تسجيل الانصراف له. يجب تسجيل الانصراف من نفس الشيفت أولًا.");
        }
        throw new Error("سجل الحضور غير موجود.");
      }
      if (!current.checkIn) throw new Error("يجب تسجيل الحضور أولًا.");
      if (current.checkOut) throw new Error("تم تسجيل الانصراف بالفعل.");

      // Payroll/shift calculations must follow the attendance start date,
      // not the new calendar date after midnight.
      await enterprise.assertPayrollEditable(ctx.staffUser.id, attendanceDate.slice(0,7));

      const scheduled = (await db.listSchedules(ctx.staffUser.id)).find(r => r.scheduleDate === attendanceDate);
      const workingRest = scheduled?.shift?.kind === "weekly_off";
      const shiftEnd = workingRest ? ctx.staffUser.shiftEnd : scheduled?.shift?.endTime ?? ctx.staffUser.shiftEnd;
      const shiftStart = workingRest ? ctx.staffUser.shiftStart : scheduled?.shift?.startTime ?? ctx.staffUser.shiftStart;
      const crossesMidnight = Boolean(
        scheduled?.shift?.crossesMidnight ||
        timeMinutes(shiftEnd) < timeMinutes(shiftStart)
      );
      // Also treat an after-midnight overtime checkout as the next-day
      // continuation of this attendance record, even for a normal day shift.
      const checkoutCrossesMidnight =
        crossesMidnight || timeMinutes(input.time) < timeMinutes(current.checkIn);
      const scheduledEnd = timeMinutes(shiftEnd) + (crossesMidnight ? 24 * 60 : 0);
      let actualCheckout = timeMinutes(input.time);
      if (checkoutCrossesMidnight && actualCheckout < timeMinutes(current.checkIn)) actualCheckout += 24 * 60;
      const earlyMinutes = workingRest ? 0 : Math.max(0, scheduledEnd - actualCheckout);
      const earlyNote = earlyMinutes > 0 ? `انصراف مبكر: ${earlyMinutes} دقيقة` : null;
      const note = [current.note, earlyNote].filter(Boolean).join(" · ") || null;
      const attendance = await db.upsertAttendance({ staffAccountId: ctx.staffUser.id, date: attendanceDate, checkIn: current.checkIn, checkOut: input.time, status: current.status, lateMinutes: current.lateMinutes, distanceMeters: current.distanceMeters, note });

      // Detect overtime automatically from the actual checkout time.
      // A manager must approve the generated request before it reaches payroll.
      // The scheduled shift crosses midnight only when its configured end
      // is on the following day. A day shift that runs overtime past midnight
      // must roll the actual checkout forward, without moving scheduledEnd.
      const overtimeMinutes = enterprise.overtimeAfterShiftEndMinutes(
        current.checkIn!,
        input.time,
        shiftStart,
        shiftEnd,
        crossesMidnight
      );
      if (overtimeMinutes >= 30) {
        const overtimeHours = Number((overtimeMinutes / 60).toFixed(2));

        // One automatic overtime request per employee/day.
        // This prevents duplicate requests if the checkout flow is retried.
        const existingRequests = await db.listRequests(ctx.staffUser.id);
        const hasOvertimeRequest = existingRequests.some((request) =>
          request.type === "أوفر تايم" &&
          request.fromDate === attendanceDate &&
          request.toDate === attendanceDate
        );

        if (!hasOvertimeRequest) {
          await db.createRequest({
            staffAccountId: ctx.staffUser.id,
            type: "أوفر تايم",
            fromDate: attendanceDate,
            toDate: attendanceDate,
            reason: `أوفر تايم تلقائي — الحضور ${current.checkIn} والانصراف ${input.time} — وقت إضافي ${overtimeHours} ساعة`,
            hours: overtimeHours,
          });
        }
      }

      return attendance;
    }),
  }),
  requests: router({
    list: staffProcedure.query(async ({ ctx }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "requests.view");
      const membership = await enterprise.getMembership(ctx.staffUser.id);
      const canViewTeamRequests = ["owner", "manager", "hr", "supervisor"].includes(membership?.role ?? "");
      if (canViewTeamRequests) {
        const cairoParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit" }).formatToParts(new Date());
        const cairoValues = Object.fromEntries(cairoParts.map(part => [part.type, part.value]));
        await enterprise.syncMonthlyAttendance(ctx.staffUser.id, `${cairoValues.year}-${cairoValues.month}`);
        return enterprise.listCompanyRequests(ctx.staffUser.id);
      }
      return db.listRequests(ctx.staffUser.id);
    }),
    create: staffProcedure.input(z.object({ type: z.enum(["إجازة","إجازة مرضية","إجازة طارئة","إذن"]), fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().min(2).max(1000), hours: z.number().min(0.5).max(3).optional() })).mutation(async ({ ctx, input }) => {
      if (input.fromDate > input.toDate) throw new Error("تاريخ بداية الإجازة يجب أن يكون قبل أو مساويًا لتاريخ النهاية.");
      if (!input.fromDate || !input.toDate) throw new Error("تواريخ الطلب غير صحيحة.");
      if (input.type === "إذن") {
        const allowedHours = [0.5, 1, 1.5, 2, 3];
        if (!input.hours || !allowedHours.includes(input.hours)) throw new Error("مدة الإذن يجب أن تكون نصف ساعة أو ساعة أو ساعة ونصف أو ساعتين أو 3 ساعات.");
        if (input.fromDate !== input.toDate) throw new Error("الإذن يكون ليوم واحد فقط.");
      }
      if (["إجازة","إجازة مرضية","إجازة طارئة"].includes(input.type)) {
        await enterprise.validateLeaveRequest(ctx.staffUser.id, input.fromDate, input.toDate, input.type as "إجازة" | "إجازة مرضية" | "إجازة طارئة");
      }
      const row = await db.createRequest({ ...input, staffAccountId: ctx.staffUser.id });
      if (row) {
        const actorName = ctx.staffUser.name || "موظف";
        const m = await enterprise.getCompanyForStaff(ctx.staffUser.id);
        if (m) {
          await enterprise.notifyCompanyRoles(
            ctx.staffUser.id,
            ["owner", "manager"],
            "request",
            "طلب جديد يحتاج مراجعة",
            `${actorName} قدم طلب ${input.type}${input.hours ? ` لمدة ${input.hours} ساعة` : ""} من ${input.fromDate} إلى ${input.toDate}.`
          );
          await enterprise.writeAudit(ctx.staffUser.id, m.companyId, "request.created", "request", String(row.id), {
            type: input.type, fromDate: input.fromDate, toDate: input.toDate, hours: input.hours,
          });
        }
      }
      return row;
    }),
    review: supervisorProcedure.input(z.object({ id: z.number().int(), status: z.enum(["مقبول", "مرفوض"]) })).mutation(async ({ ctx, input }) => {
      await enterprise.assertPermission(ctx.staffUser.id, "requests.review");
      const existing = (await enterprise.listCompanyRequests(ctx.staffUser.id)).find(r => r.id === input.id);
      if (!existing) throw new Error("الطلب غير موجود.");
      if (existing.status !== "قيد المراجعة") throw new Error("هذا الطلب تمت معالجته بالفعل.");
      // Keep request approvals inside the same operational target boundary
      // used by attendance and schedules. Supervisors may review only
      // employee/supervisor requests; management/HR keep broader access.
      await enterprise.assertOperationalTarget(ctx.staffUser.id, existing.staffAccountId);
      if (input.status === "مقبول" && ["إجازة","إجازة مرضية","إجازة طارئة"].includes(existing.type)) {
        return enterprise.reviewLeaveRequest(ctx.staffUser.id, input.id, input.status);
      }
      const row = await db.approveRequest(input.id, ctx.staffUser.id, input.status);
      if (row) {
        await enterprise.createNotification(row.staffAccountId, "request", "تم تحديث طلبك", `حالة الطلب أصبحت: ${input.status}`);
        const m=await enterprise.getCompanyForStaff(ctx.staffUser.id);
        if(m) await enterprise.writeAudit(ctx.staffUser.id,m.companyId,"request.reviewed","request",String(row.id),{status:input.status});
      }
      return row;
    }),
    waiveAttendance: managerProcedure.input(z.object({ staffAccountId:z.number().int(), date:z.string().length(10), kind:z.enum(["late","early"]) })).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage"); return enterprise.waiveAttendanceException(ctx.staffUser.id,input); }),
listPenaltyRequests: managerProcedure.input(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).optional()).query(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "attendance.view"); return enterprise.listAttendancePenaltyRequests(ctx.staffUser.id,input?.month); }),
        reviewAttendanceException: managerProcedure.input(z.object({ staffAccountId:z.number().int(), date:z.string().length(10), kind:z.enum(["late","early","absence"]), action:z.enum(["approve","cancel"]) })).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage"); return enterprise.reviewAttendanceException(ctx.staffUser.id,input); }),
    cancelPenalty: payrollAdminProcedure.input(z.object({ id:z.number().int() })).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "payroll.manage"); return enterprise.cancelSalaryAdjustment(ctx.staffUser.id,input.id); }),
  }),
  leave: router({
    balance: staffProcedure.input(z.object({ year: z.number().int().min(2024).max(2100) })).query(({ ctx, input }) => enterprise.getLeaveBalance(ctx.staffUser.id, input.year)),
  }),
  payroll: router({
    list: payrollAdminProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.view"); return enterprise.getPayroll(ctx.staffUser.id, input.month); }),
    generate: payrollAdminProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.manage"); return enterprise.generatePayroll(ctx.staffUser.id, input.month); }),
    recalculateHistoricalPenalties: payrollAdminProcedure.mutation(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.manage"); return enterprise.recalculateHistoricalPenaltyDeductions(ctx.staffUser.id); }),
    approve: payrollAdminProcedure.input(z.object({ id: z.number().int() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.approve"); return enterprise.approvePayroll(ctx.staffUser.id, input.id); }),
    unapprove: payrollAdminProcedure.input(z.object({ id: z.number().int() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.approve"); return enterprise.unapprovePayroll(ctx.staffUser.id, input.id); }),
    payslip: staffProcedure.input(z.object({ id: z.number().int() })).query(({ ctx, input }) => enterprise.getPayrollPayslip(ctx.staffUser.id, input.id)),
  }),
  notifications: router({
    list: staffProcedure.query(({ ctx }) => enterprise.listNotifications(ctx.staffUser.id)),
    unreadCount: staffProcedure.query(({ ctx }) => enterprise.getUnreadNotificationCount(ctx.staffUser.id)),
    read: staffProcedure.input(z.object({ id: z.number().int() })).mutation(({ ctx, input }) => enterprise.markNotificationRead(ctx.staffUser.id, input.id)),
    markAllRead: staffProcedure.mutation(({ ctx }) => enterprise.markAllNotificationsRead(ctx.staffUser.id)),
  }),
  hrTools: router({
    documents: hrProcedure.input(z.object({staffAccountId:z.number().int()})).query(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "documents.view"); await enterprise.assertPermission(ctx.staffUser.id, "employees.view"); return enterprise.listEmployeeDocuments(ctx.staffUser.id,input.staffAccountId); }),
    addDocument: hrProcedure.input(z.object({staffAccountId:z.number().int(),type:z.string().min(2).max(40),title:z.string().min(2).max(160),documentNumber:z.string().max(120).optional(),expiryDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),note:z.string().max(500).optional()})).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "documents.manage"); await enterprise.assertPermission(ctx.staffUser.id, "employees.manage"); return enterprise.createEmployeeDocument(ctx.staffUser.id,input); }),
    deleteDocument: hrProcedure.input(z.object({id:z.number().int()})).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "documents.manage"); return enterprise.deleteEmployeeDocument(ctx.staffUser.id,input.id); }),
    penaltyPolicies: hrProcedure.query(async ({ctx}) => { await enterprise.assertPermission(ctx.staffUser.id, "attendance.view"); return enterprise.listPenaltyPolicies(ctx.staffUser.id); }),
    addPenaltyPolicy: hrProcedure.input(z.object({title:z.string().min(2).max(160),category:z.string().min(2).max(80),deductionType:z.enum(["fixed","percentage","days","hours"]),deductionValue:z.number().positive(),note:z.string().max(500).optional()})).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage"); return enterprise.createPenaltyPolicy(ctx.staffUser.id,input); }),
    togglePenaltyPolicy: hrProcedure.input(z.object({id:z.number().int(),active:z.boolean()})).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "attendance.manage"); return enterprise.togglePenaltyPolicy(ctx.staffUser.id,input.id,input.active); }),
    adjustments: payrollAdminProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() })).query(async ({ctx,input}) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.view"); return enterprise.listCompanySalaryAdjustments(ctx.staffUser.id,input.month); }),
    cancelPenalty: payrollAdminProcedure.input(z.object({ id: z.number().int() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "payroll.manage"); return enterprise.cancelSalaryAdjustment(ctx.staffUser.id, input.id); }),
    advances: payrollAdminProcedure.input(z.object({staffAccountId:z.number().int().positive()})).query(async ({ctx,input}) => { await enterprise.assertPermission(ctx.staffUser.id, "advances.manage"); return enterprise.listCompanyAdvances(ctx.staffUser.id,input.staffAccountId); }),
    addAdjustment: payrollAdminProcedure.input(z.object({staffAccountId:z.number().int(),month:z.string().regex(/^\d{4}-\d{2}$/),type:z.enum(["allowance","bonus","incentive","penalty","deduction"]),title:z.string().min(2).max(160),amount:z.number().int().positive().optional(),deductionDays:z.union([z.literal(0.25),z.literal(0.5),z.literal(1),z.literal(2),z.literal(3)]).optional(),note:z.string().max(500).optional()})).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "payroll.manage"); return enterprise.createSalaryAdjustment(ctx.staffUser.id,input); }),
    addAdvance: payrollAdminProcedure.input(z.object({staffAccountId:z.number().int(),amount:z.number().int().positive(),installmentAmount:z.number().int().positive(),startMonth:z.string().regex(/^\d{4}-\d{2}$/),note:z.string().max(500).optional()})).mutation(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "advances.manage"); await enterprise.assertPermission(ctx.staffUser.id, "payroll.manage"); return enterprise.createSalaryAdvance(ctx.staffUser.id,input); }),
    employee360: hrProcedure.input(z.object({staffAccountId:z.number().int()})).query(async ({ctx,input})=>{ await enterprise.assertPermission(ctx.staffUser.id, "employees.view"); return enterprise.listEmployee360(ctx.staffUser.id,input.staffAccountId); }),
  }),
  management: router({
    dashboard: managerProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "dashboard.view"); return enterprise.getManagementDashboard(ctx.staffUser.id, input.month); }),
  }),
  companyAdmin: router({
    overview: companyAdminProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "company.manage"); return enterprise.getCompanyAdminOverview(ctx.staffUser.id); }),
    branches: companyAdminProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "branches.manage"); return enterprise.listCompanyBranches(ctx.staffUser.id); }),
    members: companyAdminProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "roles.manage"); return enterprise.listCompanyMembers(ctx.staffUser.id); }),
    createBranch: companyAdminProcedure.input(z.object({ name:z.string().min(2), address:z.string().min(2), latitude:z.string(), longitude:z.string(), radiusMeters:z.number().int().min(50).max(5000) })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "branches.manage"); return enterprise.createBranch(ctx.staffUser.id,input); }),
    updateBranch: companyAdminProcedure.input(z.object({ branchId:z.number().int(), name:z.string().min(2), address:z.string().min(2), latitude:z.string(), longitude:z.string(), radiusMeters:z.number().int().min(50).max(5000) })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "branches.manage"); return enterprise.updateBranch(ctx.staffUser.id,input.branchId,input); }),
    toggleBranch: companyAdminProcedure.input(z.object({ branchId:z.number().int(), active:z.boolean() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "branches.manage"); return enterprise.toggleBranch(ctx.staffUser.id,input.branchId,input.active); }),
    assignBranch: companyAdminProcedure.input(z.object({ staffAccountId:z.number().int(), branchId:z.number().int().nullable() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "branches.manage"); return enterprise.assignMemberToBranch(ctx.staffUser.id,input.staffAccountId,input.branchId); }),
    updateCompany: companyAdminProcedure.input(z.object({ name:z.string().min(2), legalName:z.string().max(200).optional(), email:z.string().max(320).optional(), phone:z.string().max(32).optional() })).mutation(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "company.manage"); return enterprise.updateCompanyProfile(ctx.staffUser.id,input); }),
    role: managerProcedure.input(z.object({ staffAccountId:z.number().int(), role:z.enum(["owner","hr","manager","supervisor","accountant","employee"]) })).mutation(async ({ ctx,input }) => { await enterprise.assertPermission(ctx.staffUser.id, "roles.manage"); return enterprise.setMemberRole(ctx.staffUser.id,input.staffAccountId,input.role); }),
    permissions: companyAdminProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "roles.manage"); return enterprise.listPermissionMembers(ctx.staffUser.id); }),
    updatePermissions: companyAdminProcedure.input(z.object({ staffAccountId:z.number().int(), permissions:z.record(z.string(), z.boolean()) })).mutation(async ({ ctx,input }) => { await enterprise.assertPermission(ctx.staffUser.id, "roles.manage"); return enterprise.updateMemberPermissions(ctx.staffUser.id,input.staffAccountId,input.permissions as enterprise.PermissionMap); }),
    subscription: staffProcedure.query(({ ctx }) => enterprise.getSubscription(ctx.staffUser.id)),
    changePlan: managerProcedure.input(z.object({ plan:z.enum(["trial","starter","growth","scale"]) })).mutation(async ({ ctx,input }) => { await enterprise.assertPermission(ctx.staffUser.id, "company.manage"); return enterprise.updateSubscription(ctx.staffUser.id,input.plan); }),
    security: staffProcedure.query(({ ctx }) => enterprise.getSecuritySummary(ctx.staffUser.id)),
    payrollAccess: staffProcedure.query(async ({ ctx }) => {
      const membership = await enterprise.getMembership(ctx.staffUser.id);
      const role = membership?.role ?? "employee";
      const canManagePayroll = ["owner", "manager", "hr", "accountant"].includes(role);
      return { role, canManagePayroll };
    }),
  }),
  reports: router({
    month: reportsProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "reports.view"); return enterprise.getMonthlyStaffReports(ctx.staffUser.id, input.month); }),
  }),
  audit: router({
    list: companyAdminProcedure.query(async ({ ctx }) => { await enterprise.assertPermission(ctx.staffUser.id, "audit.view"); return enterprise.listAuditLogs(ctx.staffUser.id); }),
  }),
  selfService: router({
    me: staffProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(({ ctx, input }) => enterprise.getEmployeeSelfService(ctx.staffUser.id, input.month)),
  }),
  exports: router({
    attendanceCsv: reportsProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "reports.export"); await enterprise.assertPermission(ctx.staffUser.id, "reports.view");
      const report = await enterprise.getMonthlyStaffReports(ctx.staffUser.id, input.month);
      return enterprise.toCsv(report.employees.flatMap((e:any) => e.records.map((r:any) => ({ employee:e.name, date:r.date, checkIn:r.checkIn, checkOut:r.checkOut, status:r.status, lateMinutes:r.lateMinutes }))));
    }),
    payrollCsv: payrollProcedure.input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) })).query(async ({ ctx, input }) => { await enterprise.assertPermission(ctx.staffUser.id, "reports.export"); await enterprise.assertPermission(ctx.staffUser.id, "payroll.view");
      const rows = await enterprise.getPayroll(ctx.staffUser.id, input.month);
      const staff = await enterprise.listCompanyStaff(ctx.staffUser.id);
      const names = new Map(staff.map((member:any) => [Number(member.id), member.name]));
      return enterprise.toCsv(rows.map((r:any) => ({ employee:names.get(Number(r.staffAccountId)) ?? `EMP-${r.staffAccountId}`, staffAccountId:r.staffAccountId, month:r.month, baseSalary:r.baseSalary, allowances:r.allowances, bonuses:r.bonuses, grossSalary:r.grossSalary, overtime:r.overtime, absenceDeduction:r.absenceDeduction, lateDeduction:r.lateDeduction, earlyDeduction:r.earlyDeduction, otherDeductions:r.otherDeductions, advances:r.advances, socialInsurance:r.employeeSocialInsurance, incomeTax:r.employeeIncomeTax, netSalary:r.netSalary, status:r.status })));
    }),
  }),
});

export type AppRouter = typeof appRouter;
