import { Component, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { ScreenContainer } from "@/components/screen-container";
import { trpc } from "@/lib/trpc";
import { formatMoney } from "@/lib/payroll";

type Props = { children?: ReactNode };

class HrToolsBoundary extends Component<Props, { error: boolean }> {
  state = { error: false };
  static getDerivedStateFromError() { return { error: true }; }
  componentDidCatch(error: unknown) { console.error("[HR Tools]", error); }
  render() {
    if (this.state.error) {
      return <ScreenContainer><View style={styles.center}><Text style={styles.errorTitle}>تعذر فتح أدوات الموارد البشرية</Text><Text style={styles.muted}>حصل خطأ في تحميل الشاشة. جرّب إعادة المحاولة.</Text><Pressable style={styles.button} onPress={() => this.setState({ error: false })}><Text style={styles.buttonText}>إعادة المحاولة</Text></Pressable></View></ScreenContainer>;
    }
    return this.props.children;
  }
}

export default function HrToolsScreen() {
  return <HrToolsBoundary><HrToolsGate /></HrToolsBoundary>;
}

function HrToolsGate() {
  const me = trpc.auth.me.useQuery(undefined, { retry: false });
  if (me.isLoading) {
    return <ScreenContainer><View style={styles.center}><ActivityIndicator color="#75282E" size="large" /><Text style={styles.muted}>جاري تحميل أدوات الموارد البشرية...</Text></View></ScreenContainer>;
  }
  const role = (me.data?.membershipRole || me.data?.role || "employee") as string;
  const canOpen = role === "owner" || role === "manager" || role === "hr";
  if (!canOpen) {
    return <ScreenContainer><View style={styles.center}><Text style={styles.errorTitle}>أدوات الموارد البشرية غير متاحة</Text><Text style={styles.muted}>تحتاج صلاحية مدير أو HR للوصول إلى هذه الصفحة.</Text></View></ScreenContainer>;
  }
  return <HrToolsContent role={role} />;
}

function HrToolsContent({ role }: { role: string }) {
  const staff = trpc.staff.list.useQuery(undefined, { retry: false });
  const employees = Array.isArray(staff.data) ? staff.data.filter((employee: any) => employee.active !== false && !employee.employmentEndedOn) : [];
  const canManageMoney = role === "owner" || role === "manager";
  const month = new Date().toISOString().slice(0, 7);
  const [selectedStaff, setSelectedStaff] = useState("");
  const selectedId = Number(selectedStaff);
  const hasSelected = Number.isInteger(selectedId) && selectedId > 0;

  const docs = trpc.hrTools.documents.useQuery({ staffAccountId: selectedId }, { enabled: hasSelected, retry: false });
  const adjustments = trpc.hrTools.adjustments.useQuery({ month }, { enabled: canManageMoney, retry: false });
  const advances = trpc.hrTools.advances.useQuery({ staffAccountId: selectedId }, { enabled: canManageMoney && hasSelected, retry: false });
  const addDoc = trpc.hrTools.addDocument.useMutation({ onSuccess: () => docs.refetch() });
  const deleteDoc = trpc.hrTools.deleteDocument.useMutation({ onSuccess: () => docs.refetch() });
  const addAdjustment = trpc.hrTools.addAdjustment.useMutation({ onSuccess: () => adjustments.refetch() });
  const cancelPenalty = trpc.hrTools.cancelPenalty.useMutation({ onSuccess: () => { adjustments.refetch(); Alert.alert("تم", "تم إلغاء الخصم قبل اعتماد المسير."); } });
  const addAdvance = trpc.hrTools.addAdvance.useMutation({ onSuccess: () => advances.refetch() });
  const penaltyPolicies = trpc.hrTools.penaltyPolicies.useQuery(undefined, { enabled: canManageMoney, retry: false });
  const addPenaltyPolicy = trpc.hrTools.addPenaltyPolicy.useMutation({ onSuccess: () => penaltyPolicies.refetch() });
  const togglePenaltyPolicy = trpc.hrTools.togglePenaltyPolicy.useMutation({ onSuccess: () => penaltyPolicies.refetch() });

  const [doc, setDoc] = useState({ type: "بطاقة شخصية", title: "", number: "", expiry: "", note: "" });
  const [money, setMoney] = useState({ type: "incentive" as "incentive" | "bonus" | "penalty" | "deduction", title: "", amount: "", deductionDays: "1" });
  const [advance, setAdvance] = useState({ amount: "", installment: "" });
  const [penalty, setPenalty] = useState({ title: "", category: "حضور وانصراف", deductionType: "fixed" as "fixed"|"percentage"|"days"|"hours", value: "" });

  const selectedEmployee = employees.find((x: any) => Number(x.id) === selectedId);
  const selectedName = selectedEmployee?.name || "الموظف المحدد";
  const isDayBasedDeduction = money.type === "penalty" || money.type === "deduction";
  const dayBasedDeductionValue = Math.round((Math.max(0, Number((selectedEmployee as any)?.baseSalary) || 0) / 30) * Number(money.deductionDays));
  const docRows = Array.isArray(docs.data) ? docs.data : [];
  const adjustmentRows = Array.isArray(adjustments.data) ? adjustments.data : [];
  const advanceRows = Array.isArray(advances.data) ? advances.data : [];

  async function saveDocument() {
    if (!hasSelected || !doc.title.trim()) return Alert.alert("بيانات ناقصة", "اختار موظف واكتب اسم المستند.");
    try {
      await addDoc.mutateAsync({ staffAccountId: selectedId, type: doc.type, title: doc.title.trim(), documentNumber: doc.number.trim() || undefined, expiryDate: doc.expiry.trim() || undefined, note: doc.note.trim() || undefined });
      setDoc({ type: "بطاقة شخصية", title: "", number: "", expiry: "", note: "" });
      Alert.alert("تم", "تم حفظ المستند.");
    } catch (e) { Alert.alert("خطأ", e instanceof Error ? e.message : "تعذر حفظ المستند."); }
  }

  async function saveAdjustment() {
    if (!hasSelected || !money.title.trim() || (isDayBasedDeduction ? !money.deductionDays : !money.amount)) return Alert.alert("بيانات ناقصة", isDayBasedDeduction ? "اختار عدد أيام الخصم واكتب الوصف." : "اكتب قيمة التعديل والوصف.");
    try {
      await addAdjustment.mutateAsync({ staffAccountId: selectedId, month, type: money.type, title: money.title.trim(), ...(isDayBasedDeduction ? { deductionDays: Number(money.deductionDays) as 0.25 | 0.5 | 1 | 2 | 3 } : { amount: Number(money.amount) }) });
      setMoney(x => ({ ...x, title: "", amount: "", deductionDays: "1" }));
      Alert.alert("تم", "تم تسجيل التعديل المالي.");
    } catch (e) { Alert.alert("خطأ", e instanceof Error ? e.message : "تعذر الحفظ."); }
  }

  async function savePenaltyPolicy() {
    if (!penalty.title.trim() || !penalty.value) return Alert.alert("بيانات ناقصة", "اكتب نوع المخالفة وقيمة الخصم.");
    try {
      await addPenaltyPolicy.mutateAsync({ title: penalty.title.trim(), category: penalty.category, deductionType: penalty.deductionType, deductionValue: Number(penalty.value) });
      setPenalty({ title: "", category: "حضور وانصراف", deductionType: "fixed", value: "" });
      Alert.alert("تم", "تمت إضافة المخالفة إلى لائحة الخصومات.");
    } catch (e) { Alert.alert("خطأ", e instanceof Error ? e.message : "تعذر حفظ المخالفة."); }
  }

  async function saveAdvance() {
    if (!hasSelected || !advance.amount || !advance.installment) return Alert.alert("بيانات ناقصة", "اختار موظف واكمل بيانات السلفة.");
    try {
      await addAdvance.mutateAsync({ staffAccountId: selectedId, amount: Number(advance.amount), installmentAmount: Number(advance.installment), startMonth: month });
      setAdvance({ amount: "", installment: "" });
      Alert.alert("تم", "تم تسجيل السلفة.");
    } catch (e) { Alert.alert("خطأ", e instanceof Error ? e.message : "تعذر الحفظ."); }
  }

  return (
    <ScreenContainer>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.hero}>
          <View style={styles.heroCopy}><Text style={styles.eyebrow}>HR TOOLS</Text><Text style={styles.heroTitle}>إدارة الموارد البشرية</Text><Text style={styles.heroSub}>المستندات والتعديلات المالية والسلف في شاشة واحدة.</Text></View>
          <View style={styles.heroIcon}><Text style={styles.heroIconText}>HR</Text></View>
        </View>

        <Section title="اختيار الموظف" hint="اختار الموظف أولاً، وبعدها هتظهر أدواته.">
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.staffRow}>
            {staff.isLoading ? <ActivityIndicator color="#75282E" /> : employees.length ? employees.map((x: any) => <Pressable key={x.id} onPress={() => setSelectedStaff(String(x.id))} style={[styles.chip, selectedId === Number(x.id) && styles.chipActive]}><Text style={[styles.chipText, selectedId === Number(x.id) && styles.chipTextActive]}>{x.name}</Text></Pressable>) : <Text style={styles.muted}>لا توجد قائمة موظفين متاحة.</Text>}
          </ScrollView>
        </Section>

        <Section title="مستندات الموظف" hint={hasSelected ? `الموظف: ${selectedName}` : "اختار موظفًا لعرض مستنداته وإضافتها."}>
          {!hasSelected ? <Empty text="اختار موظف أولاً." /> : <>
            <View style={styles.types}>{["بطاقة شخصية","عقد","شهادة","تأمينات","أخرى"].map(x => <Pressable key={x} onPress={() => setDoc(d => ({ ...d, type: x }))} style={[styles.type, doc.type === x && styles.typeActive]}><Text style={[styles.typeText, doc.type === x && styles.typeTextActive]}>{x}</Text></Pressable>)}</View>
            <TextInput style={styles.input} value={doc.title} onChangeText={v => setDoc(d => ({ ...d, title: v }))} placeholder="اسم المستند" placeholderTextColor="#8A98AA" textAlign="right" />
            <TextInput style={styles.input} value={doc.number} onChangeText={v => setDoc(d => ({ ...d, number: v }))} placeholder="رقم المستند (اختياري)" placeholderTextColor="#8A98AA" textAlign="right" />
            <TextInput style={styles.input} value={doc.expiry} onChangeText={v => setDoc(d => ({ ...d, expiry: v }))} placeholder="تاريخ الانتهاء YYYY-MM-DD" placeholderTextColor="#8A98AA" textAlign="right" />
            <TextInput style={styles.input} value={doc.note} onChangeText={v => setDoc(d => ({ ...d, note: v }))} placeholder="ملاحظة (اختياري)" placeholderTextColor="#8A98AA" textAlign="right" />
            <Pressable style={styles.button} disabled={addDoc.isPending} onPress={saveDocument}><Text style={styles.buttonText}>{addDoc.isPending ? "جاري الحفظ..." : "إضافة المستند"}</Text></Pressable>
            {docs.isLoading ? <ActivityIndicator color="#75282E" /> : docRows.length ? docRows.map((d: any) => <View key={d.id} style={styles.item}><View style={styles.itemCopy}><Text style={styles.itemTitle}>{d.title}</Text><Text style={styles.itemSub}>{d.type}{d.documentNumber ? ` · ${d.documentNumber}` : ""}{d.expiryDate ? ` · ينتهي ${d.expiryDate}` : ""}</Text></View><Pressable onPress={() => deleteDoc.mutate({ id: d.id })}><Text style={styles.delete}>حذف</Text></Pressable></View>) : <Empty text="لا توجد مستندات لهذا الموظف." />}
          </>}
        </Section>

        {canManageMoney && <Section title="لائحة الخصومات والجزاءات" hint="هنا بنحدد نوع المخالفة والخصم الذي سيطبقه البرنامج عند تسجيلها.">
          <TextInput style={styles.input} value={penalty.title} onChangeText={v => setPenalty(x => ({ ...x, title: v }))} placeholder="نوع المخالفة — مثال: تأخير أكثر من 30 دقيقة" placeholderTextColor="#8A98AA" textAlign="right" />
          <View style={styles.types}>{["حضور وانصراف","سلوك","تشغيل","مالية","أخرى"].map(x => <Pressable key={x} onPress={() => setPenalty(p => ({ ...p, category: x }))} style={[styles.type, penalty.category === x && styles.typeActive]}><Text style={[styles.typeText, penalty.category === x && styles.typeTextActive]}>{x}</Text></Pressable>)}</View>
          <View style={styles.types}>{[["fixed","مبلغ ثابت"],["percentage","نسبة %"],["days","أيام"],["hours","ساعات"]].map(([v,l]) => <Pressable key={v} onPress={() => setPenalty(p => ({ ...p, deductionType: v as any }))} style={[styles.type, penalty.deductionType === v && styles.typeActive]}><Text style={[styles.typeText, penalty.deductionType === v && styles.typeTextActive]}>{l}</Text></Pressable>)}</View>
          <TextInput style={styles.input} value={penalty.value} onChangeText={v => setPenalty(x => ({ ...x, value: v }))} placeholder={penalty.deductionType === "fixed" ? "قيمة الخصم بالجنيه" : penalty.deductionType === "percentage" ? "نسبة الخصم %" : penalty.deductionType === "days" ? "عدد الأيام" : "عدد الساعات"} placeholderTextColor="#8A98AA" keyboardType="numeric" textAlign="right" />
          <Pressable style={styles.button} disabled={addPenaltyPolicy.isPending} onPress={savePenaltyPolicy}><Text style={styles.buttonText}>{addPenaltyPolicy.isPending ? "جاري الحفظ..." : "إضافة إلى اللائحة"}</Text></Pressable>
          {penaltyPolicies.isLoading ? <ActivityIndicator color="#75282E" /> : Array.isArray(penaltyPolicies.data) && penaltyPolicies.data.length ? penaltyPolicies.data.map((p: any) => <View key={p.id} style={styles.item}>
            <View style={styles.itemCopy}><Text style={styles.itemTitle}>{p.title}</Text><Text style={styles.itemSub}>{p.category} · {p.deductionType === "fixed" ? `${Number(p.deductionValue).toLocaleString("ar-EG")} ج.م` : p.deductionType === "percentage" ? `${p.deductionValue}%` : p.deductionType === "days" ? `${p.deductionValue} يوم` : `${p.deductionValue} ساعة`}</Text></View>
            <Pressable onPress={() => togglePenaltyPolicy.mutate({ id: Number(p.id), active: !Boolean(p.active) })}><Text style={styles.delete}>{p.active ? "مفعّلة" : "موقوفة"}</Text></Pressable>
          </View>) : <Empty text="لسه مفيش مخالفات. ابدأ بأول نوع مخالفة وحدد الخصم." />}
        </Section>}

        {canManageMoney && <Section title={`تعديلات الرواتب · ${month}`} hint="حوافز ومكافآت وخصومات وجزاءات قبل اعتماد المسير.">
          <View style={styles.types}>{[["incentive","حافز"],["bonus","مكافأة"],["penalty","جزاء"],["deduction","خصم"]].map(([v,l]) => <Pressable key={v} onPress={() => setMoney(x => ({ ...x, type: v as any }))} style={[styles.type, money.type === v && styles.typeActive]}><Text style={[styles.typeText, money.type === v && styles.typeTextActive]}>{l}</Text></Pressable>)}</View>
          <TextInput style={styles.input} value={money.title} onChangeText={v => setMoney(x => ({ ...x, title: v }))} placeholder="وصف التعديل" placeholderTextColor="#8A98AA" textAlign="right" />
          {isDayBasedDeduction ? <>
            <Text style={styles.hint}>اختار مقدار الخصم بأيام التشغيل:</Text>
            <View style={styles.types}>{[["0.25","ربع يوم"],["0.5","نص يوم"],["1","يوم كامل"],["2","يومان"],["3","3 أيام"]].map(([v,l]) => <Pressable key={v} onPress={() => setMoney(x => ({ ...x, deductionDays: v }))} style={[styles.type, money.deductionDays === v && styles.typeActive]}><Text style={[styles.typeText, money.deductionDays === v && styles.typeTextActive]}>{l}</Text></Pressable>)}</View>
            <View style={styles.item}><View style={styles.itemCopy}><Text style={styles.itemTitle}>قيمة الخصم المحسوبة</Text><Text style={styles.itemSub}>المرتب الأساسي ÷ 30 × {money.deductionDays} يوم</Text></View><Text style={styles.money}>{formatMoney(dayBasedDeductionValue)}</Text></View>
          </> : <TextInput style={styles.input} value={money.amount} onChangeText={v => setMoney(x => ({ ...x, amount: v }))} placeholder="المبلغ بالجنيه" placeholderTextColor="#8A98AA" keyboardType="numeric" textAlign="right" />}
          <Pressable style={styles.button} disabled={addAdjustment.isPending} onPress={saveAdjustment}><Text style={styles.buttonText}>{addAdjustment.isPending ? "جاري الحفظ..." : "حفظ التعديل"}</Text></Pressable>
          {adjustmentRows.length ? adjustmentRows.map((a: any) => {
            const adjustmentEmployee = employees.find((x: any) => Number(x.id) === Number(a.staffAccountId));
            return <View key={a.id} style={styles.item}>
              <View style={styles.amount}><Text style={styles.money}>{formatMoney(Number(a.amount) || 0)}</Text></View>
              <View style={styles.itemCopy}><Text style={styles.itemTitle}>{a.title}</Text><Text style={styles.itemSub}>{adjustmentEmployee?.name || ("موظف " + a.staffAccountId)} · {a.type}{a.deductionDays ? ` · خصم ${Number(a.deductionDays)} يوم` : ""}</Text></View>
              <Pressable
                disabled={cancelPenalty.isPending}
                onPress={() => Alert.alert("إلغاء الخصم", "هل تريد إلغاء " + a.title + " بقيمة " + formatMoney(Number(a.amount) || 0) + "؟ لا يمكن الإلغاء بعد اعتماد مسير الموظف لهذا الشهر.", [
                  { text: "رجوع", style: "cancel" },
                  { text: "إلغاء الخصم", style: "destructive", onPress: () => cancelPenalty.mutate({ id: Number(a.id) }, { onError: (e) => Alert.alert("تعذر الإلغاء", e.message || "حاول مرة أخرى.") }) }
                ])}
              ><Text style={styles.delete}>{cancelPenalty.isPending ? "جاري الإلغاء..." : "إلغاء الخصم"}</Text></Pressable>
            </View>;
          }) : <Empty text={adjustments.isLoading ? "جاري التحميل..." : "لا توجد تعديلات لهذا الشهر."} />}
        </Section>}

        {canManageMoney && <Section title="السلف الحالية" hint="تسجيل ومتابعة السلف والأقساط.">
          <TextInput style={styles.input} value={advance.amount} onChangeText={v => setAdvance(x => ({ ...x, amount: v }))} placeholder="إجمالي السلفة" placeholderTextColor="#8A98AA" keyboardType="numeric" textAlign="right" />
          <TextInput style={styles.input} value={advance.installment} onChangeText={v => setAdvance(x => ({ ...x, installment: v }))} placeholder="القسط الشهري" placeholderTextColor="#8A98AA" keyboardType="numeric" textAlign="right" />
          <Pressable style={styles.button} disabled={addAdvance.isPending} onPress={saveAdvance}><Text style={styles.buttonText}>{addAdvance.isPending ? "جاري الحفظ..." : "تسجيل السلفة"}</Text></Pressable>
          {!hasSelected ? <Empty text="اختار موظفًا لعرض سلفه." /> : advances.isLoading ? <ActivityIndicator color="#75282E" /> : advanceRows.length ? advanceRows.map((a: any) => <View key={a.id} style={styles.item}><View style={styles.amount}><Text style={styles.money}>{formatMoney(Number(a.remainingAmount) || 0)}</Text></View><View style={styles.itemCopy}><Text style={styles.itemTitle}>{selectedName}</Text><Text style={styles.itemSub}>قسط {formatMoney(Number(a.installmentAmount) || 0)} · {a.status}</Text></View></View>) : <Empty text="لا توجد سلف مسجلة لهذا الموظف." />}
        </Section>}
      </ScrollView>
    </ScreenContainer>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return <View style={styles.section}><Text style={styles.sectionTitle}>{title}</Text>{hint ? <Text style={styles.hint}>{hint}</Text> : null}{children}</View>;
}
function Empty({ text }: { text: string }) { return <View style={styles.empty}><Text style={styles.muted}>{text}</Text></View>; }

const styles = StyleSheet.create({
  content: { padding: 22, paddingBottom: 60, gap: 14, maxWidth: 1100, width: "100%", alignSelf: "center" },
  hero: { backgroundColor: "#75282E", borderRadius: 24, padding: 22, flexDirection: "row-reverse", alignItems: "center", gap: 16 },
  heroCopy: { flex: 1 }, heroIcon: { width: 48, height: 48, borderRadius: 15, backgroundColor: "#B8794A", alignItems: "center", justifyContent: "center" }, heroIconText: { color: "#FFFFFF", fontSize: 13, fontWeight: "900" },
  eyebrow: { color: "#E9CDB8", fontSize: 9, fontWeight: "900", textAlign: "right" }, heroTitle: { color: "#FFFFFF", fontSize: 25, fontWeight: "900", textAlign: "right", marginTop: 4 }, heroSub: { color: "#F5E7E2", fontSize: 11, lineHeight: 18, textAlign: "right", marginTop: 5 },
  section: { backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: "#E9DED0", borderRadius: 20, padding: 18, gap: 10 }, sectionTitle: { color: "#75282E", fontSize: 16, fontWeight: "900", textAlign: "right" }, hint: { color: "#806F68", fontSize: 10, lineHeight: 16, textAlign: "right" },
  staffRow: { gap: 8, flexDirection: "row-reverse", paddingVertical: 2 }, chip: { borderWidth: 1, borderColor: "#E9DED0", borderRadius: 12, paddingHorizontal: 13, paddingVertical: 9, backgroundColor: "#F5EFE7" }, chipActive: { backgroundColor: "#75282E", borderColor: "#75282E" }, chipText: { color: "#5C4942", fontSize: 10, fontWeight: "700" }, chipTextActive: { color: "#FFFFFF" },
  types: { flexDirection: "row-reverse", gap: 8 }, type: { flex: 1, minHeight: 42, borderWidth: 1, borderColor: "#E9DED0", borderRadius: 12, paddingHorizontal: 8, paddingVertical: 10, alignItems: "center", justifyContent: "center" }, typeActive: { backgroundColor: "#75282E", borderColor: "#75282E" }, typeText: { color: "#5C4942", fontSize: 10, fontWeight: "800" }, typeTextActive: { color: "#FFFFFF" },
  input: { backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: "#E9DED0", borderRadius: 12, paddingHorizontal: 13, paddingVertical: 12, color: "#75282E", fontSize: 12, fontWeight: "600" }, button: { backgroundColor: "#75282E", borderRadius: 12, paddingVertical: 13, alignItems: "center" }, buttonText: { color: "#FFFFFF", fontWeight: "900", fontSize: 12 },
  item: { flexDirection: "row-reverse", alignItems: "center", gap: 12, borderTopWidth: 1, borderTopColor: "#F0E8DD", paddingVertical: 12 }, itemCopy: { flex: 1 }, itemTitle: { color: "#332A26", fontWeight: "800", fontSize: 12, textAlign: "right" }, itemSub: { color: "#806F68", fontSize: 10, textAlign: "right", marginTop: 3 }, amount: { minWidth: 88, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, backgroundColor: "#F5E7E2", alignItems: "center" }, money: { color: "#75282E", fontWeight: "900", fontSize: 11 },
  empty: { backgroundColor: "#F5EFE7", borderRadius: 12, padding: 14, alignItems: "center" }, muted: { color: "#806F68", fontSize: 11, textAlign: "center" }, center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }, errorTitle: { color: "#75282E", fontSize: 20, fontWeight: "900", textAlign: "center" }, delete: { color: "#75282E", fontSize: 10, fontWeight: "900" }
});
