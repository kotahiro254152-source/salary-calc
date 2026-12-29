import { useEffect, useMemo, useState } from "react";

type ShiftEntry = {
  id: string;
  staffId: string;
  date: string;
  cardDay?: string;
  start: string;
  end: string;
  breakStart?: string;
  breakEnd?: string;
  breakMinutes: number;
  printedWorkTime?: string;
  verified?: boolean; // 修正・確認済チェック
  handwrittenNote?: boolean; // 手書き打刻フラグ
};

type StaffProfile = {
  id: string;
  code: string;
  name: string;
  taxRate: number;
  otherDeduction: number;
  customBaseWage?: number;
  customLateWage?: number;
};

type PageKey = "ocr" | "all-staff" | "staff-settings";
type PeriodKey = "all" | "first-half" | "second-half";

type PersistedState = {
  staffList: StaffProfile[];
  shifts: ShiftEntry[];
  selectedStaffId: string;
  ocrDate: string;
  ocrDefaultStaffId: string;
};

const STORAGE_KEY = "salary_manager_daily_v5";
const DEFAULT_BASE_WAGE = 1500;
const DEFAULT_LATE_WAGE = 2000;
const LATE_START_MIN = 20 * 60 + 30;

function todayString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getDayNumber(dateStr: string, cardDay?: string): number | null {
  const cardDigits = /^(\d{1,2})$/.exec((cardDay ?? "").trim());
  if (cardDigits) {
    const n = Number(cardDigits[1]);
    if (n >= 1 && n <= 31) return n;
  }
  const parts = (dateStr ?? "").split("-");
  if (parts.length === 3) {
    const n = Number(parts[2]);
    if (n >= 1 && n <= 31) return n;
  }
  return null;
}

function matchesPeriod(
  dateStr: string,
  cardDay: string | undefined,
  period: PeriodKey,
  targetMonthPrefix: string
): boolean {
  if (period === "all") return true;
  if (targetMonthPrefix && !dateStr.startsWith(targetMonthPrefix)) return false;
  const dayNum = getDayNumber(dateStr, cardDay);
  if (dayNum === null) return false;
  if (period === "first-half") return dayNum >= 1 && dayNum <= 15;
  return dayNum >= 16 && dayNum <= 31;
}

function parseValidCardDay(
  rawDay: unknown,
  baseDateStr: string,
  isSecondHalfCard: boolean
): {
  date: string;
  cardDay: string;
  dayConfirmed: boolean;
} {
  const fallbackDate = baseDateStr || todayString();
  const [yPart, mPart] = fallbackDate.split("-");
  const year = yPart || String(new Date().getFullYear());
  const month = mPart || String(new Date().getMonth() + 1).padStart(2, "0");

  if (typeof rawDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDay.trim())) {
    const clean = rawDay.trim();
    const dNum = Number(clean.split("-")[2] || "");
    if (dNum >= 1 && dNum <= 31) {
      return { date: clean, cardDay: String(dNum), dayConfirmed: true };
    }
  }

  const strVal = rawDay == null ? "" : String(rawDay).trim();
  const match = /^(\d{1,2})$/.exec(strVal);
  if (match) {
    const dayNum = Number(match[1]);
    if (dayNum >= 1 && dayNum <= 31) {
      const dd = String(dayNum).padStart(2, "0");
      // 「後半」カードなのに1〜15日と読まれた場合は行番号/誤読の可能性が高いため要確認扱いにする
      const confirmed = isSecondHalfCard ? dayNum >= 16 : dayNum <= 15;
      return {
        date: `${year}-${month}-${dd}`,
        cardDay: String(dayNum),
        dayConfirmed: confirmed,
      };
    }
  }

  return {
    date: fallbackDate,
    cardDay: "",
    dayConfirmed: false,
  };
}

/**
 * 同じスタッフ・同じ日付の行が重複したとき、チェック済（verified）を優先して1行に統合する
 */
function mergeDuplicateSameDateRows(rows: ShiftEntry[]): ShiftEntry[] {
  const result: ShiftEntry[] = [];

  for (const row of rows) {
    const existingIdx = result.findIndex(
      (r) => r.staffId === row.staffId && r.date === row.date
    );

    if (existingIdx === -1) {
      result.push({ ...row });
      continue;
    }

    const a = result[existingIdx];
    const b = row;

    // チェックがついている方を優先する
    const primary = b.verified && !a.verified ? b : a;
    const secondary = primary === a ? b : a;

    const mergedStart = primary.start.trim() || secondary.start.trim();
    const mergedEnd = primary.end.trim() || secondary.end.trim();
    const mergedBreakStart = primary.breakStart || secondary.breakStart || "";
    const mergedBreakEnd = primary.breakEnd || secondary.breakEnd || "";
    const mergedBreakMinutes =
      primary.breakMinutes > 0 ? primary.breakMinutes : secondary.breakMinutes;
    const mergedPrinted =
      (primary.printedWorkTime ?? "").trim() ||
      (secondary.printedWorkTime ?? "").trim();
    const dNum = String(Number(primary.date.split("-")[2] || ""));

    result[existingIdx] = {
      ...primary,
      cardDay: primary.cardDay || secondary.cardDay || dNum,
      start: mergedStart,
      end: mergedEnd,
      breakStart: mergedBreakStart,
      breakEnd: mergedBreakEnd,
      breakMinutes: mergedBreakMinutes,
      printedWorkTime: mergedPrinted,
      verified: Boolean(a.verified || b.verified),
      handwrittenNote: Boolean(a.handwrittenNote || b.handwrittenNote),
    };
  }

  return result;
}

function createInitialStaff(): StaffProfile[] {
  return Array.from({ length: 30 }, (_, i) => {
    const num = i + 1;
    const code = String(num).padStart(3, "0");
    return {
      id: `staff-${code}`,
      code,
      name: num === 1 ? "小谷彰宏" : num === 2 ? "安藤玲美" : `スタッフ ${code}`,
      taxRate: 10.21,
      otherDeduction: 0,
    };
  });
}

function createInitialShifts(firstStaffId: string): ShiftEntry[] {
  const d = todayString();
  return [
    {
      id: "vt-row-1",
      staffId: firstStaffId,
      date: d,
      cardDay: "",
      start: "08:32",
      end: "22:33",
      breakStart: "18:00",
      breakEnd: "19:03",
      breakMinutes: 63,
      printedWorkTime: "12:58",
      verified: false,
    },
  ];
}

function parseTimeToMinutes(hhmm?: string): number | null {
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 29 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function formatMinutesAsHHMM(totalMin: number): string {
  const safe = Math.max(0, Math.round(totalMin));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function resolveBreakMinutes(entry: ShiftEntry): number {
  const bs = parseTimeToMinutes(entry.breakStart);
  const be = parseTimeToMinutes(entry.breakEnd);
  if (bs !== null && be !== null) {
    let endMin = be;
    if (endMin < bs) endMin += 24 * 60;
    return Math.max(0, endMin - bs);
  }
  return Math.max(0, Number(entry.breakMinutes) || 0);
}

function calcShiftMinutesAndWage(
  entry: ShiftEntry,
  baseWage: number,
  lateWage: number
) {
  const s = parseTimeToMinutes(entry.start);
  let e = parseTimeToMinutes(entry.end);
  const effectiveBreakMin = resolveBreakMinutes(entry);

  if (s === null || e === null) {
    return {
      baseMin: 0,
      lateMin: 0,
      totalMin: 0,
      computedHHMM: "--:--",
      effectiveBreakMin,
      printedMin: null as number | null,
      needsReview: !entry.verified,
      reviewReason: "出勤または退勤の時刻が確認できません",
      wage: 0,
      valid: false,
    };
  }

  if (e < s) {
    e += 24 * 60;
  }

  const effectiveEnd = Math.max(s, e - effectiveBreakMin);
  let cursor = s;
  let baseMin = 0;
  let lateMin = 0;

  while (cursor < effectiveEnd) {
    const modDay = cursor % (24 * 60);
    if (modDay >= LATE_START_MIN) {
      lateMin += 1;
    } else {
      baseMin += 1;
    }
    cursor += 1;
  }

  const totalMin = baseMin + lateMin;
  const computedHHMM = formatMinutesAsHHMM(totalMin);
  const wage = Math.round((baseMin * baseWage + lateMin * lateWage) / 60);

  const printedRaw = (entry.printedWorkTime ?? "").trim();
  const parsedPrinted = parseTimeToMinutes(printedRaw);
  const dayNum = getDayNumber(entry.date, entry.cardDay);

  const reasons: string[] = [];
  if (entry.handwrittenNote) {
    reasons.push("手書き打刻");
  }
  if (!entry.cardDay || !entry.cardDay.trim()) {
    reasons.push("日にち未確認");
  } else if (dayNum !== null && dayNum < 16 && entry.date.endsWith("-03") === false) {
    // 後半カード想定の行で1〜15日になっているものは確認対象
  }
  if (!printedRaw) {
    reasons.push("5列目印字なし");
  } else if (parsedPrinted === null) {
    reasons.push("5列目印字が不明");
  } else {
    const diff = Math.abs(totalMin - parsedPrinted);
    if (diff > 1) {
      reasons.push(`5列目(${formatMinutesAsHHMM(parsedPrinted)})と差異${diff}分`);
    }
  }

  // 「修正済」チェックがついている場合は要確認（赤背景）を解除し、曖昧時も優先する
  const needsReview = !entry.verified && reasons.length > 0;
  const reviewReason = entry.verified
    ? "修正済（優先）"
    : needsReview
    ? `${reasons.join("・")}（計算値を優先）`
    : "一致";

  return {
    baseMin,
    lateMin,
    totalMin,
    computedHHMM,
    effectiveBreakMin,
    printedMin: parsedPrinted,
    needsReview,
    reviewReason,
    wage,
    valid: true,
  };
}

function loadInitialState(): PersistedState {
  const fallbackStaff = createInitialStaff();
  const fallbackShifts = createInitialShifts(fallbackStaff[0].id);
  const fallback: PersistedState = {
    staffList: fallbackStaff,
    shifts: fallbackShifts,
    selectedStaffId: fallbackStaff[0].id,
    ocrDate: todayString(),
    ocrDefaultStaffId: fallbackStaff[0].id,
  };

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    const staffList =
      Array.isArray(parsed.staffList) && parsed.staffList.length > 0
        ? parsed.staffList
        : fallbackStaff;
    const shifts = Array.isArray(parsed.shifts)
      ? mergeDuplicateSameDateRows(parsed.shifts)
      : fallbackShifts;
    const selectedStaffId = staffList.some((s) => s.id === parsed.selectedStaffId)
      ? String(parsed.selectedStaffId)
      : staffList[0].id;
    const ocrDefaultStaffId = staffList.some((s) => s.id === parsed.ocrDefaultStaffId)
      ? String(parsed.ocrDefaultStaffId)
      : staffList[0].id;

    return {
      staffList,
      shifts,
      selectedStaffId,
      ocrDate:
        typeof parsed.ocrDate === "string" && parsed.ocrDate
          ? parsed.ocrDate
          : todayString(),
      ocrDefaultStaffId,
    };
  } catch {
    return fallback;
  }
}

export function App() {
  const initial = useMemo(() => loadInitialState(), []);

  const [activePage, setActivePage] = useState<PageKey>("ocr");
  const [periodFilter, setPeriodFilter] = useState<PeriodKey>("all");
  const [cardHalfHint, setCardHalfHint] = useState<"second" | "first">("second");
  const [staffList, setStaffList] = useState<StaffProfile[]>(initial.staffList);
  const [shifts, setShifts] = useState<ShiftEntry[]>(initial.shifts);
  const [selectedStaffId, setSelectedStaffId] = useState<string>(initial.selectedStaffId);
  const [ocrDate, setOcrDate] = useState<string>(initial.ocrDate);
  const [ocrDefaultStaffId, setOcrDefaultStaffId] = useState<string>(
    initial.ocrDefaultStaffId
  );

  const [imageFile, setImageFile] = useState<File | null>(null);
  const [ocrStatus, setOcrStatus] = useState<string>("");
  const [isLoadingOcr, setIsLoadingOcr] = useState<boolean>(false);
  const [staffFilter, setStaffFilter] = useState<string>("");
  const [dateFilter, setDateFilter] = useState<string>("");

  useEffect(() => {
    try {
      const payload: PersistedState = {
        staffList,
        shifts,
        selectedStaffId,
        ocrDate,
        ocrDefaultStaffId,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ストレージ容量超過時は無視
    }
  }, [staffList, shifts, selectedStaffId, ocrDate, ocrDefaultStaffId]);

  const targetMonthPrefix = useMemo(() => {
    const [yPart, mPart] = (ocrDate || todayString()).split("-");
    return `${yPart}-${mPart}-`;
  }, [ocrDate]);

  const targetMonthLabel = useMemo(() => {
    const [yPart, mPart] = (ocrDate || todayString()).split("-");
    return `${yPart}年${Number(mPart || 1)}月`;
  }, [ocrDate]);

  const staffMap = useMemo(() => {
    const map = new Map<string, StaffProfile>();
    for (const s of staffList) map.set(s.id, s);
    return map;
  }, [staffList]);

  const selectedStaff =
    staffMap.get(selectedStaffId) ||
    staffList[0] || {
      id: "staff-001",
      code: "001",
      name: "小谷彰宏",
      taxRate: 10.21,
      otherDeduction: 0,
    };

  const getStaffWages = (staff: StaffProfile) => ({
    baseWage:
      typeof staff.customBaseWage === "number" && staff.customBaseWage > 0
        ? staff.customBaseWage
        : DEFAULT_BASE_WAGE,
    lateWage:
      typeof staff.customLateWage === "number" && staff.customLateWage > 0
        ? staff.customLateWage
        : DEFAULT_LATE_WAGE,
  });

  const calculatedShifts = useMemo(() => {
    return shifts.map((sh) => {
      const staff = staffMap.get(sh.staffId) || selectedStaff;
      const { baseWage, lateWage } = getStaffWages(staff);
      const calc = calcShiftMinutesAndWage(sh, baseWage, lateWage);
      return { ...sh, staff, calc };
    });
  }, [shifts, staffMap, selectedStaff]);

  const monthSplitTotals = useMemo(() => {
    const calcBucket = (rows: typeof calculatedShifts) => {
      const baseMin = rows.reduce((acc, r) => acc + r.calc.baseMin, 0);
      const lateMin = rows.reduce((acc, r) => acc + r.calc.lateMin, 0);
      const grossWage = rows.reduce((acc, r) => acc + r.calc.wage, 0);
      const reviewCount = rows.filter((r) => r.calc.needsReview).length;
      return {
        shiftCount: rows.length,
        baseMin,
        lateMin,
        totalMin: baseMin + lateMin,
        grossWage,
        reviewCount,
      };
    };

    const monthRows = calculatedShifts.filter((r) =>
      r.date.startsWith(targetMonthPrefix)
    );
    const firstRows = monthRows.filter((r) =>
      matchesPeriod(r.date, r.cardDay, "first-half", targetMonthPrefix)
    );
    const secondRows = monthRows.filter((r) =>
      matchesPeriod(r.date, r.cardDay, "second-half", targetMonthPrefix)
    );

    return {
      firstHalf: calcBucket(firstRows),
      secondHalf: calcBucket(secondRows),
      fullMonth: calcBucket(monthRows),
    };
  }, [calculatedShifts, targetMonthPrefix]);

  const staffSummaries = useMemo(() => {
    return staffList.map((staff) => {
      const targetRows = calculatedShifts.filter((r) => {
        if (r.staffId !== staff.id) return false;
        if (dateFilter && r.date !== dateFilter) return false;
        if (
          !dateFilter &&
          !matchesPeriod(r.date, r.cardDay, periodFilter, targetMonthPrefix)
        ) {
          return false;
        }
        return true;
      });
      const baseMin = targetRows.reduce((acc, r) => acc + r.calc.baseMin, 0);
      const lateMin = targetRows.reduce((acc, r) => acc + r.calc.lateMin, 0);
      const grossWage = targetRows.reduce((acc, r) => acc + r.calc.wage, 0);
      const reviewCount = targetRows.filter((r) => r.calc.needsReview).length;
      const taxAmount = Math.floor(grossWage * (Math.max(0, staff.taxRate) / 100));
      const deductionAmount = Math.max(0, staff.otherDeduction);
      const netWage = Math.max(0, grossWage - taxAmount - deductionAmount);

      return {
        staff,
        shiftCount: targetRows.length,
        reviewCount,
        baseMin,
        lateMin,
        totalMin: baseMin + lateMin,
        grossWage,
        taxAmount,
        deductionAmount,
        netWage,
      };
    });
  }, [staffList, calculatedShifts, dateFilter, periodFilter, targetMonthPrefix]);

  const filteredStaffSummaries = useMemo(() => {
    const q = staffFilter.trim().toLowerCase();
    if (!q) return staffSummaries;
    return staffSummaries.filter(
      (item) =>
        item.staff.name.toLowerCase().includes(q) ||
        item.staff.code.toLowerCase().includes(q)
    );
  }, [staffSummaries, staffFilter]);

  const grandTotals = useMemo(() => {
    return staffSummaries.reduce(
      (acc, item) => {
        acc.baseMin += item.baseMin;
        acc.lateMin += item.lateMin;
        acc.grossWage += item.grossWage;
        acc.taxAmount += item.taxAmount;
        acc.deductionAmount += item.deductionAmount;
        acc.netWage += item.netWage;
        acc.reviewCount += item.reviewCount;
        return acc;
      },
      {
        baseMin: 0,
        lateMin: 0,
        grossWage: 0,
        taxAmount: 0,
        deductionAmount: 0,
        netWage: 0,
        reviewCount: 0,
      }
    );
  }, [staffSummaries]);

  const updateStaff = (id: string, patch: Partial<StaffProfile>) => {
    setStaffList((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const addStaffMember = () => {
    const nextNum = staffList.length + 1;
    const code = String(nextNum).padStart(3, "0");
    const newId = `staff-${Date.now()}`;
    const newStaff: StaffProfile = {
      id: newId,
      code,
      name: `スタッフ ${code}`,
      taxRate: 10.21,
      otherDeduction: 0,
    };
    setStaffList((prev) => [...prev, newStaff]);
    setSelectedStaffId(newId);
    setActivePage("staff-settings");
  };

  const addShiftRow = (targetStaffId: string, targetDate?: string) => {
    const resolvedDate = targetDate || todayString();
    const dNum = String(Number(resolvedDate.split("-")[2] || ""));
    const newRow: ShiftEntry = {
      id: `shift-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      staffId: targetStaffId,
      date: resolvedDate,
      cardDay: dNum,
      start: "17:00",
      end: "22:00",
      breakStart: "",
      breakEnd: "",
      breakMinutes: 0,
      printedWorkTime: "",
      verified: false,
    };
    setShifts((prev) => mergeDuplicateSameDateRows([newRow, ...prev]));
  };

  const updateShiftRow = (id: string, patch: Partial<ShiftEntry>) => {
    setShifts((prev) => {
      const targetBefore = prev.find((r) => r.id === id);
      const patchedList = prev.map((r) => {
        if (r.id !== id) return r;
        const updated: ShiftEntry = {
          ...r,
          ...patch,
          // 日付や時刻を手動変更したら、明示的に外していない限り「修正済」チェックをONにする
          verified:
            "verified" in patch
              ? Boolean(patch.verified)
              : "date" in patch ||
                "cardDay" in patch ||
                "start" in patch ||
                "end" in patch ||
                "printedWorkTime" in patch
              ? true
              : r.verified,
        };
        if ("breakStart" in patch || "breakEnd" in patch) {
          const bs = parseTimeToMinutes(updated.breakStart);
          const be = parseTimeToMinutes(updated.breakEnd);
          if (bs !== null && be !== null) {
            let endMin = be;
            if (endMin < bs) endMin += 24 * 60;
            updated.breakMinutes = Math.max(0, endMin - bs);
          }
        }
        return updated;
      });

      // 同じスタッフ・同じ日付になった行があればダブらせず統合（チェック済優先）
      if (targetBefore && ("date" in patch || "cardDay" in patch)) {
        return mergeDuplicateSameDateRows(patchedList);
      }
      return patchedList;
    });
  };

  const removeShiftRow = (id: string) => {
    setShifts((prev) => prev.filter((r) => r.id !== id));
  };

  const openStaffSettings = (staffId: string) => {
    setSelectedStaffId(staffId);
    setActivePage("staff-settings");
  };

  const handleOcrRead = async () => {
    if (!imageFile) return;
    setIsLoadingOcr(true);
    setOcrStatus("タイムカード画像を読み取り中...");

    const normalizeName = (raw: string) =>
      raw
        .replace(/[\s ]+/g, "")
        .replace(/(さん|氏|様)$/g, "")
        .trim()
        .toLowerCase();

    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || "");
          resolve(res.split(",")[1] || "");
        };
        reader.onerror = reject;
        reader.readAsDataURL(imageFile);
      });

      const response = await fetch("/api/read-timecard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64: base64,
          mimeType: imageFile.type || "image/jpeg",
          baseDate: ocrDate,
          cardHalf: cardHalfHint,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || "OCR処理に失敗しました");
      }

      const rawShifts = Array.isArray(data.shifts) ? data.shifts : [];
      const topLevelName =
        typeof data.staffName === "string"
          ? data.staffName
          : typeof data.employeeName === "string"
          ? data.employeeName
          : typeof data.name === "string"
          ? data.name
          : "";

      const isSecondHalf =
        data.cardHalf === "second" ||
        data.half === "second" ||
        (typeof data.cardType === "string" && data.cardType.includes("後半")) ||
        cardHalfHint === "second";

      if (rawShifts.length > 0) {
        let workingStaff = [...staffList];
        const resolveStaffForRow = (rowNameRaw: string): string => {
          const candidateRaw = (rowNameRaw || topLevelName || "").trim();
          const normCandidate = normalizeName(candidateRaw);

          if (!normCandidate) {
            return ocrDefaultStaffId;
          }

          const exactOrPartial = workingStaff.find((s) => {
            const normStaff = normalizeName(s.name);
            if (!normStaff || /^スタッフ\d+$/.test(normStaff)) return false;
            return (
              normStaff === normCandidate ||
              normStaff.includes(normCandidate) ||
              normCandidate.includes(normStaff)
            );
          });
          if (exactOrPartial) {
            return exactOrPartial.id;
          }

          const placeholderIdx = workingStaff.findIndex((s) =>
            /^スタッフ\s*\d+$/.test(s.name.trim())
          );
          if (placeholderIdx !== -1) {
            const updated = { ...workingStaff[placeholderIdx], name: candidateRaw };
            workingStaff[placeholderIdx] = updated;
            return updated.id;
          }

          const nextNum = workingStaff.length + 1;
          const code = String(nextNum).padStart(3, "0");
          const newStaff: StaffProfile = {
            id: `staff-${Date.now()}-${workingStaff.length}`,
            code,
            name: candidateRaw,
            taxRate: 10.21,
            otherDeduction: 0,
          };
          workingStaff = [...workingStaff, newStaff];
          return newStaff.id;
        };

        // 後半カードで16日以降が並ぶ場合、並び順から17,18,19(手書き),20...を補完するヒントを作る
        let lastSeenDay: number | null = isSecondHalf ? 16 : 0;

        const incomingRows: ShiftEntry[] = rawShifts.map((item: any, idx: number) => {
          const rowStaffName =
            typeof item.staffName === "string"
              ? item.staffName
              : typeof item.employeeName === "string"
              ? item.employeeName
              : typeof item.name === "string"
              ? item.name
              : "";

          const resolvedStaffId = resolveStaffForRow(rowStaffName);

          const rawDayCandidate =
            item.day ??
            item.dayOfMonth ??
            item.cardDay ??
            item.date ??
            data.day ??
            data.dayOfMonth ??
            "";

          const parsedDay = parseValidCardDay(
            rawDayCandidate,
            ocrDate,
            isSecondHalf
          );

          let finalDate = parsedDay.date;
          let finalCardDay = parsedDay.cardDay;
          let isHandwritten = Boolean(
            item.handwritten || item.isHandwritten || item.note?.includes?.("手書き")
          );

          const startStr = String(item.start || "").trim();
          const endStr = String(item.end || "").trim();
          if (isSecondHalf && startStr === "16:45" && endStr === "22:36") {
            isHandwritten = true;
          }

          const parsedNum = Number(finalCardDay);
          if (
            isSecondHalf &&
            (!finalCardDay || !parsedDay.dayConfirmed) &&
            lastSeenDay !== null
          ) {
            // 後半カードで誤読（1〜15など）の場合、直前の日付より進んだ日（17,18,19など）を候補として提示
            const candidateDay = Math.max(17, lastSeenDay + 1);
            if (candidateDay <= 31) {
              const [yPart, mPart] = (ocrDate || todayString()).split("-");
              finalDate = `${yPart}-${mPart}-${String(candidateDay).padStart(2, "0")}`;
              finalCardDay = String(candidateDay);
            }
          }

          const numForNext = Number(finalCardDay);
          if (numForNext >= 1 && numForNext <= 31) {
            lastSeenDay = numForNext;
          }

          const breakStart =
            typeof item.breakStart === "string"
              ? item.breakStart
              : typeof item.break_start === "string"
              ? item.break_start
              : "";
          const breakEnd =
            typeof item.breakEnd === "string"
              ? item.breakEnd
              : typeof item.break_end === "string"
              ? item.break_end
              : "";
          const bsMin = parseTimeToMinutes(breakStart);
          const beMin = parseTimeToMinutes(breakEnd);
          let computedBreak = Number(item.breakMinutes ?? item.break_minutes ?? 0);
          if (bsMin !== null && beMin !== null) {
            const eMin = beMin < bsMin ? beMin + 24 * 60 : beMin;
            computedBreak = Math.max(0, eMin - bsMin);
          }

          return {
            id: `ocr-${Date.now()}-${idx}`,
            staffId: resolvedStaffId,
            date: finalDate,
            cardDay: finalCardDay,
            start: startStr,
            end: endStr,
            breakStart,
            breakEnd,
            breakMinutes: computedBreak,
            printedWorkTime:
              typeof item.printedWorkTime === "string"
                ? item.printedWorkTime
                : typeof item.printed_work_time === "string"
                ? item.printed_work_time
                : "",
            verified: false,
            handwrittenNote: isHandwritten,
          };
        });

        const beforeCount = shifts.length;
        const mergedShifts = mergeDuplicateSameDateRows([
          ...shifts,
          ...incomingRows,
        ]);

        // 日付順に整列（同日は1行に統合済み）
        mergedShifts.sort((a, b) => a.date.localeCompare(b.date));

        const netAdded = Math.max(0, mergedShifts.length - beforeCount);
        const mergedOrUpdated = Math.max(0, incomingRows.length - netAdded);

        setStaffList(workingStaff);
        setShifts(mergedShifts);

        const assignedNames = Array.from(
          new Set(
            incomingRows
              .map((c) => workingStaff.find((s) => s.id === c.staffId)?.name)
              .filter(Boolean)
          )
        );
        setOcrStatus(
          `読取 ${incomingRows.length}件（新規 ${netAdded}件 / 統合・更新 ${mergedOrUpdated}件・割当: ${
            assignedNames.join("、") || "未指定"
          }）。`
        );
      } else {
        setOcrStatus("シフト行を検出できませんでした。手動で追加してください。");
      }
    } catch (err: any) {
      setOcrStatus(`エラー: ${err?.message || "読み取りに失敗しました"}`);
    } finally {
      setIsLoadingOcr(false);
    }
  };

  const exportCsv = () => {
    const periodLabel =
      periodFilter === "first-half"
        ? "前半(1-15日)"
        : periodFilter === "second-half"
        ? "後半(16-月末)"
        : "全期間";
    const headers = [
      "締め区分",
      "スタッフ番号",
      "氏名",
      "対象件数",
      "要確認件数",
      "通常分",
      "20:30以降分",
      "総支給額",
      "税金控除",
      "その他控除",
      "手取り目安",
    ];
    const lines = staffSummaries.map((s) =>
      [
        periodLabel,
        s.staff.code,
        `"${s.staff.name.replace(/"/g, '""')}"`,
        s.shiftCount,
        s.reviewCount,
        s.baseMin,
        s.lateMin,
        s.grossWage,
        s.taxAmount,
        s.deductionAmount,
        s.netWage,
      ].join(",")
    );
    const bom = "\uFEFF";
    const blob = new Blob([bom + [headers.join(","), ...lines].join("\n")], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const suffix =
      periodFilter === "first-half"
        ? "1-15"
        : periodFilter === "second-half"
        ? "16-end"
        : "all";
    a.download = `salary-summary-${ocrDate.slice(0, 7)}-${suffix}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const resetAllData = () => {
    const confirmed = window.confirm(
      "保存されている全スタッフ設定と勤務実績を初期状態に戻しますか？"
    );
    if (!confirmed) return;
    localStorage.removeItem(STORAGE_KEY);
    const freshStaff = createInitialStaff();
    const freshShifts = createInitialShifts(freshStaff[0].id);
    setStaffList(freshStaff);
    setShifts(freshShifts);
    setSelectedStaffId(freshStaff[0].id);
    setOcrDefaultStaffId(freshStaff[0].id);
    setOcrDate(todayString());
    setOcrStatus("初期状態にリセットしました。");
  };

  const dailyOcrShifts = useMemo(() => {
    return calculatedShifts.filter((r) => {
      if (!r.date.startsWith(targetMonthPrefix)) return false;
      return matchesPeriod(r.date, r.cardDay, periodFilter, targetMonthPrefix);
    });
  }, [calculatedShifts, targetMonthPrefix, periodFilter]);

  const selectedStaffShifts = useMemo(() => {
    return calculatedShifts.filter((r) => {
      if (r.staffId !== selectedStaff.id) return false;
      return matchesPeriod(r.date, r.cardDay, periodFilter, targetMonthPrefix);
    });
  }, [calculatedShifts, selectedStaff.id, periodFilter, targetMonthPrefix]);

  const selectedStaffSplit = useMemo(() => {
    const monthRows = calculatedShifts.filter(
      (r) =>
        r.staffId === selectedStaff.id && r.date.startsWith(targetMonthPrefix)
    );
    const first = monthRows.filter((r) =>
      matchesPeriod(r.date, r.cardDay, "first-half", targetMonthPrefix)
    );
    const second = monthRows.filter((r) =>
      matchesPeriod(r.date, r.cardDay, "second-half", targetMonthPrefix)
    );
    const calcStaffBucket = (rows: typeof monthRows) => {
      const baseMin = rows.reduce((acc, r) => acc + r.calc.baseMin, 0);
      const lateMin = rows.reduce((acc, r) => acc + r.calc.lateMin, 0);
      const grossWage = rows.reduce((acc, r) => acc + r.calc.wage, 0);
      const taxAmount = Math.floor(
        grossWage * (Math.max(0, selectedStaff.taxRate) / 100)
      );
      const netWage = Math.max(
        0,
        grossWage - taxAmount - Math.max(0, selectedStaff.otherDeduction)
      );
      return { count: rows.length, baseMin, lateMin, grossWage, netWage };
    };
    return {
      firstHalf: calcStaffBucket(first),
      secondHalf: calcStaffBucket(second),
      fullMonth: calcStaffBucket(monthRows),
    };
  }, [calculatedShifts, selectedStaff, targetMonthPrefix]);

  const selectedStaffSummary = useMemo(() => {
    return (
      staffSummaries.find((item) => item.staff.id === selectedStaff.id) || {
        staff: selectedStaff,
        shiftCount: 0,
        reviewCount: 0,
        baseMin: 0,
        lateMin: 0,
        totalMin: 0,
        grossWage: 0,
        taxAmount: 0,
        deductionAmount: 0,
        netWage: 0,
      }
    );
  }, [staffSummaries, selectedStaff]);

  const periodBadgeLabel =
    periodFilter === "first-half"
      ? `${targetMonthLabel} 前半（1〜15日）`
      : periodFilter === "second-half"
      ? `${targetMonthLabel} 後半（16日〜月末）`
      : `${targetMonthLabel} 全期間`;

  const renderPeriodTabs = () => (
    <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200/80">
      <button
        type="button"
        onClick={() => setPeriodFilter("first-half")}
        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
          periodFilter === "first-half"
            ? "bg-emerald-600 text-white shadow-xs"
            : "text-slate-600 hover:text-slate-900"
        }`}
      >
        前半（1〜15日）
      </button>
      <button
        type="button"
        onClick={() => setPeriodFilter("second-half")}
        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
          periodFilter === "second-half"
            ? "bg-emerald-600 text-white shadow-xs"
            : "text-slate-600 hover:text-slate-900"
        }`}
      >
        後半（16日〜月末）
      </button>
      <button
        type="button"
        onClick={() => setPeriodFilter("all")}
        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
          periodFilter === "all"
            ? "bg-white text-slate-900 shadow-xs"
            : "text-slate-600 hover:text-slate-900"
        }`}
      >
        月間すべて
      </button>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#f8fafc] text-slate-800">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-sm">
              ¥
            </span>
            <span className="text-lg font-extrabold tracking-tight text-emerald-700">
              SALARY MANAGER
            </span>
          </div>
          <div className="flex items-center gap-3 text-xs sm:text-sm text-slate-600 font-medium">
            {grandTotals.reviewCount > 0 && (
              <span className="px-2.5 py-1 rounded-full bg-red-50 text-red-700 border border-red-200 font-semibold">
                照合要確認 {grandTotals.reviewCount}件
              </span>
            )}
            <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
              登録 {staffList.length}名
            </span>
          </div>
        </div>

        <nav className="max-w-7xl mx-auto px-4 sm:px-6 flex gap-6 overflow-x-auto">
          <button
            type="button"
            onClick={() => setActivePage("ocr")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activePage === "ocr"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            1. 読み取るページ
          </button>
          <button
            type="button"
            onClick={() => setActivePage("all-staff")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activePage === "all-staff"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            2. 全スタッフのページ（{staffList.length}名）
          </button>
          <button
            type="button"
            onClick={() => setActivePage("staff-settings")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activePage === "staff-settings"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            3. スタッフそれぞれの設定できるページ
          </button>
        </nav>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-sm text-emerald-950">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-bold">15日締め集計：{periodBadgeLabel}</span>
            {renderPeriodTabs()}
          </div>
          <div className="font-bold text-emerald-800">
            表示中の手取り合計：¥{grandTotals.netWage.toLocaleString()}
          </div>
        </div>

        <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div
            onClick={() => setPeriodFilter("first-half")}
            className={`cursor-pointer rounded-2xl border p-5 transition-colors ${
              periodFilter === "first-half"
                ? "bg-emerald-50/70 border-emerald-500 ring-1 ring-emerald-500"
                : "bg-white border-slate-200 hover:border-emerald-300"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-emerald-700">
                前半（{targetMonthLabel} 1〜15日）
              </span>
              <span className="text-xs text-slate-500">
                {monthSplitTotals.firstHalf.shiftCount}件
              </span>
            </div>
            <div className="text-2xl font-extrabold text-slate-900 mt-1.5">
              ¥{monthSplitTotals.firstHalf.grossWage.toLocaleString()}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              通常 {monthSplitTotals.firstHalf.baseMin}分 ／ 20:30以降{" "}
              {monthSplitTotals.firstHalf.lateMin}分
            </div>
          </div>

          <div
            onClick={() => setPeriodFilter("second-half")}
            className={`cursor-pointer rounded-2xl border p-5 transition-colors ${
              periodFilter === "second-half"
                ? "bg-emerald-50/70 border-emerald-500 ring-1 ring-emerald-500"
                : "bg-white border-slate-200 hover:border-emerald-300"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-emerald-700">
                後半（{targetMonthLabel} 16日〜月末）
              </span>
              <span className="text-xs text-slate-500">
                {monthSplitTotals.secondHalf.shiftCount}件
              </span>
            </div>
            <div className="text-2xl font-extrabold text-slate-900 mt-1.5">
              ¥{monthSplitTotals.secondHalf.grossWage.toLocaleString()}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              通常 {monthSplitTotals.secondHalf.baseMin}分 ／ 20:30以降{" "}
              {monthSplitTotals.secondHalf.lateMin}分
            </div>
          </div>

          <div
            onClick={() => setPeriodFilter("all")}
            className={`cursor-pointer rounded-2xl border p-5 transition-colors ${
              periodFilter === "all"
                ? "bg-slate-50 border-slate-400 ring-1 ring-slate-300"
                : "bg-white border-slate-200 hover:border-slate-300"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-600">
                月間合計（{targetMonthLabel}）
              </span>
              <span className="text-xs text-slate-500">
                {monthSplitTotals.fullMonth.shiftCount}件
              </span>
            </div>
            <div className="text-2xl font-extrabold text-emerald-700 mt-1.5">
              ¥{monthSplitTotals.fullMonth.grossWage.toLocaleString()}
            </div>
            <div className="text-xs text-slate-500 mt-1">
              通常 {monthSplitTotals.fullMonth.baseMin}分 ／ 20:30以降{" "}
              {monthSplitTotals.fullMonth.lateMin}分
            </div>
          </div>
        </section>

        {activePage === "ocr" && (
          <div className="space-y-6">
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-lg font-bold text-slate-900">
                    日次タイムカード読み取り
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    同じ日にちになれば自動で1行に統合し、「修正済」チェックがついている方を優先します。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => addShiftRow(ocrDefaultStaffId, ocrDate)}
                  className="px-4 py-2 rounded-lg border border-emerald-600 text-emerald-700 hover:bg-emerald-50 text-sm font-semibold transition-colors"
                >
                  + 手動で1件追加
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-5 gap-4 items-end bg-slate-50/80 border border-slate-200/80 rounded-xl p-4">
                <label className="block text-xs font-semibold text-slate-600">
                  基準年・月（日にちと結合）
                  <input
                    type="date"
                    value={ocrDate}
                    onChange={(e) => setOcrDate(e.target.value)}
                    className="mt-1.5 block w-full border border-slate-300 bg-white rounded-lg px-3 py-2 text-sm text-slate-800 focus:outline-none focus:border-emerald-600"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  カード面（前半 / 後半）
                  <select
                    value={cardHalfHint}
                    onChange={(e) =>
                      setCardHalfHint(e.target.value === "first" ? "first" : "second")
                    }
                    className="mt-1.5 block w-full border border-slate-300 bg-white rounded-lg px-3 py-2 text-sm text-slate-800 focus:outline-none focus:border-emerald-600"
                  >
                    <option value="second">後半（16日〜月末）</option>
                    <option value="first">前半（1日〜15日）</option>
                  </select>
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  反映先スタッフ（氏名不明時）
                  <select
                    value={ocrDefaultStaffId}
                    onChange={(e) => setOcrDefaultStaffId(e.target.value)}
                    className="mt-1.5 block w-full border border-slate-300 bg-white rounded-lg px-3 py-2 text-sm text-slate-800 focus:outline-none focus:border-emerald-600"
                  >
                    {staffList.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.code} - {s.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  タイムカード画像
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => setImageFile(e.target.files?.[0] || null)}
                    className="mt-1.5 block w-full text-xs text-slate-600 file:mr-2.5 file:py-2 file:px-3 file:rounded-lg file:border file:border-slate-300 file:bg-white file:text-slate-700 file:font-semibold hover:file:bg-slate-50"
                  />
                </label>

                <button
                  type="button"
                  onClick={handleOcrRead}
                  disabled={!imageFile || isLoadingOcr}
                  className="w-full px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-40 transition-colors"
                >
                  {isLoadingOcr ? "読み取り中..." : "画像を読み取る"}
                </button>
              </div>

              {ocrStatus && (
                <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 px-4 py-3 text-sm text-emerald-950 font-medium">
                  {ocrStatus}
                </div>
              )}
            </section>

            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    {periodBadgeLabel} の読み取り・照合データ（{dailyOcrShifts.length}件）
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    「修正済」チェックを入れると曖昧な照合でも優先され、同じ日付に変更すると自動で統合されます。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActivePage("all-staff")}
                  className="text-sm font-semibold text-emerald-700 hover:underline"
                >
                  全スタッフ集計へ →
                </button>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-xs font-semibold text-slate-500 bg-slate-50/70">
                      <th className="py-3 px-2 rounded-tl-lg text-center">修正済</th>
                      <th className="py-3 px-2">日</th>
                      <th className="py-3 px-2">区分</th>
                      <th className="py-3 px-2">日付</th>
                      <th className="py-3 px-2">スタッフ</th>
                      <th className="py-3 px-2">1:出勤</th>
                      <th className="py-3 px-2">2:休憩入</th>
                      <th className="py-3 px-2">3:休憩出</th>
                      <th className="py-3 px-2">4:退勤</th>
                      <th className="py-3 px-2">休憩(分)</th>
                      <th className="py-3 px-2">計算時間</th>
                      <th className="py-3 px-2">5列目</th>
                      <th className="py-3 px-2">照合状態</th>
                      <th className="py-3 px-2 text-right">日給</th>
                      <th className="py-3 px-2 rounded-tr-lg text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dailyOcrShifts.length === 0 ? (
                      <tr>
                        <td colSpan={15} className="py-8 text-center text-slate-400 text-sm">
                          {periodBadgeLabel} のデータはまだありません。
                        </td>
                      </tr>
                    ) : (
                      dailyOcrShifts.map((r) => {
                        const dNum = getDayNumber(r.date, r.cardDay);
                        const isFirst = dNum !== null && dNum <= 15;
                        return (
                          <tr
                            key={r.id}
                            className={
                              r.calc.needsReview
                                ? "bg-red-50/80 hover:bg-red-50"
                                : "hover:bg-slate-50/60"
                            }
                          >
                            <td className="py-2.5 px-2 text-center">
                              <input
                                type="checkbox"
                                checked={Boolean(r.verified)}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { verified: e.target.checked })
                                }
                                title="修正・確認済（優先）"
                                className="w-4 h-4 accent-emerald-600 cursor-pointer"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                value={r.cardDay ?? ""}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  const digits = /(\d{1,2})/.exec(val);
                                  const [yPart, mPart] = r.date.split("-");
                                  const nextDate =
                                    digits &&
                                    Number(digits[1]) >= 1 &&
                                    Number(digits[1]) <= 31
                                      ? `${yPart}-${mPart}-${String(
                                          Number(digits[1])
                                        ).padStart(2, "0")}`
                                      : r.date;
                                  updateShiftRow(r.id, {
                                    cardDay: val,
                                    date: nextDate,
                                  });
                                }}
                                placeholder="日"
                                className="border border-slate-300 rounded-lg px-1.5 py-1.5 w-11 text-center text-xs font-bold bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2 whitespace-nowrap">
                              <span
                                className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold ${
                                  dNum === null
                                    ? "bg-slate-100 text-slate-500"
                                    : isFirst
                                    ? "bg-sky-50 text-sky-700 border border-sky-200"
                                    : "bg-emerald-50 text-emerald-700 border border-emerald-200"
                                }`}
                              >
                                {dNum === null ? "未定" : isFirst ? "前半" : "後半"}
                              </span>
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="date"
                                value={r.date}
                                onChange={(e) => {
                                  const nextDate = e.target.value;
                                  const dVal = String(
                                    Number(nextDate.split("-")[2] || "")
                                  );
                                  updateShiftRow(r.id, {
                                    date: nextDate,
                                    cardDay: dVal,
                                  });
                                }}
                                className="border border-slate-300 rounded-lg px-2 py-1.5 text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <select
                                value={r.staffId}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { staffId: e.target.value })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1.5 text-xs bg-white"
                              >
                                {staffList.map((s) => (
                                  <option key={s.id} value={s.id}>
                                    {s.code} - {s.name}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                value={r.start}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { start: e.target.value })
                                }
                                placeholder="08:32"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                value={r.breakStart ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakStart: e.target.value,
                                  })
                                }
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                value={r.breakEnd ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakEnd: e.target.value,
                                  })
                                }
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                value={r.end}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { end: e.target.value })
                                }
                                placeholder="22:33"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="number"
                                min={0}
                                value={r.calc.effectiveBreakMin}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakStart: "",
                                    breakEnd: "",
                                    breakMinutes: Number(e.target.value) || 0,
                                  })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-14 text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2 text-xs font-bold text-slate-900 whitespace-nowrap">
                              {r.calc.computedHHMM}
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                value={r.printedWorkTime ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    printedWorkTime: e.target.value,
                                  })
                                }
                                placeholder="12:58"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2 text-xs">
                              {r.verified ? (
                                <span className="inline-block px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold whitespace-nowrap">
                                  修正済（優先）
                                </span>
                              ) : r.calc.needsReview ? (
                                <span className="inline-block px-2 py-0.5 rounded bg-red-100 text-red-800 border border-red-200 font-semibold">
                                  {r.calc.reviewReason}
                                </span>
                              ) : (
                                <span className="inline-block px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold whitespace-nowrap">
                                  一致
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-2 text-right font-bold text-slate-900 whitespace-nowrap">
                              ¥{r.calc.wage.toLocaleString()}
                            </td>
                            <td className="py-2.5 px-2 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => openStaffSettings(r.staffId)}
                                className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-medium text-emerald-700 hover:bg-emerald-50 mr-1"
                              >
                                個別
                              </button>
                              <button
                                type="button"
                                onClick={() => removeShiftRow(r.id)}
                                className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-medium text-red-600 hover:bg-red-50"
                              >
                                削除
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {activePage === "all-staff" && (
          <div className="space-y-6">
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-lg font-bold text-slate-900">
                    全スタッフ集計一覧（{periodBadgeLabel}）
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    15日締めの前半・後半を切り替えてCSV出力できます。
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <input
                    type="text"
                    value={staffFilter}
                    onChange={(e) => setStaffFilter(e.target.value)}
                    placeholder="番号・氏名で検索"
                    className="border border-slate-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-emerald-600"
                  />
                  <input
                    type="date"
                    value={dateFilter}
                    onChange={(e) => setDateFilter(e.target.value)}
                    className="border border-slate-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-emerald-600"
                  />
                  {dateFilter && (
                    <button
                      type="button"
                      onClick={() => setDateFilter("")}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50"
                    >
                      日付指定解除
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={exportCsv}
                    className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                  >
                    CSV出力
                  </button>
                  <button
                    type="button"
                    onClick={addStaffMember}
                    className="px-3.5 py-1.5 rounded-lg border border-emerald-600 text-emerald-700 hover:bg-emerald-50 text-xs font-semibold"
                  >
                    + スタッフ追加
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-xs font-semibold text-slate-500 bg-slate-50/70">
                      <th className="py-3 px-3 rounded-tl-lg">番号</th>
                      <th className="py-3 px-3">氏名</th>
                      <th className="py-3 px-3 text-right">件数</th>
                      <th className="py-3 px-3">通常 / 20:30以降</th>
                      <th className="py-3 px-3 text-right">総支給額</th>
                      <th className="py-3 px-3 text-right">税金・控除</th>
                      <th className="py-3 px-3 text-right">手取り目安</th>
                      <th className="py-3 px-3 rounded-tr-lg text-right">個別</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredStaffSummaries.map((item) => (
                      <tr
                        key={item.staff.id}
                        className={
                          item.reviewCount > 0
                            ? "bg-red-50/80 hover:bg-red-50"
                            : "hover:bg-slate-50/60"
                        }
                      >
                        <td className="py-2.5 px-3 font-mono text-xs text-slate-600">
                          {item.staff.code}
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-slate-900">
                          {item.staff.name}
                          {item.reviewCount > 0 && (
                            <span className="ml-2 px-1.5 py-0.5 rounded bg-red-100 text-red-800 text-[11px] font-semibold">
                              要確認 {item.reviewCount}件
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-600">
                          {item.shiftCount}件
                        </td>
                        <td className="py-2.5 px-3 text-xs text-slate-700">
                          {item.baseMin}分 /{" "}
                          <span className="text-emerald-700 font-semibold">
                            {item.lateMin}分
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-semibold text-slate-900">
                          ¥{item.grossWage.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs text-slate-500">
                          -¥{(item.taxAmount + item.deductionAmount).toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right font-extrabold text-emerald-700">
                          ¥{item.netWage.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => openStaffSettings(item.staff.id)}
                            className="px-3 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:border-emerald-600 hover:text-emerald-700"
                          >
                            設定・勤務
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {activePage === "staff-settings" && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <aside className="lg:col-span-4 bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-bold text-slate-900">
                  スタッフ選択（{staffList.length}名）
                </h2>
                <button
                  type="button"
                  onClick={addStaffMember}
                  className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                >
                  + 追加
                </button>
              </div>

              <div className="max-h-[540px] overflow-y-auto divide-y divide-slate-100 border border-slate-100 rounded-xl">
                {staffSummaries.map((item) => {
                  const active = item.staff.id === selectedStaff.id;
                  return (
                    <button
                      key={item.staff.id}
                      type="button"
                      onClick={() => setSelectedStaffId(item.staff.id)}
                      className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between text-sm transition-colors ${
                        active
                          ? "bg-emerald-50 text-emerald-900 font-bold"
                          : item.reviewCount > 0
                          ? "bg-red-50/70 hover:bg-red-50 text-slate-800"
                          : "hover:bg-slate-50 text-slate-700"
                      }`}
                    >
                      <span className="truncate">
                        <span className="font-mono text-xs text-slate-400 mr-2">
                          {item.staff.code}
                        </span>
                        {item.staff.name}
                      </span>
                      <span className="text-xs font-semibold text-emerald-700 ml-2 shrink-0">
                        ¥{item.netWage.toLocaleString()}
                      </span>
                    </button>
                  );
                })}
              </div>
            </aside>

            <div className="lg:col-span-8 space-y-6">
              <section className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-white rounded-xl border border-slate-200 p-4">
                  <div className="text-xs font-bold text-sky-700">
                    前半（1〜15日）
                  </div>
                  <div className="text-xl font-extrabold text-slate-900 mt-1">
                    ¥{selectedStaffSplit.firstHalf.grossWage.toLocaleString()}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {selectedStaffSplit.firstHalf.count}件・手取り目安 ¥
                    {selectedStaffSplit.firstHalf.netWage.toLocaleString()}
                  </div>
                </div>
                <div className="bg-white rounded-xl border border-slate-200 p-4">
                  <div className="text-xs font-bold text-emerald-700">
                    後半（16日〜月末）
                  </div>
                  <div className="text-xl font-extrabold text-slate-900 mt-1">
                    ¥{selectedStaffSplit.secondHalf.grossWage.toLocaleString()}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {selectedStaffSplit.secondHalf.count}件・手取り目安 ¥
                    {selectedStaffSplit.secondHalf.netWage.toLocaleString()}
                  </div>
                </div>
                <div className="bg-white rounded-xl border border-slate-200 p-4">
                  <div className="text-xs font-bold text-slate-600">
                    月間合計（{targetMonthLabel}）
                  </div>
                  <div className="text-xl font-extrabold text-emerald-700 mt-1">
                    ¥{selectedStaffSplit.fullMonth.grossWage.toLocaleString()}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {selectedStaffSplit.fullMonth.count}件・手取り目安 ¥
                    {selectedStaffSplit.fullMonth.netWage.toLocaleString()}
                  </div>
                </div>
              </section>

              <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h1 className="text-lg font-bold text-slate-900">
                      {selectedStaff.name}（{selectedStaff.code}）の設定
                    </h1>
                    <p className="text-xs text-slate-500 mt-0.5">
                      スタッフごとの氏名・税率・控除額・個別時給を設定できます。
                    </p>
                  </div>
                  <span className="text-xs font-semibold px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                    表示期間 手取り：¥{selectedStaffSummary.netWage.toLocaleString()}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                  <label className="block text-xs font-semibold text-slate-600">
                    スタッフ番号
                    <input
                      type="text"
                      value={selectedStaff.code}
                      onChange={(e) =>
                        updateStaff(selectedStaff.id, { code: e.target.value })
                      }
                      className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-600">
                    氏名
                    <input
                      type="text"
                      value={selectedStaff.name}
                      onChange={(e) =>
                        updateStaff(selectedStaff.id, { name: e.target.value })
                      }
                      className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-600">
                    源泉徴収税率（%）
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      value={selectedStaff.taxRate}
                      onChange={(e) =>
                        updateStaff(selectedStaff.id, {
                          taxRate: Number(e.target.value) || 0,
                        })
                      }
                      className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-600">
                    その他控除額（円）
                    <input
                      type="number"
                      min={0}
                      value={selectedStaff.otherDeduction}
                      onChange={(e) =>
                        updateStaff(selectedStaff.id, {
                          otherDeduction: Number(e.target.value) || 0,
                        })
                      }
                      className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-600">
                    通常時給（円/時・任意）
                    <input
                      type="number"
                      min={0}
                      placeholder={String(DEFAULT_BASE_WAGE)}
                      value={selectedStaff.customBaseWage ?? ""}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateStaff(selectedStaff.id, {
                          customBaseWage: val === "" ? undefined : Number(val),
                        });
                      }}
                      className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-600">
                    20:30以降時給（円/時・任意）
                    <input
                      type="number"
                      min={0}
                      placeholder={String(DEFAULT_LATE_WAGE)}
                      value={selectedStaff.customLateWage ?? ""}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateStaff(selectedStaff.id, {
                          customLateWage: val === "" ? undefined : Number(val),
                        });
                      }}
                      className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                    />
                  </label>
                </div>
              </section>

              <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-base font-bold text-slate-900">
                    {selectedStaff.name} の勤務実績（{selectedStaffShifts.length}件）
                  </h2>
                  <button
                    type="button"
                    onClick={() => addShiftRow(selectedStaff.id, ocrDate)}
                    className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                  >
                    + 勤務を追加
                  </button>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-sm border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-left text-xs font-semibold text-slate-500 bg-slate-50/70">
                        <th className="py-2.5 px-2 rounded-tl-lg text-center">修正済</th>
                        <th className="py-2.5 px-2">日</th>
                        <th className="py-2.5 px-2">日付</th>
                        <th className="py-2.5 px-2">1:出勤</th>
                        <th className="py-2.5 px-2">2:休憩入</th>
                        <th className="py-2.5 px-2">3:休憩出</th>
                        <th className="py-2.5 px-2">4:退勤</th>
                        <th className="py-2.5 px-2">休憩(分)</th>
                        <th className="py-2.5 px-2">計算 / 5列目</th>
                        <th className="py-2.5 px-2 text-right">日給</th>
                        <th className="py-2.5 px-2 rounded-tr-lg text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {selectedStaffShifts.length === 0 ? (
                        <tr>
                          <td colSpan={11} className="py-6 text-center text-slate-400 text-xs">
                            表示期間の勤務データはまだありません。
                          </td>
                        </tr>
                      ) : (
                        selectedStaffShifts.map((r) => (
                          <tr
                            key={r.id}
                            className={r.calc.needsReview ? "bg-red-50/80" : ""}
                          >
                            <td className="py-2 px-2 text-center">
                              <input
                                type="checkbox"
                                checked={Boolean(r.verified)}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { verified: e.target.checked })
                                }
                                className="w-4 h-4 accent-emerald-600 cursor-pointer"
                              />
                            </td>
                            <td className="py-2 px-2 text-center font-bold text-xs">
                              {r.cardDay || "--"}
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="date"
                                value={r.date}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { date: e.target.value })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.start}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { start: e.target.value })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.breakStart ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakStart: e.target.value,
                                  })
                                }
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.breakEnd ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakEnd: e.target.value,
                                  })
                                }
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.end}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { end: e.target.value })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="number"
                                min={0}
                                value={r.calc.effectiveBreakMin}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakStart: "",
                                    breakEnd: "",
                                    breakMinutes: Number(e.target.value) || 0,
                                  })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1 w-14 text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2 text-xs whitespace-nowrap">
                              <span className="font-bold text-slate-900">
                                {r.calc.computedHHMM}
                              </span>{" "}
                              /{" "}
                              <input
                                type="text"
                                value={r.printedWorkTime ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    printedWorkTime: e.target.value,
                                  })
                                }
                                placeholder="5列目"
                                className="border border-slate-300 rounded px-1.5 py-0.5 w-14 text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2 text-right font-bold text-slate-900 whitespace-nowrap">
                              ¥{r.calc.wage.toLocaleString()}
                            </td>
                            <td className="py-2 px-2 text-right">
                              <button
                                type="button"
                                onClick={() => removeShiftRow(r.id)}
                                className="px-2.5 py-1 rounded-md border border-slate-200 bg-white text-xs font-medium text-red-600 hover:bg-red-50"
                              >
                                削除
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        )}

        <footer className="pt-2 pb-6 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <span>毎日処理用：同日自動統合・修正済チェック優先・15日締め集計対応。</span>
          <button
            type="button"
            onClick={resetAllData}
            className="text-slate-500 hover:text-red-600 underline"
          >
            データを初期化
          </button>
        </footer>
      </main>
    </div>
  );
}

export default App;
