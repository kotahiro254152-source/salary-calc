import React, { useState } from "react";

type ShiftRow = {
  id: string;
  date: string;
  start: string;
  end: string;
  breakMinutes: number;
};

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
        date: "",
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
    <div className="min-h-screen bg-slate-50 text-slate-900 p-4 md:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <header className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
          <h1 className="text-2xl font-bold">給与計算・タイムカードOCR</h1>
          <p className="text-sm text-slate-600 mt-1">
            1分単位計算 ／ 20:30まで {BASE_WAGE.toLocaleString()}円/時・20:30以降 {LATE_WAGE.toLocaleString()}円/時
          </p>
        </header>

        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 space-y-3">
          <h2 className="text-lg font-semibold">タイムカード画像OCR</h2>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="file"
              accept="image/*"
              onChange={(e) => setImageFile(e.target.files?.[0] || null)}
              className="text-sm"
            />
            <button
              type="button"
              onClick={handleOcr}
              disabled={!imageFile || isLoadingOcr}
              className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium disabled:opacity-40"
            >
              {isLoadingOcr ? "解析中..." : "画像を読み取る"}
            </button>
          </div>
          {ocrStatus && <p className="text-sm text-slate-700">{ocrStatus}</p>}
        </section>

        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">勤務実績（1分単位）</h2>
            <button
              type="button"
              onClick={addRow}
              className="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-sm"
            >
              + 行を追加
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-left text-slate-600">
                  <th className="py-2 pr-2">日付</th>
                  <th className="py-2 px-2">出勤</th>
                  <th className="py-2 px-2">退勤</th>
                  <th className="py-2 px-2">休憩(分)</th>
                  <th className="py-2 px-2">通常 / 20:30以降</th>
                  <th className="py-2 px-2 text-right">日給</th>
                  <th className="py-2 pl-2"></th>
                </tr>
              </thead>
              <tbody>
                {calculatedRows.map((r) => (
                  <tr key={r.id} className="border-b border-slate-100">
                    <td className="py-2 pr-2">
                      <input
                        type="text"
                        value={r.date}
                        onChange={(e) => updateRow(r.id, { date: e.target.value })}
                        placeholder="2026-12-28"
                        className="border rounded px-2 py-1 w-28"
                      />
                    </td>
                    <td className="py-2 px-2">
                      <input
                        type="text"
                        value={r.start}
                        onChange={(e) => updateRow(r.id, { start: e.target.value })}
                        placeholder="17:00"
                        className="border rounded px-2 py-1 w-20"
                      />
                    </td>
                    <td className="py-2 px-2">
                      <input
                        type="text"
                        value={r.end}
                        onChange={(e) => updateRow(r.id, { end: e.target.value })}
                        placeholder="22:00"
                        className="border rounded px-2 py-1 w-20"
                      />
                    </td>
                    <td className="py-2 px-2">
                      <input
                        type="number"
                        min={0}
                        value={r.breakMinutes}
                        onChange={(e) =>
                          updateRow(r.id, { breakMinutes: Number(e.target.value) || 0 })
                        }
                        className="border rounded px-2 py-1 w-20"
                      />
                    </td>
                    <td className="py-2 px-2 text-slate-700">
                      {r.calc.baseMin}分 / {r.calc.lateMin}分
                    </td>
                    <td className="py-2 px-2 text-right font-medium">
                      ¥{r.calc.wage.toLocaleString()}
                    </td>
                    <td className="py-2 pl-2 text-right">
                      {rows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeRow(r.id)}
                          className="text-xs text-red-600 hover:underline"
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

        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-3">
            <h2 className="text-lg font-semibold">税金・控除設定</h2>
            <label className="block text-sm">
              源泉徴収税率（%）
              <input
                type="number"
                step="0.01"
                min={0}
                value={taxRate}
                onChange={(e) => setTaxRate(Number(e.target.value) || 0)}
                className="mt-1 block border rounded px-3 py-1.5 w-40"
              />
            </label>
            <label className="block text-sm">
              その他控除額（円）
              <input
                type="number"
                min={0}
                value={otherDeduction}
                onChange={(e) => setOtherDeduction(Number(e.target.value) || 0)}
                className="mt-1 block border rounded px-3 py-1.5 w-40"
              />
            </label>
          </div>

          <div className="bg-slate-50 rounded-lg p-4 space-y-2 text-sm">
            <h2 className="text-lg font-semibold mb-2">集計結果</h2>
            <div className="flex justify-between">
              <span>合計勤務時間（通常 {totalBaseMin}分 / 20:30以降 {totalLateMin}分）</span>
              <span>{totalBaseMin + totalLateMin}分</span>
            </div>
            <div className="flex justify-between">
              <span>総支給額</span>
              <span className="font-semibold">¥{grossWage.toLocaleString()}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>税金控除（{taxRate}%）</span>
              <span>-¥{taxAmount.toLocaleString()}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>その他控除</span>
              <span>-¥{Math.max(0, otherDeduction).toLocaleString()}</span>
            </div>
            <div className="border-t border-slate-200 pt-2 flex justify-between text-base font-bold">
              <span>差引支給額（手取り目安）</span>
              <span>¥{netWage.toLocaleString()}</span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

export default App;