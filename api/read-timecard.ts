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
    const startDay = isSecondHalf ? 16 : 1;
    const totalRows = isSecondHalf ? 16 : 15; // 後半は16〜31日(16行)、前半は1〜15日(15行)

    const prompt = `
あなたはタイムカード（VTカードなど、機械印字および手書き）を正確に読み取るOCRアシスタントです。
画像から「氏名」「期間（first / second）」「表の全行のデータ（上から1行目〜${totalRows}行目まで）」を読み取り、JSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

【超重要：行ズレ防止ルール】
1. ヘッダー「1 2 3 4 5 6」の**すぐ下の1行目**から順番に、**空行（打刻のない休み行）も含めて必ず1行ずつ配列に入れてください**。
2. 打刻がない空行（休み行）は、start="" / end="" のまま配列に残してください。**絶対に空行を飛ばしたり詰めたりしないでください。**
   - 1行目（後半カードなら16日）が空欄なら、rowIndex: 1 を start:"", end:"" として必ず出力してください。
   - 5行目（後半カードなら20日）が空欄なら、rowIndex: 5 を start:"", end:"" として必ず出力してください。
3. 各打刻時刻の左端に小さな2桁の日付数字（例：17, 18, 19, 21, 22）が印字されている場合は、その数字を \`printedDay\` に入れてください（読めない・手書きで隠れている場合は ""）。
4. 推測やダミーの時刻で埋めないでください。画像に実際に印字・手書きされている数字だけを読み取ってください。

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
  "cardHalf": "${isSecondHalf ? 'second' : 'first'}",
  "allRows": [
    {
      "rowIndex": 1,
      "printedDay": "",
      "start": "",
      "breakStart": "",
      "breakEnd": "",
      "end": "",
      "printedWorkTime": "",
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
    const detectedHalf = parsed.cardHalf ?? (isSecondHalf ? 'second' : 'first');
    const actualStartDay = detectedHalf === 'second' ? 16 : 1;

    const rawAllRows = Array.isArray(parsed.allRows)
      ? parsed.allRows
      : Array.isArray(parsed.shifts)
      ? parsed.shifts
      : [];

    // サーバー側で「行番号 → 正確な日付」に変換し、打刻のない空行を取り除く
    const shifts = rawAllRows
      .map((row: any, idx: number) => {
        const start = String(row.start ?? row.in ?? '').trim();
        const end = String(row.end ?? row.out ?? '').trim();
        const breakStart = String(row.breakStart ?? row.breakIn ?? '').trim();
        const breakEnd = String(row.breakEnd ?? row.breakOut ?? '').trim();
        const printedWorkTime = String(row.printedWorkTime ?? row.total ?? '').trim();

        // 印字された日付数字があれば最優先、なければ rowIndex（上から何行目か）から計算
        const printedDayStr = String(row.printedDay ?? row.day ?? '').trim();
        const printedDayNum = Number(printedDayStr);
        const rowIndexNum = Number(row.rowIndex) || idx + 1;

        let finalDay = '';
        if (printedDayNum >= actualStartDay && printedDayNum <= 31) {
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
      // 出勤も退勤も空の「休み行」をここで除外する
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
