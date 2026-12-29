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

    const isSecondHalf = cardHalf === 'second';

    const prompt = `
あなたはタイムカード（VTカードなど、機械印字および手書き）を正確に読み取るOCRアシスタントです。
画像から「氏名」「期間（first / second）」「各行の打刻データ」を読み取り、JSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

最重要ルール（日付・行ズレ防止）:
1. 表の1行目（ヘッダー「1 2 3 4 5 6」のすぐ下の行）から、**空行（打刻のない休み行）も必ず1行として数えてください**。
2. 打刻のある行の \`day\` には、その行が表の上から何行目かを **空行を含めた行番号** で入れてください（例：1行目なら "1"、2行目なら "2"、3行目が打刻ありで4行目が空行で5行目が打刻ありなら、3行目は "3"、5行目は "5" とする。絶対に空行を詰めて連番にしないこと）。
3. もしカードに「16」「17」など実際の日付が印字されている場合は、その日付の数字をそのまま \`day\` に入れてください。
4. 現在の指定面は「${isSecondHalf ? '後半（16日〜月末）' : '前半（1日〜15日）'}」です。画像内に「後半」の表記や16日以降の並びが見える場合は \`cardHalf\` を "second"、「前半」なら "first" にしてください。

列の読み取りルール:
- 1列目 = 出勤(start)
- 2列目 = 休憩開始(breakStart)
- 3列目 = 休憩終了(breakEnd)
- 4列目 = 退勤(end)
- 5列目 = 印字された勤務時間・日計(printedWorkTime)
- 6列目以降は不明のため無視してください。
- 時刻・時間は "HH:MM"（例: "18:41", "22:37", "03:56"）に揃えてください。空欄や読取不可は推測や計算で埋めず、必ず ""（空文字）にしてください。
- 特に5列目(printedWorkTime)は**絶対に自分で計算して補完しないこと**。
- 手書きの打刻（ペンで書かれた数字）がある行は \`handwritten: true\` にしてください。
- 氏名はスペースを除いた文字列（例: "安藤玲美"）で返してください。

出力JSONスキーマ:
{
  "name": "安藤玲美",
  "staffName": "安藤玲美",
  "cardHalf": "second",
  "shifts": [
    {
      "staffName": "安藤玲美",
      "day": "1",
      "start": "18:41",
      "breakStart": "",
      "breakEnd": "",
      "end": "22:37",
      "printedWorkTime": "03:56",
      "handwritten": false
    }
  ]
}
`;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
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

    const data = await response.json();
    if (!response.ok) {
      return res.status(500).json({ error: data.error?.message || 'Gemini APIエラー' });
    }

    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const cleaned = rawText.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(cleaned);

    const staffName = String(parsed.staffName ?? parsed.name ?? '').trim();
    const rawShifts = Array.isArray(parsed.shifts)
      ? parsed.shifts
      : Array.isArray(parsed.rows)
      ? parsed.rows
      : [];

    const shifts = rawShifts.map((row: any) => ({
      staffName: String(row.staffName ?? staffName ?? '').trim(),
      day: String(row.day ?? row.cardDay ?? row.rowNumber ?? '').trim(),
      start: String(row.start ?? row.in ?? '').trim(),
      end: String(row.end ?? row.out ?? '').trim(),
      breakStart: String(row.breakStart ?? row.breakIn ?? '').trim(),
      breakEnd: String(row.breakEnd ?? row.breakOut ?? '').trim(),
      printedWorkTime: String(row.printedWorkTime ?? row.total ?? '').trim(),
      handwritten: Boolean(row.handwritten ?? row.isHandwritten ?? row.isHandwrittenRow),
    }));

    return res.status(200).json({
      name: staffName,
      staffName,
      cardHalf: parsed.cardHalf ?? (isSecondHalf ? 'second' : 'first'),
      shifts,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'サーバーエラー' });
  }
}
