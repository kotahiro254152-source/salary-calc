import { useEffect, useMemo, useState } from "react";

type ShiftEntry = {
  id: string;
  staffId: string;
  date: string;
  cardDay?: string; // 印字左側の横向き日にち（例: "18"）
  start: string;
  end: string;
  breakStart?: string;
  breakEnd?: string;
  breakMinutes: number;
  printedWorkTime?: string;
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

type PersistedState = {
  staffList: StaffProfile[];
  shifts: ShiftEntry[];
  selectedStaffId: string;
  ocrDate: string;
  ocrDefaultStaffId: string;
};

const STORAGE_KEY = "salary_manager_daily_v3";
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

function buildDateFromBaseAndDay(baseDateStr: string, rawDay: unknown): {
  date: string;
  cardDay: string;
  dayMissing: boolean;
} {
  const fallbackDate = baseDateStr || todayString();
  const [yPart, mPart] = fallbackDate.split("-");
  const year = yPart || String(new Date().getFullYear());
  const month = mPart || String(new Date().getMonth() + 1).padStart(2, "0");

  if (typeof rawDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDay.trim())) {
    const clean = rawDay.trim();
    const dOnly = String(Number(clean.split("-")[2] || ""));
    return { date: clean, cardDay: dOnly, dayMissing: false };
  }

  const strVal = rawDay == null ? "" : String(rawDay).trim();
  const digitsMatch = /(\d{1,2})/.exec(strVal);
  if (digitsMatch) {
    const dayNum = Number(digitsMatch[1]);
    if (dayNum >= 1 && dayNum <= 31) {
      const dd = String(dayNum).padStart(2, "0");
      return {
        date: `${year}-${month}-${dd}`,
        cardDay: String(dayNum),
        dayMissing: false,
      };
    }
  }

  return {
    date: fallbackDate,
    cardDay: "",
    dayMissing: true,
  };
}

function createInitialStaff(): StaffProfile[] {
  return Array.from({ length: 30 }, (_, i) => {
    const num = i + 1;
    const code = String(num).padStart(3, "0");
    return {
      id: `staff-${code}`,
      code,
      name: num === 1 ? "小谷彰宏" : `スタッフ ${code}`,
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
      needsReview: true,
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

  const reasons: string[] = [];
  if (!entry.cardDay || !entry.cardDay.trim()) {
    reasons.push("左の日にち未確認");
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

  const needsReview = reasons.length > 0;
  const reviewReason = needsReview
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
    const shifts = Array.isArray(parsed.shifts) ? parsed.shifts : fallbackShifts;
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

  const staffSummaries = useMemo(() => {
    return staffList.map((staff) => {
      const targetRows = calculatedShifts.filter((r) => {
        if (r.staffId !== staff.id) return false;
        if (dateFilter && r.date !== dateFilter) return false;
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
  }, [staffList, calculatedShifts, dateFilter]);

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
    };
    setShifts((prev) => [newRow, ...prev]);
  };

  const updateShiftRow = (id: string, patch: Partial<ShiftEntry>) => {
    setShifts((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const updated = { ...r, ...patch };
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
      })
    );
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
    setOcrStatus("タイムカード画像と横向き日にちを読み取り中...");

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

          const dateInfo = buildDateFromBaseAndDay(ocrDate, rawDayCandidate);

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
            date: dateInfo.date,
            cardDay: dateInfo.cardDay,
            start: String(item.start || ""),
            end: String(item.end || ""),
            breakStart,
            breakEnd,
            breakMinutes: computedBreak,
            printedWorkTime:
              typeof item.printedWorkTime === "string"
                ? item.printedWorkTime
                : typeof item.printed_work_time === "string"
                ? item.printed_work_time
                : "",
          };
        });

        // 同一スタッフ・同日・同一出勤/退勤の重複行は追加せず更新（未確認だった項目の補完・再確認）
        let addedCount = 0;
        let updatedCount = 0;
        const nextShifts = [...shifts];

        for (const inc of incomingRows) {
          const matchIdx = nextShifts.findIndex(
            (ex) =>
              ex.staffId === inc.staffId &&
              ex.date === inc.date &&
              ex.start.trim() === inc.start.trim() &&
              ex.end.trim() === inc.end.trim()
          );

          if (matchIdx !== -1) {
            const existing = nextShifts[matchIdx];
            nextShifts[matchIdx] = {
              ...existing,
              cardDay: inc.cardDay || existing.cardDay,
              breakStart: inc.breakStart || existing.breakStart,
              breakEnd: inc.breakEnd || existing.breakEnd,
              breakMinutes:
                inc.breakMinutes > 0 ? inc.breakMinutes : existing.breakMinutes,
              printedWorkTime: inc.printedWorkTime || existing.printedWorkTime,
            };
            updatedCount += 1;
          } else {
            nextShifts.unshift(inc);
            addedCount += 1;
          }
        }

        setStaffList(workingStaff);
        setShifts(nextShifts);

        const assignedNames = Array.from(
          new Set(
            incomingRows
              .map((c) => workingStaff.find((s) => s.id === c.staffId)?.name)
              .filter(Boolean)
          )
        );
        setOcrStatus(
          `読取 ${incomingRows.length}件（新規追加 ${addedCount}件 / 重複更新 ${updatedCount}件・割当: ${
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
    const headers = [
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
    a.download = `salary-summary-${dateFilter || todayString()}.csv`;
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
    const [yPart, mPart] = (ocrDate || todayString()).split("-");
    const ymPrefix = `${yPart}-${mPart}-`;
    return calculatedShifts.filter(
      (r) => r.date === ocrDate || r.date.startsWith(ymPrefix)
    );
  }, [calculatedShifts, ocrDate]);

  const selectedStaffShifts = useMemo(() => {
    return calculatedShifts.filter((r) => r.staffId === selectedStaff.id);
  }, [calculatedShifts, selectedStaff.id]);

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
          <div>
            <span className="font-semibold">計算ルール：</span>
            左の横向き日にち＋1(出勤)〜4(退勤) − (2:休憩入〜3:休憩出 / 休憩分) ／ 重複は更新し、未確認・差異は薄い赤色表示
          </div>
          <div className="font-bold text-emerald-800">
            全スタッフ手取り合計：¥{grandTotals.netWage.toLocaleString()}
          </div>
        </div>

        {activePage === "ocr" && (
          <div className="space-y-6">
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-lg font-bold text-slate-900">
                    日次タイムカード読み取り
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    時間の左にある横向き日にちを抽出し、同日・同一打刻の重複は自動で更新します。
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

              <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end bg-slate-50/80 border border-slate-200/80 rounded-xl p-4">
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
                    {ocrDate.slice(0, 7)} の読み取り・照合データ（{dailyOcrShifts.length}件）
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    横向き日にち・5列目照合が未確認または差異がある行は薄い赤色で表示されます。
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
                      <th className="py-3 px-2 rounded-tl-lg">日にち(日)</th>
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
                        <td colSpan={13} className="py-8 text-center text-slate-400 text-sm">
                          対象月のデータはまだありません。
                        </td>
                      </tr>
                    ) : (
                      dailyOcrShifts.map((r) => (
                        <tr
                          key={r.id}
                          className={
                            r.calc.needsReview
                              ? "bg-red-50/80 hover:bg-red-50"
                              : "hover:bg-slate-50/60"
                          }
                        >
                          <td className="py-2.5 px-2">
                            <input
                              type="text"
                              value={r.cardDay ?? ""}
                              onChange={(e) => {
                                const val = e.target.value;
                                const digits = /(\d{1,2})/.exec(val);
                                const [yPart, mPart] = r.date.split("-");
                                const nextDate =
                                  digits && Number(digits[1]) >= 1 && Number(digits[1]) <= 31
                                    ? `${yPart}-${mPart}-${String(Number(digits[1])).padStart(
                                        2,
                                        "0"
                                      )}`
                                    : r.date;
                                updateShiftRow(r.id, {
                                  cardDay: val,
                                  date: nextDate,
                                });
                              }}
                              placeholder="日"
                              className="border border-slate-300 rounded-lg px-1.5 py-1.5 w-12 text-center text-xs font-bold bg-white"
                            />
                          </td>
                          <td className="py-2.5 px-2">
                            <input
                              type="date"
                              value={r.date}
                              onChange={(e) => {
                                const nextDate = e.target.value;
                                const dVal = String(Number(nextDate.split("-")[2] || ""));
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
                              className="border border-slate-300 rounded-lg px-2 py-1.5 w-[68px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2.5 px-2">
                            <input
                              type="text"
                              value={r.breakStart ?? ""}
                              onChange={(e) =>
                                updateShiftRow(r.id, { breakStart: e.target.value })
                              }
                              placeholder="--:--"
                              className="border border-slate-300 rounded-lg px-2 py-1.5 w-[68px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2.5 px-2">
                            <input
                              type="text"
                              value={r.breakEnd ?? ""}
                              onChange={(e) =>
                                updateShiftRow(r.id, { breakEnd: e.target.value })
                              }
                              placeholder="--:--"
                              className="border border-slate-300 rounded-lg px-2 py-1.5 w-[68px] text-xs bg-white"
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
                              className="border border-slate-300 rounded-lg px-2 py-1.5 w-[68px] text-xs bg-white"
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
                              className="border border-slate-300 rounded-lg px-2 py-1.5 w-[68px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2.5 px-2 text-xs">
                            {r.calc.needsReview ? (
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
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {activePage === "all-staff" && (
          <div className="space-y-6">
            <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white rounded-2xl border border-slate-200 p-5">
                <div className="text-xs font-semibold text-slate-500">対象スタッフ数</div>
                <div className="text-2xl font-extrabold text-slate-900 mt-1">
                  {staffList.length}名
                </div>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-5">
                <div className="text-xs font-semibold text-slate-500">
                  合計勤務（通常 / 20:30以降）
                </div>
                <div className="text-lg font-extrabold text-slate-900 mt-1.5">
                  {grandTotals.baseMin}分 /{" "}
                  <span className="text-emerald-700">{grandTotals.lateMin}分</span>
                </div>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-5">
                <div className="text-xs font-semibold text-slate-500">全スタッフ総支給額</div>
                <div className="text-2xl font-extrabold text-slate-900 mt-1">
                  ¥{grandTotals.grossWage.toLocaleString()}
                </div>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-5">
                <div className="text-xs font-semibold text-slate-500">全スタッフ手取り目安</div>
                <div className="text-2xl font-extrabold text-emerald-700 mt-1">
                  ¥{grandTotals.netWage.toLocaleString()}
                </div>
              </div>
            </section>

            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-lg font-bold text-slate-900">全スタッフ集計一覧</h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    要確認の行があるスタッフは薄い赤色で表示されます。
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
                      全期間に戻す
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
                    手取り目安：¥{selectedStaffSummary.netWage.toLocaleString()}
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
                        <th className="py-2.5 px-2 rounded-tl-lg">日</th>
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
                          <td colSpan={10} className="py-6 text-center text-slate-400 text-xs">
                            このスタッフの勤務データはまだありません。
                          </td>
                        </tr>
                      ) : (
                        selectedStaffShifts.map((r) => (
                          <tr
                            key={r.id}
                            className={r.calc.needsReview ? "bg-red-50/80" : ""}
                          >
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
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[68px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.breakStart ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { breakStart: e.target.value })
                                }
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[68px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.breakEnd ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { breakEnd: e.target.value })
                                }
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[68px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={r.end}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { end: e.target.value })
                                }
                                className="border border-slate-300 rounded-lg px-2 py-1 w-[68px] text-xs bg-white"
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
          <span>毎日処理用：横向き日にち＋重複更新＋計算時間優先で自動保存します。</span>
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
