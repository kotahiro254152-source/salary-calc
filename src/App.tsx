import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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
  verified?: boolean;
  handwrittenNote?: boolean;
  specialBaseWage?: number; // ★その日だけの通常時給
  specialLateWage?: number; // ★その日だけの20:30以降時給
};

type SavingsLog = {
  id: string;
  date: string;
  type: "deposit" | "withdraw";
  amount: number;
  memo?: string;
};

type StaffProfile = {
  id: string;
  code: string;
  name: string;
  taxRate: number;
  otherDeduction: number;
  otherAllowance?: number; // その他手当（自由加算・円）
  customBaseWage?: number;
  customLateWage?: number;
  transportPerTrip?: number; // 往復1回の交通費（円）
  savingsLogs?: SavingsLog[]; // 貯金・引出の履歴
  deleted?: boolean; // 削除済みフラグ（データは残す）
  monthlyCardCodes?: Record<string, string>; // ★例: { "2027-01": "009" } 月ごとの一時的な認識番号
};

type PageKey = "ocr" | "all-staff" | "staff-settings" | "deleted-staff";
type PeriodKey = "all" | "first-half" | "second-half";
type SortKey = "date-asc" | "date-desc" | "staff-asc" | "review-first";

type PersistedState = {
  staffList: StaffProfile[];
  shifts: ShiftEntry[];
  selectedStaffId: string;
  ocrDate: string;
  ocrDefaultStaffId: string;
};

const STORAGE_KEY = "salary_manager_daily_v8";
const DEFAULT_BASE_WAGE = 1500;
const DEFAULT_LATE_WAGE = 2000;
const LATE_START_MIN = 20 * 60 + 30;

// Supabase 自動同期設定（REST API直接利用・追加インストール不要）
const SUPABASE_URL = "https://qbfqdrzswwrinchdfpjv.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_MO4305NvX3dDm64CKLzs-A_M-t73n1k";
const SUPABASE_TABLE = "salary_app_state";
const SUPABASE_ROW_ID = "main";
const INBOX_TABLE = "line_inbox";

function toHalfWidthAscii(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
    )
    .replace(/[：；]/g, ":")
    .replace(/[．。]/g, ".")
    .replace(/[ー－−―]/g, "-");
}

function normalizeIntegerInput(raw: string): string {
  return toHalfWidthAscii(raw).replace(/\D/g, "");
}

function normalizeDecimalInput(raw: string): string {
  const half = toHalfWidthAscii(raw).replace(/[^\d.]/g, "");
  const parts = half.split(".");
  if (parts.length <= 2) return half;
  return `${parts[0]}.${parts.slice(1).join("")}`;
}

function normalizeTimeInput(raw: string): string {
  if (!raw) return "";
  const half = toHalfWidthAscii(raw).replace(/\s+/g, "").trim();
  if (!half) return "";

  const colonMatch = /^(\d{1,2}):(\d{1,2})$/.exec(half);
  if (colonMatch) {
    const h = Number(colonMatch[1]);
    const m = Number(colonMatch[2]);
    if (h >= 0 && h <= 29 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
    return half;
  }

  const digitsOnly = half.replace(/\D/g, "");
  if (digitsOnly.length === 4) {
    const h = Number(digitsOnly.slice(0, 2));
    const m = Number(digitsOnly.slice(2, 4));
    if (h >= 0 && h <= 29 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  } else if (digitsOnly.length === 3) {
    const h = Number(digitsOnly.slice(0, 1));
    const m = Number(digitsOnly.slice(1, 3));
    if (h >= 0 && h <= 29 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }

  return half;
}

function todayString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getDayNumber(dateStr: string, cardDay?: string): number | null {
  const cardDigits = /^(\d{1,2})$/.exec(normalizeIntegerInput(cardDay ?? ""));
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

function calcSavingsBalance(staff: StaffProfile): number {
  const logs = Array.isArray(staff.savingsLogs) ? staff.savingsLogs : [];
  return logs.reduce((acc, log) => {
    const amt = Math.max(0, Number(log.amount) || 0);
    return log.type === "deposit" ? acc + amt : acc - amt;
  }, 0);
}

function resolveDayForCardHalf(
  rawDay: unknown,
  baseDateStr: string,
  isSecondHalf: boolean
): {
  date: string;
  cardDay: string;
  found: boolean;
} {
  const fallbackDate = baseDateStr || todayString();
  const [yPart, mPart] = fallbackDate.split("-");
  const year = yPart || String(new Date().getFullYear());
  const month = mPart || String(new Date().getMonth() + 1).padStart(2, "0");

  if (typeof rawDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDay.trim())) {
    const clean = rawDay.trim();
    const parts = clean.split("-");
    let dNum = Number(parts[2] || "");
    if (dNum >= 1 && dNum <= 31) {
      if (isSecondHalf && dNum <= 15) {
        dNum = Math.min(31, dNum + 15);
      }
      const dd = String(dNum).padStart(2, "0");
      return {
        date: `${parts[0]}-${parts[1]}-${dd}`,
        cardDay: String(dNum),
        found: true,
      };
    }
  }

  const strVal = rawDay == null ? "" : toHalfWidthAscii(String(rawDay)).trim();
  const match = /(\d{1,2})/.exec(strVal);
  if (match) {
    let dayNum = Number(match[1]);
    if (dayNum >= 1 && dayNum <= 31) {
      if (isSecondHalf && dayNum <= 15) {
        dayNum = Math.min(31, dayNum + 15);
      }
      const dd = String(dayNum).padStart(2, "0");
      return {
        date: `${year}-${month}-${dd}`,
        cardDay: String(dayNum),
        found: true,
      };
    }
  }

  return {
    date: fallbackDate,
    cardDay: "",
    found: false,
  };
}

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
      specialBaseWage: primary.specialBaseWage ?? secondary.specialBaseWage,
      specialLateWage: primary.specialLateWage ?? secondary.specialLateWage,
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
      otherAllowance: 0,
      transportPerTrip: 0,
      savingsLogs: [],
      deleted: false,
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
  const normalized = normalizeTimeInput(hhmm);
  const m = /^(\d{1,2}):(\d{2})$/.exec(normalized);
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

  const reasons: string[] = [];
  if (entry.handwrittenNote) {
    reasons.push("手書き打刻");
  }
  if (!entry.cardDay || !entry.cardDay.trim()) {
    reasons.push("日にち未確認");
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
    const raw =
      localStorage.getItem(STORAGE_KEY) ||
      localStorage.getItem("salary_manager_daily_v7");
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
  const [ocrSortKey, setOcrSortKey] = useState<SortKey>("date-asc");
  const [cardHalfHint, setCardHalfHint] = useState<"second" | "first">("second");
  const [staffList, setStaffList] = useState<StaffProfile[]>(initial.staffList);
  const [shifts, setShifts] = useState<ShiftEntry[]>(initial.shifts);
  const [selectedStaffId, setSelectedStaffId] = useState<string>(initial.selectedStaffId);
  const [ocrDate, setOcrDate] = useState<string>(initial.ocrDate);
  const [ocrDefaultStaffId, setOcrDefaultStaffId] = useState<string>(
    initial.ocrDefaultStaffId
  );

  const [depositInput, setDepositInput] = useState<string>("");
  const [withdrawInput, setWithdrawInput] = useState<string>("");
  const [savingsMemo, setSavingsMemo] = useState<string>("");
  const [taxRateInput, setTaxRateInput] = useState<string>(
    String(initial.staffList[0]?.taxRate ?? 10.21)
  );

  const [imageFiles, setImageFiles] = useState<File[]>([]);
  const [ocrStatus, setOcrStatus] = useState<string>("");
  const [isLoadingOcr, setIsLoadingOcr] = useState<boolean>(false);
  const [staffFilter, setStaffFilter] = useState<string>("");
  const [dateFilter, setDateFilter] = useState<string>("");

  const [syncStatus, setSyncStatus] = useState<
    "idle" | "loading" | "saving" | "synced" | "error"
  >("loading");
  const [syncMessage, setSyncMessage] = useState<string>("クラウド接続中...");
  const hasLoadedCloudRef = useRef<boolean>(false);
  const skipNextSaveRef = useRef<boolean>(false);

  const activeStaffList = useMemo(
    () => staffList.filter((s) => !s.deleted),
    [staffList]
  );

  const deletedStaffList = useMemo(
    () => staffList.filter((s) => Boolean(s.deleted)),
    [staffList]
  );

  const saveToSupabase = useCallback(async (payload: PersistedState) => {
    try {
      setSyncStatus("saving");
      setSyncMessage("クラウド保存中...");
      const res = await fetch(`${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify({
          id: SUPABASE_ROW_ID,
          data: payload,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      setSyncStatus("synced");
      setSyncMessage("☁ クラウド同期済");
    } catch (err: any) {
      setSyncStatus("error");
      setSyncMessage(`保存エラー: ${err?.message || "不明"}`);
    }
  }, []);

  const loadFromSupabase = useCallback(
    async (pushIfEmpty = false) => {
      try {
        setSyncStatus("loading");
        setSyncMessage("クラウド読込中...");
        const res = await fetch(
          `${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}?id=eq.${SUPABASE_ROW_ID}&select=data,updated_at`,
          {
            method: "GET",
            headers: {
              apikey: SUPABASE_PUBLISHABLE_KEY,
            },
          }
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const rows = (await res.json()) as Array<{
          data?: Partial<PersistedState>;
        }>;
        const remote = rows?.[0]?.data;

        let workingStaff: StaffProfile[] =
          remote && Array.isArray(remote.staffList) && remote.staffList.length > 0
            ? [...remote.staffList]
            : [...initial.staffList];
        let workingShifts: ShiftEntry[] =
          remote && Array.isArray(remote.shifts)
            ? mergeDuplicateSameDateRows(remote.shifts)
            : [...initial.shifts];
        let importedCount = 0;

        // ★ line_inbox に溜まったLINE受信データを順番に取り込み（衝突ゼロ）
        try {
          const inboxRes = await fetch(
            `${SUPABASE_URL}/rest/v1/${INBOX_TABLE}?processed=eq.false&order=created_at.asc&select=id,payload`,
            {
              method: "GET",
              headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
            }
          );
          if (inboxRes.ok) {
            const inboxRows = (await inboxRes.json()) as Array<{
              id: string;
              payload?: any;
            }>;
            if (Array.isArray(inboxRows) && inboxRows.length > 0) {
              const normalizeName = (s: string) =>
                s.replace(/[\s ]+/g, "").replace(/(さん|氏|様)$/g, "").toLowerCase();

              const processedIds: string[] = [];

              for (const row of inboxRows) {
                const p = row.payload;
                if (!p || !Array.isArray(p.shifts) || p.shifts.length === 0) {
                  processedIds.push(row.id);
                  continue;
                }
                const baseDate = String(p.baseDate || todayString());
                const [yPart, mPart] = baseDate.split("-");
                const topName = String(p.staffName || "").trim();
                const cardCode = String(p.cardCode || "").replace(/\D/g, "");

                const ymKey = `${yPart}-${mPart}`; // ★例: "2027-01"（その月だけで判定）

                // 1. その月だけのカード番号（monthlyCardCodes[ymKey]）で名寄せ
                let matchedId: string | null = null;
                if (cardCode) {
                  const byMonthCodeIdx = workingStaff.findIndex(
                    (s) =>
                      !s.deleted &&
                      String(s.monthlyCardCodes?.[ymKey] || "").replace(/\D/g, "") ===
                        cardCode
                  );
                  if (byMonthCodeIdx !== -1) {
                    const target = workingStaff[byMonthCodeIdx];
                    // もし相手がまだ仮名「スタッフ 009」のままなら氏名で自動更新
                    if (topName && /^スタッフ\s*\d+$/.test(target.name.trim())) {
                      workingStaff[byMonthCodeIdx] = { ...target, name: topName };
                    }
                    matchedId = target.id;
                  }
                }

                // 2. 補助：2日分以上の打刻時刻が完全一致するスタッフを探す
                if (!matchedId && p.shifts.length >= 2) {
                  const matchCounts = new Map<string, number>();
                  for (const item of p.shifts) {
                    const dayStr = String(
                      item.day ?? item.dayOfMonth ?? item.cardDay ?? ""
                    ).replace(/\D/g, "");
                    const dayNum = Number(dayStr);
                    const date =
                      dayNum >= 1 && dayNum <= 31
                        ? `${yPart}-${mPart}-${String(dayNum).padStart(2, "0")}`
                        : baseDate;
                    const start = normalizeTimeInput(String(item.start || ""));
                    const end = normalizeTimeInput(String(item.end || ""));
                    if (!start || !end) continue;
                    for (const ex of workingShifts) {
                      if (ex.date === date && ex.start === start && ex.end === end) {
                        matchCounts.set(
                          ex.staffId,
                          (matchCounts.get(ex.staffId) || 0) + 1
                        );
                      }
                    }
                  }
                  let bestId: string | null = null;
                  let bestCnt = 0;
                  for (const [sid, cnt] of matchCounts.entries()) {
                    if (cnt >= 2 && cnt > bestCnt) {
                      bestCnt = cnt;
                      bestId = sid;
                    }
                  }
                  if (bestId) matchedId = bestId;
                }

                // 3. 氏名で名寄せ or 新規作成（見つけたら「その月だけの認識番号」を記録）
                if (!matchedId) {
                  const norm = normalizeName(topName);
                  if (norm) {
                    const foundIdx = workingStaff.findIndex((s) => {
                      if (s.deleted) return false;
                      const ns = normalizeName(s.name);
                      return (
                        ns &&
                        !/^スタッフ\d+$/.test(ns) &&
                        (ns === norm || ns.includes(norm) || norm.includes(ns))
                      );
                    });
                    if (foundIdx !== -1) {
                      matchedId = workingStaff[foundIdx].id;
                    } else {
                      const placeholderIdx = workingStaff.findIndex(
                        (s) => !s.deleted && /^スタッフ\s*\d+$/.test(s.name.trim())
                      );
                      if (placeholderIdx !== -1) {
                        workingStaff[placeholderIdx] = {
                          ...workingStaff[placeholderIdx],
                          name: topName,
                        };
                        matchedId = workingStaff[placeholderIdx].id;
                      } else {
                        const nextCode = String(workingStaff.length + 1).padStart(3, "0");
                        const newStaff: StaffProfile = {
                          id: `staff-${Date.now()}-${workingStaff.length}`,
                          code: nextCode,
                          name: topName,
                          taxRate: 10.21,
                          otherDeduction: 0,
                          otherAllowance: 0,
                          transportPerTrip: 0,
                          savingsLogs: [],
                          deleted: false,
                        };
                        workingStaff.push(newStaff);
                        matchedId = newStaff.id;
                      }
                    }
                  } else {
                    matchedId = workingStaff[0]?.id || "staff-001";
                  }
                }

                // ★ 決まったスタッフに「今月（ymKey）だけのカード番号」を保存（スタッフ番号 s.code は変えない）
                if (matchedId && cardCode) {
                  const idx = workingStaff.findIndex((s) => s.id === matchedId);
                  if (idx !== -1) {
                    const prevMap = workingStaff[idx].monthlyCardCodes || {};
                    if (prevMap[ymKey] !== cardCode) {
                      workingStaff[idx] = {
                        ...workingStaff[idx],
                        monthlyCardCodes: { ...prevMap, [ymKey]: cardCode },
                      };
                    }
                  }
                }
                const incomingRows: ShiftEntry[] = p.shifts.map(
                  (item: any, idx: number) => {
                    const dayStr = String(
                      item.day ?? item.dayOfMonth ?? item.cardDay ?? ""
                    ).replace(/\D/g, "");
                    const dayNum = Number(dayStr);
                    const date =
                      dayNum >= 1 && dayNum <= 31
                        ? `${yPart}-${mPart}-${String(dayNum).padStart(2, "0")}`
                        : baseDate;
                    return {
                      id: `inbox-${row.id}-${idx}`,
                      staffId: matchedId!,
                      date,
                      cardDay: dayNum >= 1 && dayNum <= 31 ? String(dayNum) : "",
                      start: normalizeTimeInput(String(item.start || "")),
                      end: normalizeTimeInput(String(item.end || "")),
                      breakStart: normalizeTimeInput(String(item.breakStart ?? "")),
                      breakEnd: normalizeTimeInput(String(item.breakEnd ?? "")),
                      breakMinutes: Number(item.breakMinutes ?? 0),
                      printedWorkTime: normalizeTimeInput(
                        String(item.printedWorkTime ?? "")
                      ),
                      verified: false,
                    };
                  }
                );

                workingShifts = mergeDuplicateSameDateRows([
                  ...workingShifts,
                  ...incomingRows,
                ]);
                processedIds.push(row.id);
                importedCount += incomingRows.length;
              }

              // 取り込み済みとしてマーク
              for (const pid of processedIds) {
                await fetch(`${SUPABASE_URL}/rest/v1/${INBOX_TABLE}?id=eq.${pid}`, {
                  method: "PATCH",
                  headers: {
                    apikey: SUPABASE_PUBLISHABLE_KEY,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({ processed: true }),
                });
              }
            }
          }
        } catch {
          // 受信箱の取り込み失敗時は次回読み込み時に再試行
        }

        if (remote && Array.isArray(remote.staffList) && remote.staffList.length > 0) {
          skipNextSaveRef.current = importedCount === 0;
          setStaffList(workingStaff);
          setShifts(workingShifts);
          if (
            typeof remote.selectedStaffId === "string" &&
            workingStaff.some((s) => s.id === remote.selectedStaffId)
          ) {
            setSelectedStaffId(remote.selectedStaffId);
          }
          if (typeof remote.ocrDate === "string" && remote.ocrDate) {
            setOcrDate(remote.ocrDate);
          }
          if (
            typeof remote.ocrDefaultStaffId === "string" &&
            workingStaff.some((s) => s.id === remote.ocrDefaultStaffId)
          ) {
            setOcrDefaultStaffId(remote.ocrDefaultStaffId);
          }

          if (importedCount > 0) {
            await saveToSupabase({
              staffList: workingStaff,
              shifts: workingShifts,
              selectedStaffId: remote.selectedStaffId || initial.selectedStaffId,
              ocrDate: remote.ocrDate || initial.ocrDate,
              ocrDefaultStaffId:
                remote.ocrDefaultStaffId || initial.ocrDefaultStaffId,
            });
            setOcrStatus(`LINEから届いた勤務データ ${importedCount}件を自動取り込みしました！`);
          }
          setSyncStatus("synced");
          setSyncMessage("☁ クラウド同期済");
        } else if (pushIfEmpty || importedCount > 0) {
          await saveToSupabase({
            staffList: workingStaff,
            shifts: workingShifts,
            selectedStaffId: initial.selectedStaffId,
            ocrDate: initial.ocrDate,
            ocrDefaultStaffId: initial.ocrDefaultStaffId,
          });
        } else {
          setSyncStatus("synced");
          setSyncMessage("☁ クラウド同期済");
        }
      } catch (err: any) {
        setSyncStatus("error");
        setSyncMessage(`読込エラー: ${err?.message || "不明"}`);
      } finally {
        hasLoadedCloudRef.current = true;
      }
    },
    [initial, saveToSupabase]
  );

  useEffect(() => {
    loadFromSupabase(true);
  }, [loadFromSupabase]);

  useEffect(() => {
    const MAX_STORAGE_BYTES = 4 * 1024 * 1024;
    let safeShifts = [...shifts];

    for (let attempt = 0; attempt < 50; attempt++) {
      const payload: PersistedState = {
        staffList,
        shifts: safeShifts,
        selectedStaffId,
        ocrDate,
        ocrDefaultStaffId,
      };
      const json = JSON.stringify(payload);
      const bytes = new Blob([json]).size;

      if (bytes <= MAX_STORAGE_BYTES) {
        try {
          localStorage.setItem(STORAGE_KEY, json);
          if (safeShifts.length < shifts.length) {
            setShifts(safeShifts);
            setOcrStatus(
              `保存容量の上限に近づいたため、古いデータ ${
                shifts.length - safeShifts.length
              }件 を自動削除しました。`
            );
          }
          break;
        } catch {
          // さらに削除して再試行
        }
      }

      if (safeShifts.length === 0) break;

      const sortedOldestFirst = [...safeShifts].sort((a, b) =>
        a.date.localeCompare(b.date)
      );
      const removeCount = Math.min(
        sortedOldestFirst.length,
        Math.max(50, Math.floor(sortedOldestFirst.length * 0.1))
      );
      const removeIds = new Set(
        sortedOldestFirst.slice(0, removeCount).map((r) => r.id)
      );
      safeShifts = safeShifts.filter((r) => !removeIds.has(r.id));
    }

    if (!hasLoadedCloudRef.current) return;
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }

    const timer = window.setTimeout(() => {
      saveToSupabase({
        staffList,
        shifts: safeShifts,
        selectedStaffId,
        ocrDate,
        ocrDefaultStaffId,
      });
    }, 800);

    return () => window.clearTimeout(timer);
  }, [staffList, shifts, selectedStaffId, ocrDate, ocrDefaultStaffId, saveToSupabase]);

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
    activeStaffList.find((s) => s.id === selectedStaffId) ||
    activeStaffList[0] ||
    staffList[0] || {
      id: "staff-001",
      code: "001",
      name: "小谷彰宏",
      taxRate: 10.21,
      otherDeduction: 0,
      otherAllowance: 0,
      transportPerTrip: 0,
      savingsLogs: [],
      deleted: false,
    };

  useEffect(() => {
    setTaxRateInput(String(selectedStaff.taxRate));
  }, [selectedStaff.id, selectedStaff.taxRate]);

  const getStaffWages = (staff: StaffProfile) => ({
    baseWage:
      typeof staff.customBaseWage === "number" && staff.customBaseWage > 0
        ? staff.customBaseWage
        : DEFAULT_BASE_WAGE,
    lateWage:
      typeof staff.customLateWage === "number" && staff.customLateWage > 0
        ? staff.customLateWage
        : DEFAULT_LATE_WAGE,
    transportPerTrip: Math.max(0, Number(staff.transportPerTrip) || 0),
  });

  const calculatedShifts = useMemo(() => {
    return shifts.map((sh) => {
      const staff = staffMap.get(sh.staffId) || selectedStaff;
      const { baseWage, lateWage, transportPerTrip } = getStaffWages(staff);
      // ★その日だけの特別時給があれば優先、空欄なら基本時給を使う
      const effectiveBaseWage =
        typeof sh.specialBaseWage === "number" && sh.specialBaseWage > 0
          ? sh.specialBaseWage
          : baseWage;
      const effectiveLateWage =
        typeof sh.specialLateWage === "number" && sh.specialLateWage > 0
          ? sh.specialLateWage
          : lateWage;
      const calc = calcShiftMinutesAndWage(sh, effectiveBaseWage, effectiveLateWage);
      const transportFee = calc.valid ? transportPerTrip : 0;
      return { ...sh, staff, calc, transportFee };
    });
  }, [shifts, staffMap, selectedStaff]);

  const monthSplitTotals = useMemo(() => {
    const calcBucket = (rows: typeof calculatedShifts) => {
      const baseMin = rows.reduce((acc, r) => acc + r.calc.baseMin, 0);
      const lateMin = rows.reduce((acc, r) => acc + r.calc.lateMin, 0);
      const grossWage = rows.reduce((acc, r) => acc + r.calc.wage, 0);
      const transportTotal = rows.reduce((acc, r) => acc + r.transportFee, 0);
      const reviewCount = rows.filter((r) => r.calc.needsReview).length;
      return {
        shiftCount: rows.length,
        baseMin,
        lateMin,
        totalMin: baseMin + lateMin,
        grossWage,
        transportTotal,
        reviewCount,
      };
    };

    const monthRows = calculatedShifts.filter(
      (r) => !r.staff.deleted && r.date.startsWith(targetMonthPrefix)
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
    return activeStaffList.map((staff) => {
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
      const transportTotal = targetRows.reduce((acc, r) => acc + r.transportFee, 0);
      const reviewCount = targetRows.filter((r) => r.calc.needsReview).length;
      const taxAmount = Math.floor(grossWage * (Math.max(0, staff.taxRate) / 100));
      const deductionAmount = Math.max(0, staff.otherDeduction);
      const allowanceAmount = Math.max(0, Number(staff.otherAllowance) || 0);
      const netWage = Math.max(
        0,
        grossWage + transportTotal + allowanceAmount - taxAmount - deductionAmount
      );
      const savingsBalance = calcSavingsBalance(staff);

      return {
        staff,
        shiftCount: targetRows.length,
        reviewCount,
        baseMin,
        lateMin,
        totalMin: baseMin + lateMin,
        grossWage,
        transportTotal,
        taxAmount,
        deductionAmount,
        allowanceAmount,
        netWage,
        savingsBalance,
      };
    });
  }, [activeStaffList, calculatedShifts, dateFilter, periodFilter, targetMonthPrefix]);

  const filteredStaffSummaries = useMemo(() => {
    const q = staffFilter.trim().toLowerCase();
    const qHalf = toHalfWidthAscii(q);
    if (!q) return staffSummaries;
    return staffSummaries.filter(
      (item) =>
        item.staff.name.toLowerCase().includes(q) ||
        toHalfWidthAscii(item.staff.code).toLowerCase().includes(qHalf)
    );
  }, [staffSummaries, staffFilter]);

  const grandTotals = useMemo(() => {
    return staffSummaries.reduce(
      (acc, item) => {
        acc.baseMin += item.baseMin;
        acc.lateMin += item.lateMin;
        acc.grossWage += item.grossWage;
        acc.transportTotal += item.transportTotal;
        acc.allowanceAmount += item.allowanceAmount;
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
        transportTotal: 0,
        allowanceAmount: 0,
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

  const softDeleteStaff = (id: string) => {
    const target = staffMap.get(id);
    if (!target) return;
    const ok = window.confirm(
      `「${target.name}（${target.code}）」を削除済み一覧へ移動しますか？\n※勤務データや過去の給料記録はすべて残ります。あとからいつでも戻せます。`
    );
    if (!ok) return;
    updateStaff(id, { deleted: true });
    const nextActive = activeStaffList.find((s) => s.id !== id);
    if (nextActive && selectedStaffId === id) {
      setSelectedStaffId(nextActive.id);
    }
    if (nextActive && ocrDefaultStaffId === id) {
      setOcrDefaultStaffId(nextActive.id);
    }
  };

  const restoreStaff = (id: string) => {
    updateStaff(id, { deleted: false });
  };

  const addSavingsLog = (type: "deposit" | "withdraw") => {
    const raw = normalizeIntegerInput(
      type === "deposit" ? depositInput : withdrawInput
    );
    const amount = Math.floor(Number(raw) || 0);
    if (amount <= 0) return;

    const newLog: SavingsLog = {
      id: `sav-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      date: todayString(),
      type,
      amount,
      memo: savingsMemo.trim() || (type === "deposit" ? "貯金" : "引出"),
    };

    const existingLogs = Array.isArray(selectedStaff.savingsLogs)
      ? selectedStaff.savingsLogs
      : [];
    updateStaff(selectedStaff.id, {
      savingsLogs: [newLog, ...existingLogs],
    });

    if (type === "deposit") {
      setDepositInput("");
    } else {
      setWithdrawInput("");
    }
    setSavingsMemo("");
  };

  const removeSavingsLog = (logId: string) => {
    const existingLogs = Array.isArray(selectedStaff.savingsLogs)
      ? selectedStaff.savingsLogs
      : [];
    updateStaff(selectedStaff.id, {
      savingsLogs: existingLogs.filter((l) => l.id !== logId),
    });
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
      otherAllowance: 0,
      transportPerTrip: 0,
      savingsLogs: [],
      deleted: false,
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

      if (targetBefore && ("date" in patch || "cardDay" in patch)) {
        return mergeDuplicateSameDateRows(patchedList);
      }
      return patchedList;
    });
  };

  const handleTimeFieldBlur = (
    id: string,
    field: "start" | "end" | "breakStart" | "breakEnd" | "printedWorkTime",
    currentValue: string
  ) => {
    const formatted = normalizeTimeInput(currentValue);
    if (formatted !== currentValue) {
      updateShiftRow(id, { [field]: formatted });
    }
  };

  const handleTimeKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.currentTarget.blur();
    }
  };

  const removeShiftRow = (id: string) => {
    setShifts((prev) => prev.filter((r) => r.id !== id));
  };

  const openStaffSettings = (staffId: string) => {
    setSelectedStaffId(staffId);
    setActivePage("staff-settings");
  };

  const handleOcrRead = async () => {
    if (imageFiles.length === 0) return;
    setIsLoadingOcr(true);

    const normalizeName = (raw: string) =>
      raw
        .replace(/[\s ]+/g, "")
        .replace(/(さん|氏|様)$/g, "")
        .trim()
        .toLowerCase();

    let workingStaff = [...staffList];
    let workingShifts = [...shifts];
    let successCount = 0;
    let totalReadRows = 0;
    const errorMessages: string[] = [];

    try {
      for (let fileIdx = 0; fileIdx < imageFiles.length; fileIdx++) {
        const currentFile = imageFiles[fileIdx];
        setOcrStatus(
          `読み取り中 (${fileIdx + 1} / ${imageFiles.length}枚目): ${currentFile.name}`
        );

        try {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result || "");
              resolve(res.split(",")[1] || "");
            };
            reader.onerror = reject;
            reader.readAsDataURL(currentFile);
          });

          const response = await fetch("/api/read-timecard", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              imageBase64: base64,
              mimeType: currentFile.type || "image/jpeg",
              baseDate: ocrDate,
              cardHalf: cardHalfHint,
            }),
          });

          const data = await response.json();
          if (!response.ok) {
            throw new Error(data?.error || "OCR処理に失敗しました");
          }

          const rawShifts = Array.isArray(data.shifts) ? data.shifts : [];
          const topLevelName = String(
            data.staffName ?? data.employeeName ?? data.name ?? ""
          ).trim();

          const detectedHalfRaw = String(
            data.cardHalf ?? data.half ?? data.cardType ?? ""
          );
          const isSecondHalf =
            detectedHalfRaw === "second" ||
            detectedHalfRaw.includes("後半") ||
            (detectedHalfRaw !== "first" &&
              !detectedHalfRaw.includes("前半") &&
              cardHalfHint === "second");

          const resolveStaffForRow = (rowNameRaw: string): string => {
            const candidateRaw = (rowNameRaw || topLevelName || "").trim();
            const normCandidate = normalizeName(candidateRaw);
            if (!normCandidate) return ocrDefaultStaffId;

            const exactOrPartial = workingStaff.find((s) => {
              if (s.deleted) return false;
              const normStaff = normalizeName(s.name);
              if (!normStaff || /^スタッフ\d+$/.test(normStaff)) return false;
              return (
                normStaff === normCandidate ||
                normStaff.includes(normCandidate) ||
                normCandidate.includes(normStaff)
              );
            });
            if (exactOrPartial) return exactOrPartial.id;

            const placeholderIdx = workingStaff.findIndex(
              (s) => !s.deleted && /^スタッフ\s*\d+$/.test(s.name.trim())
            );
            if (placeholderIdx !== -1) {
              const updated = {
                ...workingStaff[placeholderIdx],
                name: candidateRaw,
              };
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
              otherAllowance: 0,
              transportPerTrip: 0,
              savingsLogs: [],
              deleted: false,
            };
            workingStaff = [...workingStaff, newStaff];
            return newStaff.id;
          };

          const incomingRows: ShiftEntry[] = rawShifts.map(
            (item: any, idx: number) => {
              const rowStaffName = String(
                item.staffName ?? item.employeeName ?? item.name ?? ""
              ).trim();
              const resolvedStaffId = resolveStaffForRow(rowStaffName);

              const rawDayCandidate =
                item.day ??
                item.dayOfMonth ??
                item.cardDay ??
                item.rowNumber ??
                item.lineNumber ??
                item.date ??
                "";

              const parsedDay = resolveDayForCardHalf(
                rawDayCandidate,
                ocrDate,
                isSecondHalf
              );

              const startStr = normalizeTimeInput(String(item.start || ""));
              const endStr = normalizeTimeInput(String(item.end || ""));
              const isHandwritten = Boolean(
                item.handwritten ||
                  item.isHandwritten ||
                  item.note?.includes?.("手書き") ||
                  (isSecondHalf && startStr === "16:45" && endStr === "22:36")
              );

              const breakStart = normalizeTimeInput(
                String(item.breakStart ?? item.break_start ?? "")
              );
              const breakEnd = normalizeTimeInput(
                String(item.breakEnd ?? item.break_end ?? "")
              );
              const bsMin = parseTimeToMinutes(breakStart);
              const beMin = parseTimeToMinutes(breakEnd);
              let computedBreak = Number(
                item.breakMinutes ?? item.break_minutes ?? 0
              );
              if (bsMin !== null && beMin !== null) {
                const eMin = beMin < bsMin ? beMin + 24 * 60 : beMin;
                computedBreak = Math.max(0, eMin - bsMin);
              }

              return {
                id: `ocr-${Date.now()}-${fileIdx}-${idx}`,
                staffId: resolvedStaffId,
                date: parsedDay.date,
                cardDay: parsedDay.cardDay,
                start: startStr,
                end: endStr,
                breakStart,
                breakEnd,
                breakMinutes: computedBreak,
                printedWorkTime: normalizeTimeInput(
                  String(item.printedWorkTime ?? item.printed_work_time ?? "")
                ),
                verified: false,
                handwrittenNote: isHandwritten,
              };
            }
          );

          workingShifts = mergeDuplicateSameDateRows([
            ...workingShifts,
            ...incomingRows,
          ]);
          workingShifts.sort((a, b) => a.date.localeCompare(b.date));

          setStaffList([...workingStaff]);
          setShifts([...workingShifts]);

          successCount += 1;
          totalReadRows += incomingRows.length;
        } catch (err: any) {
          errorMessages.push(
            `${currentFile.name}: ${err?.message || "失敗"}`
          );
        }
      }

      if (errorMessages.length > 0) {
        setOcrStatus(
          `${imageFiles.length}枚中 ${successCount}枚成功（計${totalReadRows}件）。失敗: ${errorMessages.join(" / ")}`
        );
      } else {
        setOcrStatus(
          `${successCount}枚の画像をすべて読み取り、合計 ${totalReadRows}件を自動振り分けしました。`
        );
      }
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
      "出勤回数",
      "要確認件数",
      "通常分",
      "20:30以降分",
      "給与小計",
      "交通費合計",
      "その他手当",
      "税金控除",
      "その他控除",
      "手取り目安",
      "貯金残高",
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
        s.transportTotal,
        s.allowanceAmount,
        s.taxAmount,
        s.deductionAmount,
        s.netWage,
        s.savingsBalance,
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
    const filtered = calculatedShifts.filter((r) => {
      if (r.staff.deleted) return false;
      if (!r.date.startsWith(targetMonthPrefix)) return false;
      return matchesPeriod(r.date, r.cardDay, periodFilter, targetMonthPrefix);
    });

    return [...filtered].sort((a, b) => {
      const codeA = a.staff.code || "";
      const codeB = b.staff.code || "";
      if (ocrSortKey === "date-desc") {
        const d = b.date.localeCompare(a.date);
        return d !== 0 ? d : codeA.localeCompare(codeB);
      }
      if (ocrSortKey === "staff-asc") {
        const s = codeA.localeCompare(codeB);
        return s !== 0 ? s : a.date.localeCompare(b.date);
      }
      if (ocrSortKey === "review-first") {
        const rDiff = Number(b.calc.needsReview) - Number(a.calc.needsReview);
        if (rDiff !== 0) return rDiff;
        const d = a.date.localeCompare(b.date);
        return d !== 0 ? d : codeA.localeCompare(codeB);
      }
      const d = a.date.localeCompare(b.date);
      return d !== 0 ? d : codeA.localeCompare(codeB);
    });
  }, [calculatedShifts, targetMonthPrefix, periodFilter, ocrSortKey]);

  const selectedStaffShifts = useMemo(() => {
    return calculatedShifts
      .filter((r) => {
        if (r.staffId !== selectedStaff.id) return false;
        return matchesPeriod(r.date, r.cardDay, periodFilter, targetMonthPrefix);
      })
      .sort((a, b) => a.date.localeCompare(b.date));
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
    const allowanceAmount = Math.max(0, Number(selectedStaff.otherAllowance) || 0);
    const calcStaffBucket = (rows: typeof monthRows) => {
      const baseMin = rows.reduce((acc, r) => acc + r.calc.baseMin, 0);
      const lateMin = rows.reduce((acc, r) => acc + r.calc.lateMin, 0);
      const grossWage = rows.reduce((acc, r) => acc + r.calc.wage, 0);
      const transportTotal = rows.reduce((acc, r) => acc + r.transportFee, 0);
      const taxAmount = Math.floor(
        grossWage * (Math.max(0, selectedStaff.taxRate) / 100)
      );
      const netWage = Math.max(
        0,
        grossWage +
          transportTotal +
          allowanceAmount -
          taxAmount -
          Math.max(0, selectedStaff.otherDeduction)
      );
      return {
        count: rows.length,
        baseMin,
        lateMin,
        grossWage,
        transportTotal,
        netWage,
      };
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
        transportTotal: 0,
        allowanceAmount: 0,
        taxAmount: 0,
        deductionAmount: 0,
        netWage: 0,
        savingsBalance: calcSavingsBalance(selectedStaff),
      }
    );
  }, [staffSummaries, selectedStaff]);

  const selectedSavingsLogs = Array.isArray(selectedStaff.savingsLogs)
    ? selectedStaff.savingsLogs
    : [];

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
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-sm shrink-0">
              ¥
            </span>
            <span className="text-base sm:text-lg font-extrabold tracking-tight text-emerald-700">
              SALARY MANAGER
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs font-medium">
            <button
              type="button"
              onClick={() => loadFromSupabase(false)}
              title="クラウドから最新データを再読み込み"
              className={`px-2.5 py-1 rounded-full border font-semibold whitespace-nowrap transition-colors ${
                syncStatus === "error"
                  ? "bg-amber-50 text-amber-800 border-amber-300"
                  : syncStatus === "saving" || syncStatus === "loading"
                  ? "bg-sky-50 text-sky-700 border-sky-200"
                  : "bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100"
              }`}
            >
              {syncMessage}
            </button>
            {grandTotals.reviewCount > 0 && (
              <span className="px-2.5 py-1 rounded-full bg-red-50 text-red-700 border border-red-200 font-semibold whitespace-nowrap">
                要確認 {grandTotals.reviewCount}件
              </span>
            )}
            <span className="hidden sm:inline-block px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold whitespace-nowrap">
              登録 {activeStaffList.length}名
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
            2. 全スタッフのページ（{activeStaffList.length}名）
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
          <button
            type="button"
            onClick={() => setActivePage("deleted-staff")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activePage === "deleted-staff"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            4. 削除済み（{deletedStaffList.length}名）
          </button>
        </nav>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-sm text-emerald-950">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-bold">15日締め集計：{periodBadgeLabel}</span>
            <input
              type="month"
              value={ocrDate.slice(0, 7)}
              onChange={(e) => {
                const ym = e.target.value;
                if (ym) {
                  setDateFilter("");
                  setOcrDate(`${ym}-01`);
                }
              }}
              className="border border-emerald-300 bg-white rounded-lg px-2.5 py-1 text-xs font-bold text-emerald-900 focus:outline-none focus:border-emerald-600"
            />
            {renderPeriodTabs()}
          </div>
          {activePage !== "staff-settings" && (
            <div className="font-bold text-emerald-800">
              表示中の手取り合計：¥{grandTotals.netWage.toLocaleString()}
            </div>
          )}
        </div>

        {/* 全体金額カードは 3のページ以外（1・2ページ）でのみ表示 */}
        {activePage !== "staff-settings" && activePage !== "deleted-staff" && (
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
                {monthSplitTotals.firstHalf.lateMin}分 ／ 交通費 ¥
                {monthSplitTotals.firstHalf.transportTotal.toLocaleString()}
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
                {monthSplitTotals.secondHalf.lateMin}分 ／ 交通費 ¥
                {monthSplitTotals.secondHalf.transportTotal.toLocaleString()}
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
                {monthSplitTotals.fullMonth.lateMin}分 ／ 交通費 ¥
                {monthSplitTotals.fullMonth.transportTotal.toLocaleString()}
              </div>
            </div>
          </section>
        )}

        {activePage === "ocr" && (
          <div className="space-y-6">
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-lg font-bold text-slate-900">
                    日次タイムカード読み取り
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    数字・時間は全角でも半角に自動変換されます。名前・メモは全角・半角どちらでも入力できます。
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
                    {activeStaffList.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.code} - {s.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  タイムカード画像（複数選択可）
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={(e) =>
                      setImageFiles(Array.from(e.target.files || []))
                    }
                    className="mt-1.5 block w-full text-xs text-slate-600 file:mr-2.5 file:py-2 file:px-3 file:rounded-lg file:border file:border-slate-300 file:bg-white file:text-slate-700 file:font-semibold hover:file:bg-slate-50"
                  />
                  {imageFiles.length > 0 && (
                    <span className="block mt-1 text-[11px] text-emerald-700 font-semibold">
                      {imageFiles.length}枚選択中
                    </span>
                  )}
                </label>

                <button
                  type="button"
                  onClick={handleOcrRead}
                  disabled={imageFiles.length === 0 || isLoadingOcr}
                  className="w-full px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-40 transition-colors"
                >
                  {isLoadingOcr
                    ? "読み取り中..."
                    : imageFiles.length > 1
                    ? `${imageFiles.length}枚をまとめて読み取る`
                    : "画像を読み取る"}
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
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    value={ocrSortKey}
                    onChange={(e) => setOcrSortKey(e.target.value as SortKey)}
                    className="border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-white focus:outline-none focus:border-emerald-600"
                  >
                    <option value="date-asc">並び替え：日付順 → スタッフ順</option>
                    <option value="date-desc">並び替え：日付が新しい順</option>
                    <option value="staff-asc">並び替え：スタッフ番号順 → 日付順</option>
                    <option value="review-first">並び替え：要確認（赤）を上に</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => setActivePage("all-staff")}
                    className="text-sm font-semibold text-emerald-700 hover:underline"
                  >
                    全スタッフ集計へ →
                  </button>
                </div>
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
                      <th className="py-3 px-2 whitespace-nowrap">特別時給(通常/深夜)</th>
                      <th className="py-3 px-2 text-right">日給</th>
                      <th className="py-3 px-2 rounded-tr-lg text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dailyOcrShifts.length === 0 ? (
                      <tr>
                        <td colSpan={16} className="py-8 text-center text-slate-400 text-sm">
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
                                inputMode="numeric"
                                value={r.cardDay ?? ""}
                                onChange={(e) => {
                                  const val = normalizeIntegerInput(e.target.value);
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
                                {activeStaffList.map((s) => (
                                  <option key={s.id} value={s.id}>
                                    {s.code} - {s.name}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={r.start}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { start: e.target.value })
                                }
                                onBlur={(e) =>
                                  handleTimeFieldBlur(r.id, "start", e.target.value)
                                }
                                onKeyDown={handleTimeKeyDown}
                                placeholder="08:32"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={r.breakStart ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakStart: e.target.value,
                                  })
                                }
                                onBlur={(e) =>
                                  handleTimeFieldBlur(
                                    r.id,
                                    "breakStart",
                                    e.target.value
                                  )
                                }
                                onKeyDown={handleTimeKeyDown}
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={r.breakEnd ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    breakEnd: e.target.value,
                                  })
                                }
                                onBlur={(e) =>
                                  handleTimeFieldBlur(
                                    r.id,
                                    "breakEnd",
                                    e.target.value
                                  )
                                }
                                onKeyDown={handleTimeKeyDown}
                                placeholder="--:--"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={r.end}
                                onChange={(e) =>
                                  updateShiftRow(r.id, { end: e.target.value })
                                }
                                onBlur={(e) =>
                                  handleTimeFieldBlur(r.id, "end", e.target.value)
                                }
                                onKeyDown={handleTimeKeyDown}
                                placeholder="22:33"
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-[64px] text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={String(r.calc.effectiveBreakMin)}
                                onChange={(e) => {
                                  const cleaned = normalizeIntegerInput(e.target.value);
                                  updateShiftRow(r.id, {
                                    breakStart: "",
                                    breakEnd: "",
                                    breakMinutes: cleaned === "" ? 0 : Number(cleaned),
                                  });
                                }}
                                className="border border-slate-300 rounded-lg px-2 py-1.5 w-14 text-xs bg-white"
                              />
                            </td>
                            <td className="py-2.5 px-2 text-xs font-bold text-slate-900 whitespace-nowrap">
                              {r.calc.computedHHMM}
                            </td>
                            <td className="py-2.5 px-2">
                              <input
                                type="text"
                                inputMode="numeric"
                                value={r.printedWorkTime ?? ""}
                                onChange={(e) =>
                                  updateShiftRow(r.id, {
                                    printedWorkTime: e.target.value,
                                  })
                                }
                                onBlur={(e) =>
                                  handleTimeFieldBlur(
                                    r.id,
                                    "printedWorkTime",
                                    e.target.value
                                  )
                                }
                                onKeyDown={handleTimeKeyDown}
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
                            <td className="py-2 px-2 whitespace-nowrap">
                              <div className="flex items-center gap-1">
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  placeholder="通常"
                                  value={
                                    r.specialBaseWage !== undefined
                                      ? String(r.specialBaseWage)
                                      : ""
                                  }
                                  onChange={(e) => {
                                    const cleaned = normalizeIntegerInput(e.target.value);
                                    updateShiftRow(r.id, {
                                      specialBaseWage:
                                        cleaned === "" ? undefined : Number(cleaned),
                                    });
                                  }}
                                  className="border border-amber-300 rounded-lg px-1.5 py-1 w-14 text-xs bg-white placeholder:text-slate-300"
                                />
                                <span className="text-slate-400 text-xs">/</span>
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  placeholder="深夜"
                                  value={
                                    r.specialLateWage !== undefined
                                      ? String(r.specialLateWage)
                                      : ""
                                  }
                                  onChange={(e) => {
                                    const cleaned = normalizeIntegerInput(e.target.value);
                                    updateShiftRow(r.id, {
                                      specialLateWage:
                                        cleaned === "" ? undefined : Number(cleaned),
                                    });
                                  }}
                                  className="border border-amber-300 rounded-lg px-1.5 py-1 w-14 text-xs bg-white placeholder:text-slate-300"
                                />
                              </div>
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
                    15日締めの前半・後半を切り替えてCSV出力できます。検索は全角・半角どちらも使えます。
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
                      <th className="py-3 px-3 text-right">出勤回数</th>
                      <th className="py-3 px-3">通常 / 20:30以降</th>
                      <th className="py-3 px-3 text-right">給与小計</th>
                      <th className="py-3 px-3 text-right">交通費</th>
                      <th className="py-3 px-3 text-right">手当</th>
                      <th className="py-3 px-3 text-right">税金・控除</th>
                      <th className="py-3 px-3 text-right">手取り目安</th>
                      <th className="py-3 px-3 text-right">貯金残高</th>
                      <th className="py-3 px-3 rounded-tr-lg text-right">操作</th>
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
                          {item.shiftCount}回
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
                        <td className="py-2.5 px-3 text-right text-xs text-slate-700">
                          ¥{item.transportTotal.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs text-emerald-700">
                          {item.allowanceAmount > 0
                            ? `+¥${item.allowanceAmount.toLocaleString()}`
                            : "¥0"}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs text-slate-500">
                          -¥{(item.taxAmount + item.deductionAmount).toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right font-extrabold text-emerald-700">
                          ¥{item.netWage.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs font-bold text-amber-700">
                          ¥{item.savingsBalance.toLocaleString()}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => openStaffSettings(item.staff.id)}
                            className="px-3 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:border-emerald-600 hover:text-emerald-700 mr-1"
                          >
                            設定・勤務
                          </button>
                          <button
                            type="button"
                            onClick={() => softDeleteStaff(item.staff.id)}
                            className="px-2.5 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-red-600 hover:bg-red-50"
                          >
                            削除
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
          <div className="space-y-6">
            {/* プルダウン選択バー（スマホ対応） */}
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <label className="block text-xs font-semibold text-slate-600 flex-1 min-w-0">
                スタッフを選択（{activeStaffList.length}名）
                <select
                  value={selectedStaffId}
                  onChange={(e) => setSelectedStaffId(e.target.value)}
                  onInput={(e) =>
                    setSelectedStaffId((e.target as HTMLSelectElement).value)
                  }
                  className="mt-1.5 block w-full border border-slate-300 bg-white rounded-lg px-3 py-3 text-base sm:text-sm font-bold text-slate-900 focus:outline-none focus:border-emerald-600"
                >
                  {activeStaffList.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} - {s.name}
                    </option>
                  ))}
                </select>
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={addStaffMember}
                  className="w-full sm:w-auto px-4 py-3 sm:py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm sm:text-xs font-bold"
                >
                  + スタッフ追加
                </button>
              </div>
            </section>

            {/* 個人サマリー */}
            <section className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="text-xs font-bold text-sky-700">
                  前半（1〜15日）
                </div>
                <div className="text-xl font-extrabold text-slate-900 mt-1">
                  ¥{selectedStaffSplit.firstHalf.grossWage.toLocaleString()}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {selectedStaffSplit.firstHalf.count}回・交通費 ¥
                  {selectedStaffSplit.firstHalf.transportTotal.toLocaleString()}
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
                  {selectedStaffSplit.secondHalf.count}回・交通費 ¥
                  {selectedStaffSplit.secondHalf.transportTotal.toLocaleString()}
                </div>
              </div>
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="text-xs font-bold text-slate-600">
                  月間手取り目安
                </div>
                <div className="text-xl font-extrabold text-emerald-700 mt-1">
                  ¥{selectedStaffSplit.fullMonth.netWage.toLocaleString()}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {selectedStaffSplit.fullMonth.count}回・交通費・手当込
                </div>
              </div>
              <div className="bg-amber-50/70 rounded-xl border border-amber-200 p-4">
                <div className="text-xs font-bold text-amber-800">
                  累計貯金残高
                </div>
                <div className="text-xl font-extrabold text-amber-900 mt-1">
                  ¥{selectedStaffSummary.savingsBalance.toLocaleString()}
                </div>
                <div className="text-[11px] text-amber-700 mt-0.5">
                  履歴 {selectedSavingsLogs.length}件
                </div>
              </div>
            </section>

            {/* 個人設定 */}
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h1 className="text-lg font-bold text-slate-900">
                    {selectedStaff.name}（{selectedStaff.code}）の設定
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    数字は全角でも半角に自動変換されます。氏名は全角・半角どちらも使えます。
                  </p>
                </div>
                <span className="text-xs font-semibold px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                  表示期間 手取り（交通費・手当込）：¥
                  {selectedStaffSummary.netWage.toLocaleString()}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                <label className="block text-xs font-semibold text-slate-600">
                  スタッフ番号
                  <input
                    type="text"
                    value={selectedStaff.code}
                    onChange={(e) =>
                      updateStaff(selectedStaff.id, {
                        code: toHalfWidthAscii(e.target.value),
                      })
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
                    type="text"
                    inputMode="decimal"
                    placeholder="10.21"
                    value={taxRateInput}
                    onChange={(e) => {
                      const cleaned = normalizeDecimalInput(e.target.value);
                      setTaxRateInput(cleaned);
                      if (cleaned !== "" && !cleaned.endsWith(".")) {
                        const num = Number(cleaned);
                        if (!Number.isNaN(num)) {
                          updateStaff(selectedStaff.id, { taxRate: num });
                        }
                      }
                    }}
                    onBlur={() => {
                      const cleaned = normalizeDecimalInput(taxRateInput);
                      const num =
                        cleaned === "" || cleaned === "."
                          ? 0
                          : Number(cleaned);
                      const finalNum = Number.isNaN(num) ? 0 : num;
                      setTaxRateInput(String(finalNum));
                      updateStaff(selectedStaff.id, { taxRate: finalNum });
                    }}
                    className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  その他手当（自由加算・円）
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="0"
                    value={String(selectedStaff.otherAllowance ?? 0)}
                    onChange={(e) => {
                      const cleaned = normalizeIntegerInput(e.target.value);
                      updateStaff(selectedStaff.id, {
                        otherAllowance: cleaned === "" ? 0 : Number(cleaned),
                      });
                    }}
                    className="mt-1.5 block w-full border border-emerald-300 rounded-lg px-3 py-2 text-sm"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  その他控除額（円）
                  <input
                    type="text"
                    inputMode="numeric"
                    value={String(selectedStaff.otherDeduction)}
                    onChange={(e) => {
                      const cleaned = normalizeIntegerInput(e.target.value);
                      updateStaff(selectedStaff.id, {
                        otherDeduction: cleaned === "" ? 0 : Number(cleaned),
                      });
                    }}
                    className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  交通費（往復1回分・円）※出勤回数に掛け算
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="例: 800"
                    value={
                      selectedStaff.transportPerTrip
                        ? String(selectedStaff.transportPerTrip)
                        : ""
                    }
                    onChange={(e) => {
                      const cleaned = normalizeIntegerInput(e.target.value);
                      updateStaff(selectedStaff.id, {
                        transportPerTrip: cleaned === "" ? 0 : Number(cleaned),
                      });
                    }}
                    className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  通常時給（円/時・任意）
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder={String(DEFAULT_BASE_WAGE)}
                    value={
                      selectedStaff.customBaseWage !== undefined
                        ? String(selectedStaff.customBaseWage)
                        : ""
                    }
                    onChange={(e) => {
                      const cleaned = normalizeIntegerInput(e.target.value);
                      updateStaff(selectedStaff.id, {
                        customBaseWage:
                          cleaned === "" ? undefined : Number(cleaned),
                      });
                    }}
                    className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-600">
                  20:30以降時給（円/時・任意）
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder={String(DEFAULT_LATE_WAGE)}
                    value={
                      selectedStaff.customLateWage !== undefined
                        ? String(selectedStaff.customLateWage)
                        : ""
                    }
                    onChange={(e) => {
                      const cleaned = normalizeIntegerInput(e.target.value);
                      updateStaff(selectedStaff.id, {
                        customLateWage:
                          cleaned === "" ? undefined : Number(cleaned),
                      });
                    }}
                    className="mt-1.5 block w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
                  />
                </label>
              </div>

              {/* 削除ボタンを誤タップ防止のため下部に配置 */}
              <div className="pt-4 border-t border-slate-100 flex justify-end">
                <button
                  type="button"
                  onClick={() => softDeleteStaff(selectedStaff.id)}
                  className="px-4 py-2 rounded-lg border border-red-200 bg-red-50/50 hover:bg-red-100 text-red-700 text-xs font-bold"
                >
                  このスタッフ（{selectedStaff.name}）を削除済みへ移動
                </button>
              </div>
            </section>

            {/* 貯金管理 */}
            <section className="bg-white rounded-2xl border border-amber-200/90 shadow-xs p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    貯金管理（現在の残高：
                    <span className="text-amber-700">
                      ¥{selectedStaffSummary.savingsBalance.toLocaleString()}
                    </span>
                    ）
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    金額は全角でも半角に自動変換されます。メモは全角・半角どちらでも入力できます。
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end bg-amber-50/50 border border-amber-100 rounded-xl p-4">
                <label className="block text-xs font-semibold text-slate-700">
                  貯金する額（円）
                  <div className="flex gap-1.5 mt-1.5">
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="例: 10000"
                      value={depositInput}
                      onChange={(e) =>
                        setDepositInput(normalizeIntegerInput(e.target.value))
                      }
                      className="block w-full border border-slate-300 bg-white rounded-lg px-3 py-2 text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => addSavingsLog("deposit")}
                      className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shrink-0"
                    >
                      貯める
                    </button>
                  </div>
                </label>

                <label className="block text-xs font-semibold text-slate-700">
                  おろした額（円）
                  <div className="flex gap-1.5 mt-1.5">
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="例: 5000"
                      value={withdrawInput}
                      onChange={(e) =>
                        setWithdrawInput(normalizeIntegerInput(e.target.value))
                      }
                      className="block w-full border border-slate-300 bg-white rounded-lg px-3 py-2 text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => addSavingsLog("withdraw")}
                      className="px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shrink-0"
                    >
                      おろす
                    </button>
                  </div>
                </label>

                <label className="block text-xs font-semibold text-slate-700">
                  メモ（任意）
                  <input
                    type="text"
                    placeholder="例: 12月分"
                    value={savingsMemo}
                    onChange={(e) => setSavingsMemo(e.target.value)}
                    className="mt-1.5 block w-full border border-slate-300 bg-white rounded-lg px-3 py-2 text-sm"
                  />
                </label>
              </div>

              {selectedSavingsLogs.length > 0 && (
                <div className="max-h-48 overflow-y-auto border border-slate-100 rounded-xl divide-y divide-slate-100 text-xs">
                  {selectedSavingsLogs.map((log) => (
                    <div
                      key={log.id}
                      className="flex items-center justify-between px-3.5 py-2"
                    >
                      <div className="flex items-center gap-3">
                        <span className="text-slate-400 font-mono">
                          {log.date}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded font-bold ${
                            log.type === "deposit"
                              ? "bg-emerald-50 text-emerald-700"
                              : "bg-amber-50 text-amber-800"
                          }`}
                        >
                          {log.type === "deposit" ? "+ 貯金" : "- 引出"}
                        </span>
                        <span className="text-slate-600">{log.memo}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span
                          className={`font-bold ${
                            log.type === "deposit"
                              ? "text-emerald-700"
                              : "text-amber-700"
                          }`}
                        >
                          {log.type === "deposit" ? "+" : "-"}¥
                          {log.amount.toLocaleString()}
                        </span>
                        <button
                          type="button"
                          onClick={() => removeSavingsLog(log.id)}
                          className="text-slate-400 hover:text-red-600"
                        >
                          削除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* 勤務実績 */}
            <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    {selectedStaff.name} の勤務実績（{selectedStaffShifts.length}回）
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    交通費合計：¥{selectedStaffSummary.transportTotal.toLocaleString()}
                    （往復 ¥{(selectedStaff.transportPerTrip || 0).toLocaleString()} ×{" "}
                    {selectedStaffSummary.shiftCount}回）
                  </p>
                </div>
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
                      <th className="py-2.5 px-2 text-right">交通費</th>
                      <th className="py-2.5 px-2 whitespace-nowrap">特別時給(通常/深夜)</th>
                      <th className="py-2.5 px-2 text-right">日給</th>
                      <th className="py-2.5 px-2 rounded-tr-lg text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedStaffShifts.length === 0 ? (
                      <tr>
                        <td colSpan={13} className="py-6 text-center text-slate-400 text-xs">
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
                              inputMode="numeric"
                              value={r.start}
                              onChange={(e) =>
                                updateShiftRow(r.id, { start: e.target.value })
                              }
                              onBlur={(e) =>
                                handleTimeFieldBlur(r.id, "start", e.target.value)
                              }
                              onKeyDown={handleTimeKeyDown}
                              className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              inputMode="numeric"
                              value={r.breakStart ?? ""}
                              onChange={(e) =>
                                updateShiftRow(r.id, {
                                  breakStart: e.target.value,
                                })
                              }
                              onBlur={(e) =>
                                handleTimeFieldBlur(
                                  r.id,
                                  "breakStart",
                                  e.target.value
                                )
                              }
                              onKeyDown={handleTimeKeyDown}
                              placeholder="--:--"
                              className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              inputMode="numeric"
                              value={r.breakEnd ?? ""}
                              onChange={(e) =>
                                updateShiftRow(r.id, {
                                  breakEnd: e.target.value,
                                })
                              }
                              onBlur={(e) =>
                                handleTimeFieldBlur(
                                  r.id,
                                  "breakEnd",
                                  e.target.value
                                )
                              }
                              onKeyDown={handleTimeKeyDown}
                              placeholder="--:--"
                              className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              inputMode="numeric"
                              value={r.end}
                              onChange={(e) =>
                                updateShiftRow(r.id, { end: e.target.value })
                              }
                              onBlur={(e) =>
                                handleTimeFieldBlur(r.id, "end", e.target.value)
                              }
                              onKeyDown={handleTimeKeyDown}
                              className="border border-slate-300 rounded-lg px-2 py-1 w-[64px] text-xs bg-white"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              inputMode="numeric"
                              value={String(r.calc.effectiveBreakMin)}
                              onChange={(e) => {
                                const cleaned = normalizeIntegerInput(e.target.value);
                                updateShiftRow(r.id, {
                                  breakStart: "",
                                  breakEnd: "",
                                  breakMinutes: cleaned === "" ? 0 : Number(cleaned),
                                });
                              }}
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
                              inputMode="numeric"
                              value={r.printedWorkTime ?? ""}
                              onChange={(e) =>
                                updateShiftRow(r.id, {
                                  printedWorkTime: e.target.value,
                                })
                              }
                              onBlur={(e) =>
                                handleTimeFieldBlur(
                                  r.id,
                                  "printedWorkTime",
                                  e.target.value
                                )
                              }
                              onKeyDown={handleTimeKeyDown}
                              placeholder="5列目"
                              className="border border-slate-300 rounded px-1.5 py-0.5 w-14 text-xs bg-white"
                            />
                          </td>
                          <td className="py-2 px-2 text-right text-xs text-slate-700 whitespace-nowrap">
                            ¥{r.transportFee.toLocaleString()}
                          </td>
                          <td className="py-2 px-2 whitespace-nowrap">
                            <div className="flex items-center gap-1">
                              <input
                                type="text"
                                inputMode="numeric"
                                placeholder="通常"
                                value={
                                  r.specialBaseWage !== undefined
                                    ? String(r.specialBaseWage)
                                    : ""
                                }
                                onChange={(e) => {
                                  const cleaned = normalizeIntegerInput(e.target.value);
                                  updateShiftRow(r.id, {
                                    specialBaseWage:
                                      cleaned === "" ? undefined : Number(cleaned),
                                  });
                                }}
                                className="border border-amber-300 rounded-lg px-1.5 py-1 w-14 text-xs bg-white placeholder:text-slate-300"
                              />
                              <span className="text-slate-400 text-xs">/</span>
                              <input
                                type="text"
                                inputMode="numeric"
                                placeholder="深夜"
                                value={
                                  r.specialLateWage !== undefined
                                    ? String(r.specialLateWage)
                                    : ""
                                }
                                onChange={(e) => {
                                  const cleaned = normalizeIntegerInput(e.target.value);
                                  updateShiftRow(r.id, {
                                    specialLateWage:
                                      cleaned === "" ? undefined : Number(cleaned),
                                  });
                                }}
                                className="border border-amber-300 rounded-lg px-1.5 py-1 w-14 text-xs bg-white placeholder:text-slate-300"
                              />
                            </div>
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
        )}

        {/* 4. 削除済みスタッフページ */}
        {activePage === "deleted-staff" && (
          <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
            <div>
              <h1 className="text-lg font-bold text-slate-900">
                削除済みスタッフ一覧（{deletedStaffList.length}名）
              </h1>
              <p className="text-xs text-slate-500 mt-0.5">
                削除したスタッフのデータ（シフト・過去の給料・貯金履歴）はすべてここに残っています。「戻す」ボタンを押すと通常の一覧に復帰します。
              </p>
            </div>

            {deletedStaffList.length === 0 ? (
              <div className="py-12 text-center text-sm text-slate-400 border border-dashed border-slate-200 rounded-xl">
                削除済みのスタッフはいません。
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-xs font-semibold text-slate-500 bg-slate-50/70">
                      <th className="py-3 px-3 rounded-tl-lg">番号</th>
                      <th className="py-3 px-3">氏名</th>
                      <th className="py-3 px-3 text-right">残っている勤務件数</th>
                      <th className="py-3 px-3 text-right">貯金残高</th>
                      <th className="py-3 px-3 rounded-tr-lg text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {deletedStaffList.map((staff) => {
                      const savedShiftCount = shifts.filter(
                        (sh) => sh.staffId === staff.id
                      ).length;
                      return (
                        <tr key={staff.id} className="hover:bg-slate-50/60">
                          <td className="py-3 px-3 font-mono text-xs text-slate-500">
                            {staff.code}
                          </td>
                          <td className="py-3 px-3 font-bold text-slate-800">
                            {staff.name}
                          </td>
                          <td className="py-3 px-3 text-right text-slate-600">
                            {savedShiftCount}件
                          </td>
                          <td className="py-3 px-3 text-right font-bold text-amber-700">
                            ¥{calcSavingsBalance(staff).toLocaleString()}
                          </td>
                          <td className="py-3 px-3 text-right">
                            <button
                              type="button"
                              onClick={() => restoreStaff(staff.id)}
                              className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                            >
                              戻す
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        <footer className="pt-2 pb-6 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <span>毎日処理用：Supabaseクラウド自動同期・LINE受信箱自動取り込み・同日自動統合・15日締め・交通費・手当・貯金管理対応。</span>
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
