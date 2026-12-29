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
画像から「氏名」「期間（first / second）」「打刻がある行のデータ」を読み取り、JSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

最重要ルール（日付のズレ防止）:
1. VTカードの各打刻時刻（1列目や4列目）の**すぐ左端には、縦に小さな2桁の日付の数字（例：17, 18, 19, 21, 22）が印字**されています。まずその小さな日付の数字を最優先で読み取り、そのまま \`day\` に入れてください。
2. 1列目が手書きで左端の数字が隠れている場合は、**同じ行の4列目（退勤）の左端に印字されている日付の数字**（例：19）を確認して \`day\` に入れてください。
3. **絶対に1行目の空欄（休み）を詰めて数えないでください。** 表の1行目（ヘッダー「1 2 3 4 5 6」のすぐ下の行）が空欄の場合は、16日（後半カード）または1日（前半カード）がお休みです。
4. 打刻がない空行（休み行）は JSON の shifts 配列には**絶対に含めないでください**。
5. 推測やダミーの時刻で埋めないでください。画像に実際に印字・手書きされている数字だけを読み取ってください。読めない項目は ""（空文字）にしてください。
6. 現在の指定面は「${isSecondHalf ? '後半（16日〜月末）' : '前半（1日〜15日）'}」です。画像左上に「後半」とあれば \`cardHalf\` を "second"、「前半」なら "first" にしてください。

列の読み取りルール:
- 1列目 = 出勤(start)
- 2列目 = 休憩開始(breakStart)
- 3列目 = 休憩終了(breakEnd)
- 4列目 = 退勤(end)
- 5列目 = 印字された勤務時間・日計(printedWorkTime) ※絶対に自分で計算しないこと
- 6列目以降は不明のため無視してください。
- 手書きの打刻がある行は \`handwritten: true\` にしてください。
- 氏名はスペースを除いた文字列で返してください。

出力JSONフォーマット（値は必ず画像から読み取ったものだけを使うこと）:
{
  "name": "氏名",
  "staffName": "氏名",
  "cardHalf": "second",
  "shifts": [
    {
      "staffName": "氏名",
      "day": "17",
      "start": "HH:MM",
      "breakStart": "",
      "breakEnd": "",
      "end": "HH:MM",
      "printedWorkTime": "HH:MM",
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
