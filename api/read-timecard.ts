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
画像から「氏名」「cardCode（カード一番下の印字番号）」「cardHalf（first または second）」「打刻がある行の配列（shifts）」だけをJSON形式のみで出力してください。マークダウンの\`\`\`json は付けないでください。

【超重要1：カード番号（cardCode）】
- タイムカードの一番下の右側（QRコードのすぐ上または横）に大きく印字されている3桁の数字（例：034, 037, 033, 022, 038, 002 など）を \`cardCode\` に半角数字で入れてください。
- 写っていない・読めない場合は "" にしてください。

【超重要2：前半・後半の判定】
- カード上部の「右側」に「前半」と印字 → "cardHalf": "first"（日付は 1〜15）
- カード上部の「左側」に「後半」と印字 → "cardHalf": "second"（日付は 16〜31）

【超重要3：日にち（printedDay）の超正確な読み取りルール】
- 打刻がない空白の行は出力しないでください。**打刻がある行だけ** を出力してください。
- 各行の **1列目（出勤）・2列目（休憩入）・3列目（休憩出）・4列目（退勤）** それぞれの時刻の**すぐ左端**に、**90度横向きに回転して小さく印字されている同じ日付の数字** があります。
- 1列目だけでなく、**その行にある1〜4列目すべての横向き数字を見比べて、多数決で最も確実な数字** を \`printedDay\` に半角数字で入れてください。
- **1番上の行の特別チェック**：ヘッダー「1 2 3 4 5 6」のすぐ真下の1行目に打刻がある場合、前半カードなら必ず \`isTopRow: true\`（= 1日）、後半カードなら \`isTopRow: true\`（= 16日）と判定してください。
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
  "cardCode": "034",
  "cardHalf": "first または second",
  "shifts": [
    {
      "printedDay": "1",
      "isTopRow": true,
      "start": "10:22",
      "breakStart": "17:58",
      "breakEnd": "18:57",
      "end": "22:37",
      "printedWorkTime": "11:16",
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
    const cardCode = String(parsed.cardCode ?? '').replace(/\D/g, '');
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

        const isTopRow = Boolean(row.isTopRow);
        const printedDayStr = String(row.printedDay ?? row.day ?? '').replace(/\D/g, '');
        const printedDayNum = Number(printedDayStr);

        let finalDay = '';
        if (isTopRow) {
          finalDay = detectedHalf === 'first' ? '1' : '16';
        } else if (detectedHalf === 'first' && printedDayNum >= 1 && printedDayNum <= 15) {
          finalDay = String(printedDayNum);
        } else if (detectedHalf === 'second' && printedDayNum >= 16 && printedDayNum <= 31) {
          finalDay = String(printedDayNum);
        } else if (printedDayNum >= 1 && printedDayNum <= 31) {
          finalDay = String(printedDayNum);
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
      cardCode,
      cardHalf: detectedHalf,
      shifts,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'サーバーエラー' });
  }
}
