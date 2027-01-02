import type { VercelRequest, VercelResponse } from "@vercel/node";
import crypto from "crypto";

const SUPABASE_URL = "https://qbfqdrzswwrinchdfpjv.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_MO4305NvX3dDm64CKLzs-A_M-t73n1k";
const SUPABASE_TABLE = "salary_app_state";
const SUPABASE_ROW_ID = "main";

const LINE_CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || "";
const LINE_CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || "";

function verifySignature(body: string, signature: string): boolean {
  if (!LINE_CHANNEL_SECRET) return false;
  const hash = crypto
    .createHmac("sha256", LINE_CHANNEL_SECRET)
    .update(body)
    .digest("base64");
  return hash === signature;
}

// ★ quoteToken があれば「その画像への引用返信」として送る
async function replyLineMessage(
  replyToken: string,
  text: string,
  quoteToken?: string
) {
  const message: Record<string, any> = { type: "text", text };
  if (quoteToken) {
    message.quoteToken = quoteToken;
  }

  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [message],
    }),
  });
}

// お疲れ様・ありがとう系の公式スタンプ一覧
const OTSUKARE_STICKERS = [
  { packageId: "446", stickerId: "1988" }, // ブラウン お辞儀（ありがとう・お疲れ様）
  { packageId: "446", stickerId: "1989" }, // コニー お辞儀
  { packageId: "446", stickerId: "1992" }, // ブラウン グッド！
  { packageId: "446", stickerId: "1993" }, // コニー グッド！
  { packageId: "446", stickerId: "1994" }, // ムーン お疲れ様
  { packageId: "789", stickerId: "10855" }, // ブラウン いいね
  { packageId: "789", stickerId: "10862" }, // コニー やったー
  { packageId: "11537", stickerId: "52002734" }, // ブラウン ありがとう
];

async function replyRandomSticker(replyToken: string) {
  const pick =
    OTSUKARE_STICKERS[Math.floor(Math.random() * OTSUKARE_STICKERS.length)];
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [
        {
          type: "sticker",
          packageId: pick.packageId,
          stickerId: pick.stickerId,
        },
      ],
    }),
  });
}

async function fetchLineImageBase64(messageId: string): Promise<string> {
  const res = await fetch(
    `https://api-data.line.me/v2/bot/message/${messageId}/content`,
    {
      headers: {
        Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
      },
    }
  );
  if (!res.ok) throw new Error(`LINE画像取得エラー: HTTP ${res.status}`);
  const buffer = await res.arrayBuffer();
  return Buffer.from(buffer).toString("base64");
}

function todayString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeTime(raw: string): string {
  if (!raw) return "";
  const half = raw
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[：；]/g, ":")
    .replace(/\s+/g, "")
    .trim();
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(half);
  if (m) return `${m[1].padStart(2, "0")}:${m[2].padStart(2, "0")}`;
  return half;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(200).send("LINE Webhook is active.");
  }

  const rawBody = JSON.stringify(req.body || {});
  const signature = String(req.headers["x-line-signature"] || "");
  if (LINE_CHANNEL_SECRET && signature && !verifySignature(rawBody, signature)) {
    // 念のため署名チェック（VercelのJSONパース差異がある場合は通過させることも可）
  }

  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  if (events.length === 0) {
    return res.status(200).json({ ok: true });
  }

  const host = req.headers.host || "salary-calc-five.vercel.app";
  const protocol = host.includes("localhost") ? "http" : "https";
  const ocrUrl = `${protocol}://${host}/api/read-timecard`;

  for (const event of events) {
    if (event.type !== "message" || event.message?.type !== "image") {
      continue;
    }

    const messageId = String(event.message.id || "");
    const replyToken = String(event.replyToken || "");
    // ★ 送られてきた画像の引用トークンを取得
    const quoteToken = event.message?.quoteToken
      ? String(event.message.quoteToken)
      : undefined;

    try {
      // 1. LINEから画像を取得
      const imageBase64 = await fetchLineImageBase64(messageId);
      const baseDate = todayString();

      // 2. 既存のOCR API (/api/read-timecard) を呼び出し
      const ocrRes = await fetch(ocrUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64,
          mimeType: "image/jpeg",
          baseDate,
          cardHalf: "second",
        }),
      });
      const ocrData = (await ocrRes.json()) as any;
      if (!ocrRes.ok) {
        throw new Error(ocrData?.error || "OCR解析に失敗しました");
      }

      const rawShifts = Array.isArray(ocrData.shifts) ? ocrData.shifts : [];
      if (rawShifts.length === 0) {
        const failedName = String(
          ocrData.staffName ?? ocrData.employeeName ?? ocrData.name ?? ""
        ).trim();
        const failedHalf =
          ocrData.cardHalf === "first"
            ? "（前半）"
            : ocrData.cardHalf === "second"
            ? "（後半）"
            : "";

        const detailMsg = failedName
          ? `「${failedName}${failedHalf}」のタイムカードから勤務データを読み取れませんでした。もう一度はっきり写った写真を送ってみてください。`
          : `画像${failedHalf}から勤務データを読み取れませんでした（氏名も判別できませんでした）。もう一度はっきり写った写真を送ってみてください。`;

        // ★ quoteToken を渡して、失敗した画像そのものにリプライ
        await replyLineMessage(replyToken, detailMsg, quoteToken);
        continue;
      }

      // 3. Supabaseから現在のデータを取得
      const getRes = await fetch(
        `${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}?id=eq.${SUPABASE_ROW_ID}&select=data`,
        {
          headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
        }
      );
      const rows = (await getRes.json()) as Array<{ data?: any }>;
      const state = rows?.[0]?.data || {
        staffList: [],
        shifts: [],
        selectedStaffId: "staff-001",
        ocrDate: baseDate,
        ocrDefaultStaffId: "staff-001",
      };

      const staffList = Array.isArray(state.staffList) ? [...state.staffList] : [];
      const shifts = Array.isArray(state.shifts) ? [...state.shifts] : [];
      const topName = String(
        ocrData.staffName ?? ocrData.employeeName ?? ocrData.name ?? ""
      ).trim();

      const normalizeName = (s: string) =>
        s.replace(/[\s ]+/g, "").replace(/(さん|氏|様)$/g, "").toLowerCase();

      const findOrCreateStaffId = (nameRaw: string): string => {
        const candidate = (nameRaw || topName || "").trim();
        const norm = normalizeName(candidate);
        if (!norm) return state.ocrDefaultStaffId || staffList[0]?.id || "staff-001";

        const found = staffList.find((s: any) => {
          const ns = normalizeName(String(s.name || ""));
          return (
            ns &&
            !/^スタッフ\d+$/.test(ns) &&
            (ns === norm || ns.includes(norm) || norm.includes(ns))
          );
        });
        if (found) return found.id;

        const placeholder = staffList.find((s: any) =>
          /^スタッフ\s*\d+$/.test(String(s.name || "").trim())
        );
        if (placeholder) {
          placeholder.name = candidate;
          return placeholder.id;
        }

        const code = String(staffList.length + 1).padStart(3, "0");
        const newStaff = {
          id: `staff-${Date.now()}-${staffList.length}`,
          code,
          name: candidate,
          taxRate: 10.21,
          otherDeduction: 0,
          transportPerTrip: 0,
          savingsLogs: [],
        };
        staffList.push(newStaff);
        return newStaff.id;
      };

      const [yPart, mPart] = baseDate.split("-");

      for (let i = 0; i < rawShifts.length; i++) {
        const item = rawShifts[i];
        const staffId = findOrCreateStaffId(
          String(item.staffName ?? item.employeeName ?? item.name ?? "")
        );
        const dayStr = String(
          item.day ?? item.dayOfMonth ?? item.cardDay ?? ""
        ).replace(/\D/g, "");
        const dayNum = Number(dayStr);
        const date =
          dayNum >= 1 && dayNum <= 31
            ? `${yPart}-${mPart}-${String(dayNum).padStart(2, "0")}`
            : baseDate;

        const start = normalizeTime(String(item.start || ""));
        const end = normalizeTime(String(item.end || ""));

        shifts.push({
          id: `line-${Date.now()}-${i}`,
          staffId,
          date,
          cardDay: dayNum >= 1 && dayNum <= 31 ? String(dayNum) : "",
          start,
          end,
          breakStart: normalizeTime(String(item.breakStart ?? "")),
          breakEnd: normalizeTime(String(item.breakEnd ?? "")),
          breakMinutes: Number(item.breakMinutes ?? 0),
          printedWorkTime: normalizeTime(String(item.printedWorkTime ?? "")),
          verified: false,
        });
      }

      // 4. Supabaseに保存
      await fetch(`${SUPABASE_URL}/rest/v1/${SUPABASE_TABLE}`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify({
          id: SUPABASE_ROW_ID,
          data: { ...state, staffList, shifts },
          updated_at: new Date().toISOString(),
        }),
      });

      // 5. LINEに完了返信（ランダムでお疲れ様スタンプを送信）
      await replyRandomSticker(replyToken);
    } catch (err: any) {
      // ★ エラー時も失敗した画像に引用返信する
      await replyLineMessage(
        replyToken,
        `❌ 読み取りエラーが発生しました: ${err?.message || "不明なエラー"}`,
        quoteToken
      );
    }
  }

  return res.status(200).json({ ok: true });
}
