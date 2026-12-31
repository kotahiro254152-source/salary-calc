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
あなたはタイムカード（VTカードなど、機械印字および手書き）を正確に読み取るOCRアシスタントです。
画像から「氏名」「期間（first / second）」「打刻のある各行のデータ」を読み取り、JSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

【超重要1：前半・後半の自動判定ルール】
- タイムカード上部の「左側」に「後半」と印字されている場合 → "cardHalf": "second"（16日〜31日）
- タイムカード上部の「右側」に「前半」と印字されている場合 → "cardHalf": "first"（1日〜15日）
- 必ず画像上部の印字を見て "first" または "second" を判定してください。

【超重要2：日にち（printedDay）の読み取りルール】
- 各打刻時刻（例：08:32、19:23、18:00 など）の**すぐ左端に、90度横向き（縦向きに回転）して小さく印字されている数字**（例：16, 17, 20, 22, 23, 25 など）がその行の「日にち」です。
- **上から順番に 16, 17, 18... や 1, 2, 3... のように連番で推測しないでください。** 必ず各行の時刻の左横にある横向きの小さな数字を1つずつ目視で読み取り、\`printedDay\` に半角数字（例："16", "20", "22"）で入れてください。
- どうしても読めない・手書きで隠れている場合のみ "" にし、その場合は \`rowIndex\`（ヘッダー「1 2 3 4 5 6」のすぐ下の行を1とした行数）が正しい位置になるよう空行も含めて数えてください。

【超重要3：空行の扱い】
- ヘッダー「1 2 3 4 5 6」のすぐ下の1行目から順番に、空行（打刻のない休み行）も含めて \`rowIndex\` を1から数えて出力してください。
- 打刻がない空行は start="" / end="" にしてください。
- 推測やダミーの時刻で埋めないでください。

【列の読み取りルール】
- 1列目 = 出勤(start)
- 2列目 = 休憩開始(breakStart)
- 3列目 = 休憩終了(breakEnd)
- 4列目 = 退勤(end)
- 5列目 = 印字された勤務時間・日計(printedWorkTime) ※絶対に自分で計算しないこと
- 6列目以降は不明のため無視してください。
- 手書きの打刻がある行は \`handwritten: true\` にしてください。

【出力JSONフォーマット】
{
  "name": "氏名",
  "staffName": "氏名",
  "cardHalf": "first または second",
  "allRows": [
    {
      "rowIndex": 1,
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
    const models = ['gemini-3.5-flash', 'gemini-2.5-pro', 'gemini-3.5-flash-lite'];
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
        break; // 成功したらループを抜ける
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
    const actualStartDay = detectedHalf === 'second' ? 16 : 1;

    const rawAllRows = Array.isArray(parsed.allRows)
      ? parsed.allRows
      : Array.isArray(parsed.shifts)
      ? parsed.shifts
      : [];

    // サーバー側で「横向きの印字日付（最優先）→ なければ行番号」に変換し、打刻のない空行を取り除く
    const shifts = rawAllRows
      .map((row: any, idx: number) => {
        const start = String(row.start ?? row.in ?? '').trim();
        const end = String(row.end ?? row.out ?? '').trim();
        const breakStart = String(row.breakStart ?? row.breakIn ?? '').trim();
        const breakEnd = String(row.breakEnd ?? row.breakOut ?? '').trim();
        const printedWorkTime = String(row.printedWorkTime ?? row.total ?? '').trim();

        const printedDayStr = String(row.printedDay ?? row.day ?? '').replace(/\D/g, '');
        const printedDayNum = Number(printedDayStr);
        const rowIndexNum = Number(row.rowIndex) || idx + 1;

        let finalDay = '';
        if (detectedHalf === 'first' && printedDayNum >= 1 && printedDayNum <= 15) {
          finalDay = String(printedDayNum);
        } else if (detectedHalf === 'second' && printedDayNum >= 16 && printedDayNum <= 31) {
          finalDay = String(printedDayNum);
        } else if (printedDayNum >= 1 && printedDayNum <= 31) {
          finalDay = String(printedDayNum);
        } else {
          finalDay = String(actualStartDay + rowIndexNum - 1);
        }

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
