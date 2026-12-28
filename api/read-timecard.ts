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
あなたはタイムカード（機械印字および手書き）を正確に読み取るOCRアシスタントです。
画像から「氏名」「期間（前半/後半）」「手書きかどうか」「各日の打刻データ」を読み取り、JSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

読み取りルール:
1. 印字または手書きで記載がある行だけ抽出してください。
2. 1列目=出勤(in)、2列目=休憩入(breakIn)、3列目=休憩出(breakOut)、4列目=退勤(out)、5列目=日計(total) です。時刻は "HH:MM"（例: "08:32", "22:33"）に揃えてください。空欄は "" にしてください。
3. 手書き文字や、合計欄が空欄・手書きの場合は、出勤・休憩入・休憩出・退勤から実働時間（分）を計算して "HH:MM" 形式で total を算出・補完してください（休憩入・休憩出がある場合はその差分を差し引く）。
4. 氏名はスペースを除いた読みやすい文字列（例: "小谷彰宏"）で返してください。ピンや影があっても推測できる場合は読み取ってください。
5. 期間は "前半" または "後半"（不明な場合は ""）を返してください。

出力JSONスキーマ:
{
  "name": "小谷彰宏",
  "period": "後半",
  "isHandwritten": false,
  "rows": [
    {
      "day": "16",
      "in": "08:32",
      "breakIn": "18:00",
      "breakOut": "19:03",
      "out": "22:33",
      "total": "12:58",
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
    return res.status(200).json(JSON.parse(cleaned));
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'サーバーエラー' });
  }
}