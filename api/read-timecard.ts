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
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64) {
      return res.status(400).json({ error: '画像データがありません' });
    }

    const prompt = `
あなたはタイムカード（VTカードなど、機械印字および手書き）を正確に読み取るOCRアシスタントです。
画像から「氏名」「期間（前半/後半）」「手書きかどうか」「各日の打刻データ」を読み取り、JSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

読み取りルール:
1. 印字または手書きで記載がある行だけ抽出してください。
2. 列の定義（VTカード）:
   - 1列目 = 出勤(in)
   - 2列目 = 休憩開始(breakStart)
   - 3列目 = 休憩終了(breakEnd)
   - 4列目 = 退勤(out)
   - 5列目 = 印字された勤務時間・日計(printedWorkTime)
   - 6列目以降は不明のため無視してください。
3. 時刻・時間は "HH:MM"（例: "08:32", "22:33", "12:58"）に揃えてください。空欄や読取不可の項目は推測や計算で埋めず、必ず ""（空文字）にしてください。
4. 特に5列目(printedWorkTime)は、**絶対に自分で計算して補完しないでください**。カード上に実際に書かれている（印字されている）数字だけをそのまま返してください。照合に使うため非常に重要です。
5. 氏名はスペースを除いた読みやすい文字列（例: "小谷彰宏"）で返してください。
6. 期間は "前半" または "後半"（不明な場合は ""）を返してください。

出力JSONスキーマ:
{
  "name": "小谷彰宏",
  "period": "後半",
  "isHandwritten": false,
  "rows": [
    {
      "day": "16",
      "in": "08:32",
      "breakStart": "18:00",
      "breakEnd": "19:03",
      "out": "22:33",
      "printedWorkTime": "12:58",
      "isHandwrittenRow": false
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

    const rawRows = Array.isArray(parsed.rows) ? parsed.rows : [];
    const staffName = typeof parsed.name === 'string' ? parsed.name.trim() : '';

    // App.tsx が期待している shifts 形式へ変換
    const shifts = rawRows.map((row: any) => ({
      staffName,
      date: '', // App.tsx 側の処理対象日(ocrDate)を使わせるため空文字
      start: row.in ?? row.start ?? '',
      end: row.out ?? row.end ?? '',
      breakStart: row.breakStart ?? row.breakIn ?? '',
      breakEnd: row.breakEnd ?? row.breakOut ?? '',
      printedWorkTime: row.printedWorkTime ?? row.total ?? '',
      day: row.day ?? '',
      isHandwrittenRow: Boolean(row.isHandwrittenRow),
    }));

    return res.status(200).json({
      ...parsed,
      rows: rawRows,
      shifts,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'サーバーエラー' });
  }
}
