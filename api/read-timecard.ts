import type { VercelRequest, VercelResponse } from "@vercel/node";

declare const process: { env: Record<string, string | undefined> };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY が設定されていません" });
    }

    const { imageBase64, mimeType = "image/jpeg", baseDate = "", cardHalf = "" } =
      req.body || {};

    if (!imageBase64) {
      return res.status(400).json({ error: "画像データがありません" });
    }

    const prompt = `
あなたは日本のタイムカード（VTカード）を正確に読み取る専門AIです。
以下の絶対ルールに従って画像を解析し、JSONのみを返してください（説明文やMarkdownの\`\`\`は不要）。

【1. 前半 / 後半の判定（最優先）】
- カードの一番上（右上や左上）にある緑や白のラベルを見て、「前半」か「後半」かを判定してください。
- 「前半」→ cardHalf: "first"（このカードは必ずその月の 1日 から始まります）
- 「後半」→ cardHalf: "second"（このカードは必ずその月の 16日 から始まります）
- 画像から判別できない場合のみ、ヒント "${cardHalf}" を参考にしてください。

【2. 氏名と右下3桁のカード番号】
- staffName: 「氏名」欄に手書きされている名前を読み取ってください（空白は詰めずにそのまま）。
- cardCode: カードの一番右下に印字されている3桁の数字（例: "009", "022", "034"）を半角数字3桁で読み取ってください。見えなければ "" にしてください。

【3. 日にちの確定（最重要・絶対ルール）】
- 前半のタイムカードの1行目に書かれている「勤務日数」「実労働合計」「時間外合計」の見出し行は、**絶対に無視し、行数に数えないでください。**
- 見出し行の**すぐ下のデータ行**を「1行目」として、上から順番に数えてください：
  - cardHalf が "first"（前半）の場合：
    - 1行目 = 1日 (day: 1)
    - 2行目 = 2日 (day: 2)
    - 3行目 = 3日 (day: 3)
    - N行目 = N日 (day: N) （最大15日）
  - cardHalf が "second"（後半）の場合：
    - 1行目 = 16日 (day: 16)
    - 2行目 = 17日 (day: 17)
    - 3行目 = 18日 (day: 18)
    - N行目 = 15 + N 日 (day: 15 + N) （最大31日）
- 各枠の左端にある横向きの小さな数字は**補助的にだけ**見て、基本的には上記「上から何行目か」を絶対の正解としてください（例：2行目を14日と誤読しないこと）。
- 打刻が空欄の行はスキップせず行番号だけ数え、shifts配列には**打刻がある行のみ**を含めてください。

【4. 縦の列の意味と検算】
- 1列目: 出勤時間 (start) ※例 "07:22"
- 2列目: 休憩開始時間 (breakStart) ※例 "13:44"（空欄なら ""）
- 3列目: 休憩終了時間 (breakEnd) ※例 "14:55"（空欄なら ""）
- 4列目: 退勤時間 (end) ※例 "20:04"
- 5列目: 実労働時間 (printedWorkTime) ※例 "11:31"（空欄なら ""）
- すべての時刻は半角の "HH:MM" 形式で出力してください。
- 必ず左から「1枠目=start」「2枠目=breakStart」「3枠目=breakEnd」「4枠目=end」「5枠目=printedWorkTime」の順に5枠すべてを確認すること。
- もし4枠すべてに時刻が入っているのに2枠目・3枠目を空欄にしたり、2枠目をendに入れたりしては絶対にいけません。
- 検算：もし5列目（実労働時間）が印字されている場合、「(退勤 - 出勤) - (休憩終了 - 休憩開始)」と5列目がほぼ一致しているか確認し、1桁違う数字（0と8、3と8、1と7など）があれば画像を見直して正しい方を出力してください。

【出力JSON形式】
{
  "cardHalf": "first" | "second",
  "staffName": "氏名",
  "cardCode": "009",
  "shifts": [
    {
      "day": 1,
      "start": "07:22",
      "breakStart": "13:44",
      "breakEnd": "14:55",
      "end": "20:04",
      "printedWorkTime": "11:31"
    }
  ]
}
`.trim();

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                {
                  inlineData: {
                    mimeType,
                    data: imageBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.0,
            responseMimeType: "application/json",
          },
        }),
      }
    );

    const geminiData = (await geminiRes.json()) as any;
    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: geminiData?.error?.message || "Gemini API エラー",
      });
    }

    const rawText =
      geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const cleaned = rawText.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(cleaned);

    // 念のためのサーバー側補正：前半なら1〜15、後半なら16〜31に収める
    const detectedHalf =
      parsed.cardHalf === "first" || parsed.cardHalf === "second"
        ? parsed.cardHalf
        : cardHalf === "first"
        ? "first"
        : "second";

    const shifts = Array.isArray(parsed.shifts)
      ? parsed.shifts.map((s: any) => {
          let dayNum = Number(String(s.day ?? "").replace(/\D/g, ""));
          if (detectedHalf === "second" && dayNum >= 1 && dayNum <= 15) {
            dayNum += 15;
          }
          if (detectedHalf === "first" && dayNum >= 16 && dayNum <= 31) {
            dayNum -= 15;
          }
          return {
            day: dayNum >= 1 && dayNum <= 31 ? dayNum : "",
            start: String(s.start ?? "").trim(),
            breakStart: String(s.breakStart ?? "").trim(),
            breakEnd: String(s.breakEnd ?? "").trim(),
            end: String(s.end ?? "").trim(),
            printedWorkTime: String(s.printedWorkTime ?? "").trim(),
          };
        })
      : [];

    return res.status(200).json({
      baseDate,
      cardHalf: detectedHalf,
      staffName: String(parsed.staffName ?? "").trim(),
      cardCode: String(parsed.cardCode ?? "").replace(/\D/g, ""),
      shifts,
    });
  } catch (err: any) {
    return res.status(500).json({
      error: err?.message || "タイムカード読み取りエラー",
    });
  }
}
