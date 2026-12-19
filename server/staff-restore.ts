import { and, eq } from "drizzle-orm";
import { getDb } from "./db";
import { companyMembers, staffAccounts, staffSessions, auditLogs } from "../drizzle/schema";

/** Restore the same archived account; all historical business records remain untouched. */
export async function restoreStaffAccount(id:number, actorId:number, companyId:number, employmentStartedOn:string) {
  const parsed = new Date(`${employmentStartedOn}T12:00:00Z`);
  const today = new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(employmentStartedOn) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10)!==employmentStartedOn || employmentStartedOn>today) throw new Error("تاريخ العودة غير صحيح أو مستقبلي.");
  const db=await getDb(); if(!db) throw new Error("Database not available");
  return db.transaction(async tx=>{
    const member=(await tx.select().from(companyMembers).where(and(eq(companyMembers.staffAccountId,id),eq(companyMembers.companyId,companyId))).limit(1).for("update"))[0];
    if(!member || member.role==="owner" || id===actorId) throw new Error("لا يمكن استعادة هذا الحساب.");
    const staff=(await tx.select().from(staffAccounts).where(eq(staffAccounts.id,id)).limit(1).for("update"))[0];
    if(!staff) throw new Error("الموظف غير موجود.");
    if(!staff.employmentEndedOn) throw new Error("الموظف ليس موجودًا في الأرشيف.");
    if(staff.employmentStartedOn && employmentStartedOn<staff.employmentStartedOn) throw new Error("تاريخ العودة لا يمكن أن يسبق تاريخ بدء العمل الأصلي.");
    await tx.update(staffAccounts).set({active:true,employmentStartedOn,employmentEndedOn:null,updatedAt:new Date()}).where(eq(staffAccounts.id,id));
    await tx.delete(staffSessions).where(eq(staffSessions.staffAccountId,id));
    await tx.insert(auditLogs).values({staffAccountId:actorId,companyId,action:"staff.restored",entity:"staff",entityId:String(id),metadata:JSON.stringify({name:staff.name,previousEmploymentEndedOn:staff.employmentEndedOn,employmentStartedOn})});
    return {id:staff.id,name:staff.name,employmentStartedOn};
  });
}
