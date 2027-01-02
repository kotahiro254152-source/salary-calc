import type { VercelRequest, VercelResponse } from "@vercel/node";
import crypto from "crypto";

const SUPABASE_URL = "https://qbfqdrzswwrinchdfpjv.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_MO4305NvX3dDm64CKLzs-A_M-t73n1k";
const INBOX_TABLE = "line_inbox";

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

const OTSUKARE_STICKERS = [
  { packageId: "446", stickerId: "1988" },
  { packageId: "446", stickerId: "1989" },
  { packageId: "446", stickerId: "1992" },
  { packageId: "446", stickerId: "1993" },
  { packageId: "446", stickerId: "1994" },
  { packageId: "789", stickerId: "10855" },
  { packageId: "789", stickerId: "10862" },
  { packageId: "11537", stickerId: "52002734" },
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

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(200).send("LINE Webhook is active.");
  }

  const rawBody = JSON.stringify(req.body || {});
  const signature = String(req.headers["x-line-signature"] || "");
  if (LINE_CHANNEL_SECRET && signature && !verifySignature(rawBody, signature)) {
    // 署名チェック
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
    const quoteToken = event.message?.quoteToken
      ? String(event.message.quoteToken)
      : undefined;

    try {
      const imageBase64 = await fetchLineImageBase64(messageId);
      const baseDate = todayString();

      const ocrRes = await fetch(ocrUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64,
          mimeType: "image/jpeg",
          baseDate,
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

        await replyLineMessage(replyToken, detailMsg, quoteToken);
        continue;
      }

      // ★ 衝突ゼロ：メインデータを上書きせず、line_inbox に1件ずつ追加するだけ
      const inboxId = `inbox-${messageId || Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 7)}`;

      const saveRes = await fetch(`${SUPABASE_URL}/rest/v1/${INBOX_TABLE}`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify({
          id: inboxId,
          payload: {
            baseDate,
            staffName: String(
              ocrData.staffName ?? ocrData.employeeName ?? ocrData.name ?? ""
            ).trim(),
            cardCode: String(ocrData.cardCode ?? "").replace(/\D/g, ""),
            cardHalf: String(ocrData.cardHalf ?? ""),
            shifts: rawShifts,
          },
          processed: false,
        }),
      });

      if (!saveRes.ok) {
        throw new Error(`受信箱保存エラー: HTTP ${saveRes.status}`);
      }

      await replyRandomSticker(replyToken);
    } catch (err: any) {
      await replyLineMessage(
        replyToken,
        `❌ 読み取りエラーが発生しました: ${err?.message || "不明なエラー"}`,
        quoteToken
      );
    }
  }

  return res.status(200).json({ ok: true });
}
