import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { showAlert } from "@/lib/alert";
import { ScreenContainer } from "@/components/screen-container";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { useAppData, type RequestType } from "@/lib/app-data";
import { trpc } from "@/lib/trpc";

const requestPalette: Record<string, { bg: string; text: string }> = { "قيد المراجعة": { bg: "#F5E7E2", text: "#B8794A" }, مقبول: { bg: "#EAF1F8", text: "#75282E" }, مرفوض: { bg: "#F5EFE7", text: "#5C1F25" }, مستثنى: { bg: "#F2F5F8", text: "#806F68" } };

export default function RequestsScreen() {
  const { role, requests, staffMembers, submitRequest, refresh } = useAppData();
  const { width } = useWindowDimensions();
  const compact = width < 600;
  const reviewRequest = trpc.requests.review.useMutation();
  const waiveAttendance = trpc.requests.waiveAttendance.useMutation();
  const reviewAttendanceException = trpc.requests.reviewAttendanceException.useMutation();
  const cancelPenalty = trpc.requests.cancelPenalty.useMutation();
  const currentYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Cairo", year: "numeric" }).format(new Date()));
  const leaveBalance = trpc.leave.balance.useQuery({ year: currentYear });
  const [modalOpen, setModalOpen] = useState(false);
  const [type, setType] = useState<RequestType>("إجازة");
  const initialDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
  const canManageDeductions = role === "owner" || role === "manager";
  const [activeTab, setActiveTab] = useState<"requests" | "deductions">("requests");
  const [deductionMonth, setDeductionMonth] = useState(initialDate.slice(0, 7));
  const [monthPickerOpen, setMonthPickerOpen] = useState(false);
  const [pickerYear, setPickerYear] = useState(Number(initialDate.slice(0, 4)));
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const approvedAttendance = trpc.requests.listPenaltyRequests.useQuery({ month: deductionMonth }, { enabled: canManageDeductions && activeTab === "deductions", retry: false });
  const approvedDeductions = [
    ...(approvedAttendance.data ?? []).filter(item => item.status === "معتمد").map(item => ({ ...item, source: "attendance" as const, adjustmentId: undefined as number | undefined })),
    ...requests.filter(item => item.source === "penalty" && item.from.slice(0, 7) === deductionMonth).map(item => ({ id: item.id, staffAccountId: item.staffAccountId!, staffName: item.staffName, fromDate: item.from, title: item.reason, minutes: 0, exceptionKind: undefined, source: "penalty" as const, adjustmentId: item.adjustmentId })),
  ].sort((a, b) => b.fromDate.localeCompare(a.fromDate));
  const monthLabel = (month: string) => new Intl.DateTimeFormat("ar-EG", { month: "long", year: "numeric" }).format(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1));
  async function cancelApprovedDeduction(item: (typeof approvedDeductions)[number]) {
    if (cancellingId) return;
    setCancellingId(String(item.id));
    try {
      if (item.source === "penalty") await cancelPenalty.mutateAsync({ id: Number(item.adjustmentId) });
      else await reviewAttendanceException.mutateAsync({ staffAccountId: item.staffAccountId, date: item.fromDate, kind: item.exceptionKind as "late" | "early" | "absence", action: "cancel" });
      await Promise.all([approvedAttendance.refetch(), refresh()]);
      showAlert("تم إلغاء الخصم", "تم إلغاء الخصم من حساب الموظف قبل اعتماد المسير.");
    } catch (error) {
      showAlert("تعذر إلغاء الخصم", error instanceof Error ? error.message : "حدث خطأ أثناء إلغاء الخصم.");
    } finally { setCancellingId(null); }
  }
  const [from, setFrom] = useState(initialDate);
  const [to, setTo] = useState(initialDate);
  const [hours, setHours] = useState("1");
  const [reason, setReason] = useState("");
  const [selectedRequest, setSelectedRequest] = useState<(typeof requests)[number] | null>(null);
  const [activeFilter, setActiveFilter] = useState<"الكل" | "قيد المراجعة" | "مقبول" | "مرفوض">("الكل");
  const [selectedStaffId, setSelectedStaffId] = useState("all");
  const [staffPickerOpen, setStaffPickerOpen] = useState(false);
  // The request filter should list currently employed staff only; archived staff remain in historical requests.
  const activeStaffMembers = staffMembers.filter(member => member.active !== false && !member.employmentEndedOn);
  const selectedStaff = activeStaffMembers.find(member => member.id === selectedStaffId);
  const employeeRequests = requests.filter((request:any) => selectedStaffId === "all" || String(request.staffAccountId ?? "") === selectedStaffId);
  const filteredRequests = employeeRequests.filter((request:any) => activeFilter === "الكل" || request.status === activeFilter);
  const isLeaveType = type === "إجازة" || type === "إجازة مرضية" || type === "إجازة طارئة";
  const pendingCount = employeeRequests.filter((r:any) => r.status === "قيد المراجعة").length;
  const approvedCount = employeeRequests.filter((r:any) => r.status === "مقبول").length;
  const annualRemaining = Math.max(0, (leaveBalance.data?.annualDays ?? 21) - (leaveBalance.data?.annualUsed ?? 0));
  const smartRequestInsight = pendingCount > 0
    ? { title: "عندك طلبات قيد المراجعة", text: `يوجد ${pendingCount} طلب يحتاج قرار أو متابعة.` }
    : annualRemaining <= 3
      ? { title: "رصيد الإجازات قرب يخلص", text: `المتبقي من الإجازة السنوية ${annualRemaining} أيام.` }
      : approvedCount > 0
        ? { title: "الطلبات ماشية بشكل طبيعي", text: `تم اعتماد ${approvedCount} طلب حتى الآن، ولا توجد طلبات معلقة.` }
        : { title: "مركز الطلبات جاهز", text: "مفيش طلبات معلقة حاليًا. تقدر تنشئ طلب جديد من هنا." };

  async function saveRequest() {
    if (!reason.trim()) { showAlert("بيانات ناقصة", "اكتب سبب الطلب أولًا."); return; }
    try {
      await submitRequest({ type, from, to: type === "إذن" ? from : to, reason, hours: type === "إذن" ? Number(hours) : undefined });
    } catch (error) {
      showAlert("تعذر إرسال الطلب", error instanceof Error ? error.message : "حدث خطأ غير متوقع.");
      return;
    }
    setReason(""); setModalOpen(false);
    showAlert("تم إرسال الطلب", "سيظهر للمدير للمراجعة والاعتماد.");
  }

  return <ScreenContainer><ScrollView contentContainerStyle={[styles.content, compact && styles.contentCompact]} showsVerticalScrollIndicator={false}>
    <View style={[styles.header, compact && styles.headerCompact]}><View><Text style={styles.eyebrow}>طلباتك وموافقاتك</Text><Text style={styles.title}>الطلبات</Text><Text style={styles.subtitle}>إجازات وأذونات</Text></View><Pressable onPress={() => setModalOpen(true)} style={[styles.addButton, compact && styles.addButtonCompact]}><Text style={styles.addButtonText}>+ طلب جديد</Text></Pressable></View>
    {canManageDeductions && <View style={styles.subTabs}>{([{ key: "requests", label: "الطلبات" }, { key: "deductions", label: "الخصومات المعتمدة" }] as const).map(tab => <Pressable key={tab.key} onPress={() => setActiveTab(tab.key)} style={[styles.subTab, activeTab === tab.key && styles.subTabActive]}><Text style={[styles.subTabText, activeTab === tab.key && styles.subTabTextActive]}>{tab.label}</Text></Pressable>)}</View>}
    {canManageDeductions && activeTab === "deductions" ? <>
      <Pressable style={styles.monthSelector} onPress={() => { setPickerYear(Number(deductionMonth.slice(0, 4))); setMonthPickerOpen(true); }}><Text style={styles.sectionTitle}>{monthLabel(deductionMonth)} ▾</Text><Text style={styles.sectionHint}>اختيار شهر الخصومات</Text></Pressable>
      <Text style={styles.sectionHint}>يمكن إلغاء الخصم قبل اعتماد مسير الموظف فقط.</Text>
      {approvedAttendance.isPending ? <Text style={styles.empty}>جاري تحميل الخصومات...</Text> : approvedAttendance.isError ? <View><Text style={styles.empty}>تعذر تحميل الخصومات.</Text><Pressable onPress={() => approvedAttendance.refetch()} style={styles.detailsButton}><Text style={styles.detailsButtonText}>إعادة المحاولة</Text></Pressable></View> : <>
        <Text style={styles.sectionTitle}>الخصومات المعتمدة ({approvedDeductions.length})</Text>
        {approvedDeductions.map(item => <View key={`${item.source}-${item.id}`} style={styles.requestCard}>
          <View style={styles.requestTop}><Text style={styles.staffName}>{item.staffName ?? "موظف"}</Text><Text style={styles.statusText}>معتمد</Text></View>
          <Text style={styles.requestType}>{item.title}</Text><Text style={styles.requestDates}>{item.source === "penalty" ? monthLabel(deductionMonth) : item.fromDate}{item.minutes ? ` · ${item.minutes} دقيقة` : ""}</Text>
          <Pressable disabled={cancellingId !== null} onPress={() => cancelApprovedDeduction(item)} style={[styles.cancelAction, cancellingId !== null && { opacity: 0.5 }]}><Text style={styles.cancelActionText}>{cancellingId === String(item.id) ? "جاري الإلغاء..." : "إلغاء الخصم المعتمد"}</Text></Pressable>
        </View>)}
        {approvedDeductions.length === 0 && <Text style={styles.empty}>لا توجد خصومات معتمدة في الشهر المحدد.</Text>}
      </>}
    </> : <>
    <View style={styles.smartInsight}>
      <View style={styles.smartInsightIcon}><Text style={styles.smartInsightIconText}>✦</Text></View>
      <View style={styles.smartInsightCopy}>
        <Text style={styles.smartInsightEyebrow}>SMART REQUEST INSIGHT</Text>
        <Text style={styles.smartInsightTitle}>{smartRequestInsight.title}</Text>
        <Text style={styles.smartInsightText}>{smartRequestInsight.text}</Text>
      </View>
    </View>
    <View style={styles.requestsHero}>
      <View style={styles.requestsHeroIcon}><IconSymbol name="doc.text" size={22} color="#FFFFFF" /></View>
      <View style={styles.requestsHeroCopy}><Text style={styles.requestsHeroTitle}>مركز الطلبات</Text><Text style={styles.requestsHeroText}>قدّم طلبك وتابع حالته من مكان واحد.</Text></View>
      <View style={styles.requestsHeroBadge}><Text style={styles.requestsHeroNumber}>{employeeRequests.length}</Text><Text style={styles.requestsHeroLabel}>طلبات</Text></View>
    </View>
    <View style={styles.infoRow}>
      <View style={[styles.info, styles.infoHalf]}><Text style={styles.infoTitle}>رصيد الإجازات السنوية</Text><Text style={styles.infoValue}>{Math.max(0,(leaveBalance.data?.annualDays??21)-(leaveBalance.data?.annualUsed??0))} <Text style={styles.infoUnit}>أيام</Text></Text><Text style={styles.infoHint}>من أصل {leaveBalance.data?.annualDays??21} يوم.</Text></View>
      <View style={[styles.info, styles.infoHalf, styles.infoSick]}><Text style={[styles.infoTitle, styles.infoTitleSick]}>رصيد الإجازات المرضية</Text><Text style={[styles.infoValue, styles.infoValueSick]}>{Math.max(0,(leaveBalance.data?.sickDays??14)-(leaveBalance.data?.sickUsed??0))} <Text style={[styles.infoUnit, styles.infoUnitSick]}>أيام</Text></Text><Text style={[styles.infoHint, styles.infoHintSick]}>من أصل {leaveBalance.data?.sickDays??14} يوم.</Text></View>
    </View>
    <View style={styles.emergencyInfo}><View><Text style={styles.emergencyTitle}>الإجازات الطارئة</Text><Text style={styles.emergencyHint}>رصيد مستقل للطلبات الطارئة.</Text></View><Text style={styles.emergencyValue}>{Math.max(0,(leaveBalance.data?.emergencyDays??6)-(leaveBalance.data?.emergencyUsed??0))} <Text style={styles.emergencyUnit}>أيام</Text></Text></View>
    <View style={styles.statsRow}>
<View style={styles.stat}><Text style={styles.statValue}>{employeeRequests.length}</Text><Text style={styles.statLabel}>إجمالي</Text></View>
<View style={styles.stat}><Text style={styles.statValue}>{employeeRequests.filter(r => r.status === "قيد المراجعة").length}</Text><Text style={styles.statLabel}>قيد المراجعة</Text></View>
<View style={styles.stat}><Text style={styles.statValue}>{employeeRequests.filter(r => r.status === "مقبول").length}</Text><Text style={styles.statLabel}>مقبول</Text></View>
<View style={styles.stat}><Text style={styles.statValue}>{employeeRequests.filter(r => r.status === "مرفوض").length}</Text><Text style={styles.statLabel}>مرفوض</Text></View>
</View>
<View style={styles.sectionHead}><View><Text style={styles.sectionTitle}>سجل الطلبات</Text><Text style={styles.sectionHint}>اضغط على الطلب لعرض التفاصيل</Text></View></View>
    <Pressable onPress={() => setStaffPickerOpen(true)} style={styles.staffFilter}>
      <Text style={styles.staffFilterLabel}>عرض طلبات الموظف</Text>
      <Text style={styles.staffFilterValue}>{selectedStaff?.name ?? "كل الموظفين"} ▾</Text>
    </Pressable>
    <View style={styles.filters}>{["الكل","قيد المراجعة","مقبول","مرفوض"].map(item => <Pressable key={item} onPress={() => setActiveFilter(item as typeof activeFilter)} style={[styles.filterChip, activeFilter === item && styles.filterChipActive]}><Text style={[styles.filterText, activeFilter === item && styles.filterTextActive]}>{item}</Text></Pressable>)}</View>
    {filteredRequests.map((request:any) => {
      const palette = requestPalette[request.status] ?? requestPalette["قيد المراجعة"];
      const isManagerException = role !== "employee" && request.source && request.source !== "request";
      return <View key={request.id} style={styles.requestCard}>
        <View style={styles.requestTop}><View style={[styles.statusBadge, { backgroundColor: palette.bg }]}><Text style={[styles.statusText, { color: palette.text }]}>{request.status}</Text></View><Text style={styles.requestType}>{request.type}</Text></View>
        {request.staffName ? <Text style={styles.staffName}>{request.staffName}</Text> : null}
        <Text style={styles.requestDates}>{request.type === "أوفر تايم" ? request.from + " · " + (request.hours ?? 0) + " ساعة" : request.from + (request.to !== request.from ? " — " + request.to : "")}</Text>
        <Text style={styles.reason}>{request.reason}</Text><Pressable onPress={() => setSelectedRequest(request)} style={styles.detailsButton}><Text style={styles.detailsButtonText}>عرض التفاصيل</Text></Pressable>
        {role !== "employee" && request.source === "request" && request.status === "قيد المراجعة" ? <View style={styles.actionRow}>
          <Pressable disabled={reviewRequest.isPending} onPress={async()=>{await reviewRequest.mutateAsync({id:Number(request.id),status:"مقبول"});await refresh();}} style={styles.acceptButton}><Text style={styles.acceptText}>اعتماد</Text></Pressable>
          <Pressable disabled={reviewRequest.isPending} onPress={async()=>{await reviewRequest.mutateAsync({id:Number(request.id),status:"مرفوض"});await refresh();}} style={styles.rejectButton}><Text style={styles.rejectText}>رفض</Text></Pressable>
        </View> : null}
        {isManagerException && request.source === "attendance" && request.status === "قيد المراجعة" ? <View style={styles.actionRow}>
          <Pressable disabled={reviewAttendanceException.isPending} onPress={async()=>{try{await reviewAttendanceException.mutateAsync({staffAccountId:Number(request.staffAccountId),date:String(request.fromDate),kind:request.exceptionKind,action:"approve"});await refresh();showAlert("تم اعتماد الخصم","تم اعتماد مخالفة الحضور وسيتم احتسابها في المرتب.");}catch(error){showAlert("تعذر اعتماد الخصم",error instanceof Error?error.message:"حدث خطأ أثناء اعتماد الخصم.");}}} style={styles.acceptButton}><Text style={styles.acceptText}>{reviewAttendanceException.isPending?"جاري التنفيذ...":"اعتماد الخصم"}</Text></Pressable>
          <Pressable disabled={reviewAttendanceException.isPending} onPress={async()=>{try{await reviewAttendanceException.mutateAsync({staffAccountId:Number(request.staffAccountId),date:String(request.fromDate),kind:request.exceptionKind,action:"cancel"});await refresh();showAlert("تم رفض الخصم","تم رفض الخصم ولن يتم احتسابه في المرتب.");}catch(error){showAlert("تعذر رفض الخصم",error instanceof Error?error.message:"حدث خطأ أثناء إلغاء الخصم.");}}} style={styles.cancelAction}><Text style={styles.cancelActionText}>{reviewAttendanceException.isPending?"جاري التنفيذ...":"إلغاء الخصم"}</Text></Pressable>
        </View> : null}
        {isManagerException && request.source === "penalty" ? <View style={styles.actionRow}>
          <Pressable disabled={cancelPenalty.isPending} onPress={async()=>{await cancelPenalty.mutateAsync({id:Number(request.adjustmentId)});await refresh();}} style={styles.cancelAction}><Text style={styles.cancelActionText}>إلغاء الجزاء</Text></Pressable>
        </View> : null}
      </View>;
    })}
    {filteredRequests.length === 0 && <Text style={styles.empty}>{employeeRequests.length === 0 ? (selectedStaffId === "all" ? "لم يتم تسجيل أي طلبات بعد." : "لا توجد طلبات لهذا الموظف.") : `لا توجد طلبات بحالة ${activeFilter}.`}</Text>}
    </>}
  </ScrollView>
  <Modal visible={staffPickerOpen} transparent animationType="slide" onRequestClose={() => setStaffPickerOpen(false)}><View style={styles.modalBackdrop}><View style={styles.modal}><View style={styles.detailHead}><Text style={styles.detailTitle}>اختيار الموظف</Text><Pressable onPress={() => setStaffPickerOpen(false)}><Text style={styles.closeText}>إغلاق</Text></Pressable></View><ScrollView style={{ maxHeight: 420 }}><Pressable onPress={() => { setSelectedStaffId("all"); setStaffPickerOpen(false); }} style={[styles.staffOption, selectedStaffId === "all" && styles.staffOptionActive]}><Text style={[styles.staffOptionText, selectedStaffId === "all" && styles.staffOptionTextActive]}>كل الموظفين</Text></Pressable>{activeStaffMembers.slice().sort((a,b) => a.name.localeCompare(b.name, "ar")).map(member => <Pressable key={member.id} onPress={() => { setSelectedStaffId(member.id); setStaffPickerOpen(false); }} style={[styles.staffOption, selectedStaffId === member.id && styles.staffOptionActive]}><Text style={[styles.staffOptionText, selectedStaffId === member.id && styles.staffOptionTextActive]}>{member.name}</Text></Pressable>)}</ScrollView></View></View></Modal>
  <Modal visible={monthPickerOpen} transparent animationType="slide" onRequestClose={() => setMonthPickerOpen(false)}><View style={styles.modalBackdrop}><View style={styles.modal}><View style={styles.detailHead}><Text style={styles.detailTitle}>اختيار الشهر</Text><Pressable onPress={() => setMonthPickerOpen(false)}><Text style={styles.closeText}>إغلاق</Text></Pressable></View><View style={styles.yearRow}><Pressable onPress={() => setPickerYear(year => year - 1)} style={styles.filterChip}><Text>السنة السابقة</Text></Pressable><Text style={styles.sectionTitle}>{pickerYear}</Text><Pressable onPress={() => setPickerYear(year => year + 1)} style={styles.filterChip}><Text>السنة التالية</Text></Pressable></View><View style={styles.monthGrid}>{Array.from({ length: 12 }, (_, index) => `${pickerYear}-${String(index + 1).padStart(2, "0")}`).map(month => <Pressable key={month} onPress={() => { setDeductionMonth(month); setMonthPickerOpen(false); }} style={[styles.monthChip, deductionMonth === month && styles.filterChipActive]}><Text style={[styles.filterText, deductionMonth === month && styles.filterTextActive]}>{new Intl.DateTimeFormat("ar-EG", { month: "long" }).format(new Date(pickerYear, Number(month.slice(5)) - 1, 1))}</Text></Pressable>)}</View></View></View></Modal>
  <Modal visible={Boolean(selectedRequest)} transparent animationType="slide" onRequestClose={() => setSelectedRequest(null)}><View style={styles.modalBackdrop}><View style={styles.detailModal}><View style={styles.detailHead}><Text style={styles.detailTitle}>تفاصيل الطلب</Text><Pressable onPress={() => setSelectedRequest(null)}><Text style={styles.closeText}>إغلاق</Text></Pressable></View>{selectedRequest && <><Text style={styles.detailType}>{selectedRequest.type}</Text><Text style={styles.detailDates}>{selectedRequest.type === "أوفر تايم" ? `${selectedRequest.from} · ${selectedRequest.hours ?? 0} ساعة` : `${selectedRequest.from} إلى ${selectedRequest.to}`}</Text><View style={styles.detailStatus}><Text style={styles.detailStatusText}>{selectedRequest.status}</Text></View><Text style={styles.detailLabel}>سبب الطلب</Text><Text style={styles.detailReason}>{selectedRequest.reason}</Text><View style={styles.timeline}><Text style={styles.timelineTitle}>حالة المعالجة</Text><Text style={styles.timelineText}>{selectedRequest.status === "قيد المراجعة" ? "الطلب في انتظار مراجعة المدير." : selectedRequest.status === "مقبول" ? "تمت مراجعة الطلب واعتماده." : "تمت مراجعة الطلب ورفضه."}</Text></View></>}</View></View></Modal>
  <Modal visible={modalOpen} transparent animationType="slide" onRequestClose={() => setModalOpen(false)}><View style={styles.modalBackdrop}><View style={styles.modal}><View style={styles.modalHeader}><Pressable onPress={() => setModalOpen(false)}><Text style={styles.close}>إلغاء</Text></Pressable><Text style={styles.modalTitle}>طلب جديد</Text></View><Text style={styles.fieldLabel}>نوع الطلب</Text><View style={styles.typeRow}>{(["إجازة", "إجازة مرضية", "إجازة طارئة", "إذن"] as RequestType[]).map((item) => <Pressable key={item} onPress={() => setType(item)} style={[styles.typeChip, type === item && styles.typeChipActive]}><Text style={[styles.typeChipText, type === item && styles.typeChipTextActive]}>{item}</Text></Pressable>)}</View><Text style={styles.fieldLabel}>التاريخ</Text><TextInput value={from} onChangeText={(value) => { setFrom(value); if (type === "إذن") setTo(value); }} placeholder="YYYY-MM-DD" style={styles.input} />{type !== "إذن" ? <><Text style={styles.fieldLabel}>إلى</Text><TextInput value={to} onChangeText={setTo} placeholder="YYYY-MM-DD" style={styles.input} /></> : <><Text style={styles.fieldLabel}>مدة الإذن</Text><View style={styles.typeRow}>{["0.5", "1", "1.5", "2", "3"].map((item) => <Pressable key={item} onPress={() => setHours(item)} style={[styles.typeChip, hours === item && styles.typeChipActive]}><Text style={[styles.typeChipText, hours === item && styles.typeChipTextActive]}>{item === "0.5" ? "نصف ساعة" : `${item} ساعة`}</Text></Pressable>)}</View></>}<Text style={styles.fieldLabel}>السبب</Text><TextInput value={reason} onChangeText={setReason} placeholder="اكتب سبب الطلب" multiline style={[styles.input, styles.textArea]} /><Pressable onPress={saveRequest} style={styles.submitButton}><Text style={styles.submitText}>إرسال للمراجعة</Text></Pressable></View></View></Modal>
  </ScreenContainer>;
}

const styles = StyleSheet.create<any>({
  subTabs: { flexDirection: "row-reverse", backgroundColor: "#F2F5F8", borderRadius: 14, padding: 5, gap: 5 },
  subTab: { flex: 1, paddingVertical: 12, alignItems: "center", borderRadius: 10 },
  subTabActive: { backgroundColor: "#75282E" }, subTabText: { color: "#75282E", fontWeight: "800", fontSize: 13 }, subTabTextActive: { color: "#FFFFFF" },
  monthSelector: { padding: 16, borderRadius: 16, borderWidth: 1, borderColor: "#E9DED0", backgroundColor: "#FFFFFF", gap: 5 },
  yearRow: { flexDirection: "row-reverse", justifyContent: "space-between", alignItems: "center", marginVertical: 20 },
  monthGrid: { flexDirection: "row-reverse", flexWrap: "wrap", gap: 8 }, monthChip: { width: "30%", paddingVertical: 14, alignItems: "center", borderRadius: 10, backgroundColor: "#F2F5F8" },
  actionRow: { flexDirection: "row-reverse", gap: 10, marginTop: 12 },
  acceptButton: { flex: 1, minHeight: 48, backgroundColor: "#75282E", borderRadius: 13, paddingVertical: 12, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: "#75282E", elevation: 2 },
  acceptText: { color: "#FFFFFF", fontSize: 13, fontWeight: "900" },
  rejectButton: { flex: 1, minHeight: 48, backgroundColor: "#FFF5F5", borderRadius: 13, paddingVertical: 12, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: "#D64545" },
  rejectText: { color: "#B42318", fontSize: 13, fontWeight: "900" },
  cancelAction: { flex: 1, minHeight: 48, backgroundColor: "#FFF5F5", borderRadius: 13, paddingVertical: 12, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: "#D64545" },
  cancelActionText: { color: "#B42318", fontSize: 13, fontWeight: "900" },

  detailModal:{backgroundColor:"#FFFFFF",borderTopLeftRadius:26,borderTopRightRadius:26,padding:20,gap:10},detailHead:{flexDirection:"row-reverse",justifyContent:"space-between",alignItems:"center"},detailTitle:{color:"#332A26",fontSize:20,fontWeight:"900"},closeText:{color:"#75282E",fontSize:11},detailType:{color:"#75282E",fontSize:18,fontWeight:"800",textAlign:"right"},detailDates:{color:"#806F68",fontSize:12,textAlign:"right"},detailStatus:{alignSelf:"flex-end",backgroundColor:"#F5E7E2",borderRadius:99,paddingHorizontal:12,paddingVertical:6},detailStatusText:{color:"#B8794A",fontSize:10,fontWeight:"800"},detailLabel:{color:"#806F68",fontSize:10,fontWeight:"700",textAlign:"right",marginTop:10},detailReason:{color:"#332A26",fontSize:13,lineHeight:20,textAlign:"right"},timeline:{backgroundColor:"#332A26",borderRadius:14,padding:13,marginTop:8},timelineTitle:{color:"#FFFFFF",fontSize:12,fontWeight:"800",textAlign:"right"},timelineText:{color:"#E9DED0",fontSize:11,lineHeight:18,textAlign:"right",marginTop:4},
  smartInsight:{backgroundColor:"#FFFCF4",borderRadius:18,padding:15,borderWidth:1,borderColor:"#E9DED0",flexDirection:"row-reverse",alignItems:"center",gap:11},
  smartInsightIcon:{width:40,height:40,borderRadius:13,backgroundColor:"#75282E",alignItems:"center",justifyContent:"center"},
  smartInsightIconText:{color:"#FFFFFF",fontSize:18,fontWeight:"900"},
  smartInsightCopy:{flex:1},
  smartInsightEyebrow:{color:"#806F68",fontSize:9,fontWeight:"900",letterSpacing:1,textAlign:"right"},
  smartInsightTitle:{color:"#75282E",fontSize:14,fontWeight:"900",textAlign:"right",marginTop:2},
  smartInsightText:{color:"#806F68",fontSize:10,fontWeight:"600",textAlign:"right",lineHeight:17,marginTop:2},
  requestsHero: { backgroundColor: "#75282E", borderRadius: 23, padding: 18, flexDirection: "row-reverse", alignItems: "center", gap: 12 },
  requestsHeroIcon: { width: 45, height: 45, borderRadius: 14, backgroundColor: "#75282E", alignItems: "center", justifyContent: "center" },
  requestsHeroCopy: { flex: 1 },
  requestsHeroTitle: { color: "#FFFFFF", fontSize: 16, fontWeight: "800", textAlign: "right" },
  requestsHeroText: { color: "#E9DED0", fontSize: 10, marginTop: 3, textAlign: "right" },
  requestsHeroBadge: { alignItems: "center" },
  requestsHeroNumber: { color: "#B8794A", fontSize: 24, fontWeight: "900" },
  requestsHeroLabel: { color: "#806F68", fontSize: 9 },
  emergencyInfo: { flexDirection:"row-reverse", alignItems:"center", justifyContent:"space-between", padding:16, marginTop:10, borderRadius:18, backgroundColor:"#FFFCF4", borderWidth:1, borderColor:"#E9DED0" }, emergencyTitle: { color:"#75282E", fontSize:14, fontWeight:"800", textAlign:"right" }, emergencyHint: { color:"#806F68", fontSize:11, marginTop:3, textAlign:"right" }, emergencyValue: { color:"#75282E", fontSize:24, fontWeight:"900" }, emergencyUnit: { fontSize:12, fontWeight:"700" },
  content: { padding: 20, paddingBottom: 40, gap: 17 }, contentCompact: { padding: 14, paddingBottom: 30, gap: 12 }, headerCompact: { alignItems: "flex-start" }, addButtonCompact: { paddingHorizontal: 11, paddingVertical: 9 }, header: { flexDirection: "row-reverse", justifyContent: "space-between", alignItems: "center" }, eyebrow: { color: "#806F68", fontSize: 13, textAlign: "right" }, title: { color: "#332A26", fontSize: 27, fontWeight: "800", marginTop: 5, textAlign: "right" }, subtitle: { color: "#806F68", fontSize: 12, marginTop: 5, textAlign: "right" }, addButton: { backgroundColor: "#75282E", borderRadius: 14, paddingHorizontal: 14, paddingVertical: 11 }, addButtonText: { color: "#FFFFFF", fontSize: 12, fontWeight: "800" }, info: { backgroundColor: "#F2F5F8", borderRadius: 18, padding: 17, borderWidth: 1, borderColor: "#E9DED0" }, infoRow: { flexDirection: "row-reverse", gap: 10 }, infoHalf: { flex: 1 }, infoSick: { backgroundColor: "#F5EFE7", borderColor: "#5C1F25" }, infoTitleSick: { color: "#5C1F25" }, infoValueSick: { color: "#5C1F25" }, infoUnitSick: { color: "#5C1F25" }, infoHintSick: { color: "#5C1F25" }, infoTitle: { color: "#B8794A", fontSize: 13, textAlign: "right" }, infoValue: { color: "#75282E", fontSize: 30, fontWeight: "800", textAlign: "right", marginTop: 4 }, infoUnit: { color: "#B8794A", fontSize: 12, fontWeight: "500" }, infoHint: { color: "#75282E", fontSize: 11, marginTop: 4, textAlign: "right" }, sectionTitle: { color: "#332A26", fontSize: 18, fontWeight: "800", textAlign: "right" }, detailsButton:{alignSelf:"flex-end",marginTop:10,paddingHorizontal:10,paddingVertical:6,borderRadius:9,backgroundColor:"#FFFCF4"},detailsButtonText:{color:"#B8794A",fontSize:10,fontWeight:"800"}, requestCard: { backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: "#E9DED0", borderRadius: 20, padding: 16, shadowColor: "#5C1F25", shadowOpacity: 0.05, shadowRadius: 12, elevation: 2 }, requestTop: { flexDirection: "row-reverse", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }, requestType: { color: "#332A26", fontSize: 15, fontWeight: "800" }, statusBadge: { borderRadius: 9, paddingHorizontal: 9, paddingVertical: 5 }, statusText: { fontSize: 10, fontWeight: "800" }, requestDates: { color: "#B8794A", fontSize: 12, fontWeight: "700", marginTop: 12, textAlign: "right" }, reason: { color: "#806F68", fontSize: 11, marginTop: 7, lineHeight: 18, textAlign: "right" }, statsRow: { flexDirection: "row-reverse", gap: 7 }, stat: { flex: 1, backgroundColor: "#FFFFFF", borderRadius: 16, padding: 12, borderWidth: 1, borderColor: "#E9DED0" }, statValue: { color: "#75282E", fontSize: 21, fontWeight: "900", textAlign: "right" }, statLabel: { color: "#806F68", fontSize: 9, marginTop: 3, textAlign: "right" }, sectionHead: { flexDirection: "row-reverse", justifyContent: "space-between", alignItems: "center" }, sectionHint: { color: "#A8968A", fontSize: 10, marginTop: 3, textAlign: "right" }, filters: { flexDirection: "row-reverse", gap: 7, flexWrap: "wrap" }, filterChip: { backgroundColor: "#FFFCF4", borderWidth: 1, borderColor: "#E0E6ED", borderRadius: 11, paddingHorizontal: 11, paddingVertical: 7 }, filterChipActive: { backgroundColor: "#75282E", borderColor: "#75282E" }, filterText: { color: "#806F68", fontSize: 10, fontWeight: "700" }, filterTextActive: { color: "#FFFFFF" }, empty: { color: "#806F68", textAlign: "center", padding: 25 }, modalBackdrop: { flex: 1, backgroundColor: "rgba(15,23,42,0.45)", justifyContent: "flex-end" }, modal: { backgroundColor: "#FFFFFF", borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: 20, paddingBottom: 35 }, modalHeader: { flexDirection: "row-reverse", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }, close: { color: "#806F68", fontSize: 13 }, modalTitle: { color: "#332A26", fontSize: 20, fontWeight: "800" }, fieldLabel: { color: "#A8968A", fontSize: 12, fontWeight: "700", marginTop: 10, marginBottom: 6, textAlign: "right" }, typeRow: { flexDirection: "row-reverse", gap: 8 }, typeChip: { borderWidth: 1, borderColor: "#806F68", borderRadius: 12, paddingHorizontal: 13, paddingVertical: 9 }, typeChipActive: { backgroundColor: "#F5E7E2", borderColor: "#75282E" }, typeChipText: { color: "#806F68", fontSize: 12 }, typeChipTextActive: { color: "#75282E", fontWeight: "800" }, input: { borderWidth: 1, borderColor: "#806F68", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11, color: "#332A26", textAlign: "right", fontSize: 13 }, textArea: { height: 68, textAlignVertical: "top" }, submitButton: { backgroundColor: "#75282E", borderRadius: 14, paddingVertical: 14, alignItems: "center", marginTop: 18 }, submitText: { color: "#FFFFFF", fontWeight: "800" },
  staffName:{color:"#75282E",fontSize:11,fontWeight:"900",textAlign:"right",marginTop:4},
  staffFilter:{backgroundColor:"#FFFFFF",borderWidth:1,borderColor:"#E9DED0",borderRadius:15,padding:14,gap:5},staffFilterLabel:{color:"#806F68",fontSize:10,fontWeight:"700",textAlign:"right"},staffFilterValue:{color:"#75282E",fontSize:14,fontWeight:"900",textAlign:"right"},staffOption:{paddingVertical:14,paddingHorizontal:12,borderBottomWidth:1,borderBottomColor:"#F0E8E0",borderRadius:10},staffOptionActive:{backgroundColor:"#F5E7E2"},staffOptionText:{color:"#332A26",fontSize:13,fontWeight:"700",textAlign:"right"},staffOptionTextActive:{color:"#75282E",fontWeight:"900"},
});
