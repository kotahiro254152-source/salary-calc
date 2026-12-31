// api/read-timecard.ts
export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY が設定されていません' });
  }

  try {
    const { imageBase64, mimeType, cardHalf } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ error: '画像データがありません' });
    }

    const fallbackHalf = cardHalf === 'first' ? 'first' : 'second';

    const prompt = `
あなたはタイムカード（VTカード）のOCR専門AIです。
画像から「氏名」「cardHalf（first または second）」「打刻がある行の配列（shifts）」だけをJSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

【超重要1：前半・後半の判定】
- カード上部の「左側」に「後半」と印字 → "cardHalf": "second"
- カード上部の「右側」に「前半」と印字 → "cardHalf": "first"

【超重要2：日にち（printedDay）の読み取り】
- 打刻がない空白の行は出力しないでください。**打刻がある行だけ** を出力してください。
- 各行の1列目（出勤時刻）の数字（例：08:32、19:23、08:31 など）の**すぐ左端**に、**90度横向き（縦向きに回転）して小さく印字されている2桁の数字** があります（例：16, 20, 22, 23, 25）。
- その横向きの小さな数字を目視で拡大して読み取り、\`printedDay\` に半角数字で入れてください。
- **絶対に 16, 17, 18, 19, 20 のように連番で推測してはいけません。** 空行の分だけ日付は飛びます。

【列のルール】
- 1列目 = 出勤(start)
- 2列目 = 休憩開始(breakStart)
- 3列目 = 休憩終了(breakEnd)
- 4列目 = 退勤(end)
- 5列目 = 印字された勤務時間(printedWorkTime)
- 6列目以降は無視

【出力JSONフォーマット】
{
  "name": "氏名",
  "staffName": "氏名",
  "cardHalf": "second",
  "shifts": [
    {
      "printedDay": "16",
      "start": "08:32",
      "breakStart": "18:00",
      "breakEnd": "19:03",
      "end": "22:33",
      "printedWorkTime": "12:58",
      "handwritten": false
    }
  ]
}
`;

    // 優先順位の高い順に試す（混雑していたら自動で次のモデルへ）
    const models = ['gemini-2.5-pro', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];
    let data: any = null;
    let lastError = '';

    for (const model of models) {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: prompt },
                  {
                    inline_data: {
                      mime_type: mimeType || 'image/jpeg',
                      data: imageBase64,
                    },
                  },
                ],
              },
            ],
            generationConfig: {
              response_mime_type: 'application/json',
            },
          }),
        }
      );

      data = await response.json();
      if (response.ok) {
        break;
      }
      lastError = data.error?.message || 'Gemini APIエラー';
    }

    if (!data?.candidates) {
      return res.status(500).json({ error: lastError || '全モデルで混雑エラーが発生しました' });
    }
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const cleaned = rawText.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(cleaned);

    const staffName = String(parsed.staffName ?? parsed.name ?? '').trim();
    const rawHalf = String(parsed.cardHalf ?? '').trim().toLowerCase();
    const detectedHalf =
      rawHalf === 'first' || rawHalf === 'second' ? rawHalf : fallbackHalf;

    const rawShifts = Array.isArray(parsed.shifts)
      ? parsed.shifts
      : Array.isArray(parsed.allRows)
      ? parsed.allRows
      : [];

    const shifts = rawShifts
      .map((row: any) => {
        const start = String(row.start ?? row.in ?? '').trim();
        const end = String(row.end ?? row.out ?? '').trim();
        const breakStart = String(row.breakStart ?? row.breakIn ?? '').trim();
        const breakEnd = String(row.breakEnd ?? row.breakOut ?? '').trim();
        const printedWorkTime = String(row.printedWorkTime ?? row.total ?? '').trim();

        // 連番計算はせず、AIが読んだ横向き数字（printedDay）をそのまま使う
        const printedDayStr = String(row.printedDay ?? row.day ?? '').replace(/\D/g, '');
        const printedDayNum = Number(printedDayStr);
        const finalDay =
          printedDayNum >= 1 && printedDayNum <= 31 ? String(printedDayNum) : '';

        return {
          staffName: String(row.staffName ?? staffName ?? '').trim(),
          day: finalDay,
          start,
          end,
          breakStart,
          breakEnd,
          printedWorkTime,
          handwritten: Boolean(row.handwritten ?? row.isHandwritten ?? row.isHandwrittenRow),
        };
      })
      .filter((r: any) => r.start !== '' || r.end !== '');

    return res.status(200).json({
      name: staffName,
      staffName,
      cardHalf: detectedHalf,
      shifts,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'サーバーエラー' });
  }
}
