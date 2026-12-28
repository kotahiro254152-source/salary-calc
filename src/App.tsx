import { useState } from "react";

type ShiftRow = {
  id: string;
  date: string;
  start: string;
  end: string;
  breakMinutes: number;
};

type ActiveTab = "overview" | "shifts" | "deductions";

const BASE_WAGE = 1500;
const LATE_WAGE = 2000;
const LATE_START_MIN = 20 * 60 + 30;

function parseTimeToMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 29 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function calcShiftWage(startStr: string, endStr: string, breakMin: number) {
  const s = parseTimeToMinutes(startStr);
  let e = parseTimeToMinutes(endStr);
  if (s === null || e === null) {
    return { baseMin: 0, lateMin: 0, totalWorkMin: 0, wage: 0, valid: false };
  }
  if (e < s) {
    e += 24 * 60;
  }

  let cursor = s;
  let remaining = Math.max(0, e - s);
  const breakToDeduct = Math.max(0, breakMin);
  const effectiveEnd = Math.max(s, e - breakToDeduct);
  let baseMin = 0;
  let lateMin = 0;

  while (cursor < effectiveEnd && remaining > 0) {
    const modDay = cursor % (24 * 60);
    if (modDay >= LATE_START_MIN) {
      lateMin += 1;
    } else {
      baseMin += 1;
    }
    cursor += 1;
    remaining -= 1;
  }

  const totalWorkMin = baseMin + lateMin;
  const wage = Math.round((baseMin * BASE_WAGE + lateMin * LATE_WAGE) / 60);

  return { baseMin, lateMin, totalWorkMin, wage, valid: true };
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("overview");
  const [rows, setRows] = useState<ShiftRow[]>([
    { id: "1", date: "2026-12-28", start: "17:00", end: "22:00", breakMinutes: 30 },
  ]);
  const [taxRate, setTaxRate] = useState<number>(10.21);
  const [otherDeduction, setOtherDeduction] = useState<number>(0);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [ocrStatus, setOcrStatus] = useState<string>("");
  const [isLoadingOcr, setIsLoadingOcr] = useState<boolean>(false);

  const addRow = () => {
    setRows((prev) => [
      ...prev,
      {
        id: String(Date.now()),
        date: "2026-12-28",
        start: "17:00",
        end: "21:30",
        breakMinutes: 0,
      },
    ]);
  };

  const updateRow = (id: string, patch: Partial<ShiftRow>) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeRow = (id: string) => {
    setRows((prev) => prev.filter((r) => r.id !== id));
  };

  const handleOcr = async () => {
    if (!imageFile) return;
    setIsLoadingOcr(true);
    setOcrStatus("タイムカード画像を読み取り中...");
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
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || "OCR処理に失敗しました");
      }

      if (Array.isArray(data.shifts) && data.shifts.length > 0) {
        const parsed: ShiftRow[] = data.shifts.map((item: any, idx: number) => ({
          id: `${Date.now()}-${idx}`,
          date: String(item.date ?? ""),
          start: String(item.start ?? "17:00"),
          end: String(item.end ?? "21:00"),
          breakMinutes: Number(item.breakMinutes ?? 0),
        }));
        setRows(parsed);
        setOcrStatus(`${parsed.length}件のシフトデータを反映しました。`);
      } else {
        setOcrStatus("シフト行を検出できませんでした。手動で入力してください。");
      }
    } catch (err: any) {
      setOcrStatus(`エラー: ${err?.message || "読み取りに失敗しました"}`);
    } finally {
      setIsLoadingOcr(false);
    }
  };

  const calculatedRows = rows.map((r) => ({
    ...r,
    calc: calcShiftWage(r.start, r.end, r.breakMinutes),
  }));

  const grossWage = calculatedRows.reduce((sum, r) => sum + (r.calc.wage || 0), 0);
  const totalBaseMin = calculatedRows.reduce((sum, r) => sum + (r.calc.baseMin || 0), 0);
  const totalLateMin = calculatedRows.reduce((sum, r) => sum + (r.calc.lateMin || 0), 0);
  const taxAmount = Math.floor(grossWage * (Math.max(0, taxRate) / 100));
  const netWage = Math.max(0, grossWage - taxAmount - Math.max(0, otherDeduction));

  return (
    <div className="min-h-screen bg-[#f8fafc] text-slate-800">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-sm">
              ¥
            </span>
            <span className="text-lg font-extrabold tracking-tight text-emerald-700">
              SALARY MANAGER
            </span>
          </div>
          <div className="text-sm text-slate-600 font-medium">
            1分単位計算（20:30基準）
          </div>
        </div>

        <nav className="max-w-6xl mx-auto px-4 sm:px-6 flex gap-6 overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveTab("overview")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activeTab === "overview"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            OCR・給与サマリー
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("shifts")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activeTab === "shifts"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            勤務実績一覧（{rows.length}件）
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("deductions")}
            className={`py-3.5 text-sm font-semibold border-b-2 whitespace-nowrap transition-colors ${
              activeTab === "deductions"
                ? "border-emerald-600 text-emerald-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            税金・控除設定
          </button>
        </nav>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-2 text-sm text-emerald-950">
          <div>
            <span className="font-semibold">単価ルール：</span>
            20:30まで {BASE_WAGE.toLocaleString()}円/時 ／ 20:30以降 {LATE_WAGE.toLocaleString()}円/時
          </div>
          <div className="font-bold text-emerald-800">
            手取り目安：¥{netWage.toLocaleString()}
          </div>
        </div>

        {(activeTab === "overview" || activeTab === "shifts") && (
          <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <span className="text-emerald-600">■</span> タイムカード画像OCR
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  タイムカード画像をアップロードすると、日付・出勤・退勤・休憩を自動抽出します。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="file"
                  accept="image/*"
                  onChange={(e) => setImageFile(e.target.files?.[0] || null)}
                  className="text-sm text-slate-600 file:mr-3 file:py-2 file:px-3.5 file:rounded-lg file:border file:border-slate-300 file:text-xs file:font-semibold file:bg-white file:text-slate-700 hover:file:bg-slate-50"
                />
                <button
                  type="button"
                  onClick={handleOcr}
                  disabled={!imageFile || isLoadingOcr}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-40 transition-colors"
                >
                  {isLoadingOcr ? "解析中..." : "画像を読み取る"}
                </button>
              </div>
            </div>
            {ocrStatus && (
              <div className="rounded-lg bg-slate-50 border border-slate-200 px-4 py-2.5 text-sm text-slate-700">
                {ocrStatus}
              </div>
            )}
          </section>
        )}

        {(activeTab === "overview" || activeTab === "shifts") && (
          <section className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-slate-900">勤務実績（1分単位計算）</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  出勤・退勤（HH:MM）と休憩（分）を入力すると、通常分と20:30以降分を自動集計します。
                </p>
              </div>
              <button
                type="button"
                onClick={addRow}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold transition-colors"
              >
                + 行を追加
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-xs font-semibold text-slate-500 bg-slate-50/70">
                    <th className="py-3 px-3 rounded-tl-lg">日付</th>
                    <th className="py-3 px-3">出勤</th>
                    <th className="py-3 px-3">退勤</th>
                    <th className="py-3 px-3">休憩(分)</th>
                    <th className="py-3 px-3">通常 / 20:30以降</th>
                    <th className="py-3 px-3 text-right">日給</th>
                    <th className="py-3 px-3 rounded-tr-lg text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {calculatedRows.map((r) => (
                    <tr key={r.id} className="hover:bg-slate-50/60">
                      <td className="py-2.5 px-3">
                        <input
                          type="text"
                          value={r.date}
                          onChange={(e) => updateRow(r.id, { date: e.target.value })}
                          placeholder="2026-12-28"
                          className="border border-slate-300 rounded-lg px-2.5 py-1.5 w-32 text-sm focus:outline-none focus:border-emerald-600"
                        />
                      </td>
                      <td className="py-2.5 px-3">
                        <input
                          type="text"
                          value={r.start}
                          onChange={(e) => updateRow(r.id, { start: e.target.value })}
                          placeholder="17:00"
                          className="border border-slate-300 rounded-lg px-2.5 py-1.5 w-24 text-sm focus:outline-none focus:border-emerald-600"
                        />
                      </td>
                      <td className="py-2.5 px-3">
                        <input
                          type="text"
                          value={r.end}
                          onChange={(e) => updateRow(r.id, { end: e.target.value })}
                          placeholder="22:00"
                          className="border border-slate-300 rounded-lg px-2.5 py-1.5 w-24 text-sm focus:outline-none focus:border-emerald-600"
                        />
                      </td>
                      <td className="py-2.5 px-3">
                        <input
                          type="number"
                          min={0}
                          value={r.breakMinutes}
                          onChange={(e) =>
                            updateRow(r.id, { breakMinutes: Number(e.target.value) || 0 })
                          }
                          className="border border-slate-300 rounded-lg px-2.5 py-1.5 w-24 text-sm focus:outline-none focus:border-emerald-600"
                        />
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 font-medium">
                        {r.calc.baseMin}分 /{" "}
                        <span className="text-emerald-700 font-semibold">{r.calc.lateMin}分</span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-bold text-slate-900">
                        ¥{r.calc.wage.toLocaleString()}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        {rows.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removeRow(r.id)}
                            className="px-2.5 py-1 rounded-md border border-slate-200 text-xs font-medium text-red-600 hover:bg-red-50"
                          >
                            削除
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {(activeTab === "overview" || activeTab === "deductions") && (
          <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
              <h2 className="text-lg font-bold text-slate-900">税金・控除設定</h2>
              <div className="space-y-3">
                <label className="block text-sm font-medium text-slate-700">
                  源泉徴収税率（%）
                  <input
                    type="number"
                    step="0.01"
                    min={0}
                    value={taxRate}
                    onChange={(e) => setTaxRate(Number(e.target.value) || 0)}
                    className="mt-1.5 block border border-slate-300 rounded-lg px-3 py-2 w-44 text-sm focus:outline-none focus:border-emerald-600"
                  />
                </label>
                <label className="block text-sm font-medium text-slate-700">
                  その他控除額（円）
                  <input
                    type="number"
                    min={0}
                    value={otherDeduction}
                    onChange={(e) => setOtherDeduction(Number(e.target.value) || 0)}
                    className="mt-1.5 block border border-slate-300 rounded-lg px-3 py-2 w-44 text-sm focus:outline-none focus:border-emerald-600"
                  />
                </label>
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-3">
              <h2 className="text-lg font-bold text-slate-900">集計結果</h2>
              <div className="space-y-2.5 text-sm">
                <div className="flex justify-between py-1 border-b border-slate-100">
                  <span className="text-slate-600">
                    合計勤務時間（通常 {totalBaseMin}分 / 20:30以降 {totalLateMin}分）
                  </span>
                  <span className="font-semibold">{totalBaseMin + totalLateMin}分</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-100">
                  <span className="text-slate-600">総支給額</span>
                  <span className="font-bold text-slate-900">¥{grossWage.toLocaleString()}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-100 text-slate-600">
                  <span>税金控除（{taxRate}%）</span>
                  <span>-¥{taxAmount.toLocaleString()}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-100 text-slate-600">
                  <span>その他控除</span>
                  <span>-¥{Math.max(0, otherDeduction).toLocaleString()}</span>
                </div>
                <div className="pt-2 flex justify-between items-baseline">
                  <span className="text-base font-bold text-slate-900">差引支給額（手取り目安）</span>
                  <span className="text-xl font-extrabold text-emerald-700">
                    ¥{netWage.toLocaleString()}
                  </span>
                </div>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default App;