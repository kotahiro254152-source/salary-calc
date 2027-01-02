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

      // ★ cardHalf は固定せず、カードから自動判定させる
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
      const cardCode = String(ocrData.cardCode ?? "").replace(/\D/g, "");
      const [yPart, mPart] = baseDate.split("-");

      const normalizeName = (s: string) =>
        s.replace(/[\s ]+/g, "").replace(/(さん|氏|様)$/g, "").toLowerCase();

      // ★ 1. カード番号で名寄せ
      let matchedStaffIdByCodeOrTime: string | null = null;
      if (cardCode) {
        const byCode = staffList.find(
          (s: any) =>
            !s.deleted &&
            String(s.code || "").replace(/\D/g, "") === cardCode
        );
        if (byCode) {
          matchedStaffIdByCodeOrTime = byCode.id;
        }
      }

      // ★ 2. 2日分以上の打刻時刻が完全一致するスタッフを探す（名前が揺れても同一人物と判定）
      if (!matchedStaffIdByCodeOrTime && rawShifts.length >= 2) {
        const matchCounts = new Map<string, number>();
        for (const item of rawShifts) {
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
          if (!start || !end) continue;

          for (const ex of shifts) {
            if (ex.date === date && ex.start === start && ex.end === end) {
              matchCounts.set(
                ex.staffId,
                (matchCounts.get(ex.staffId) || 0) + 1
              );
            }
          }
        }
        let bestId: string | null = null;
        let bestCount = 0;
        for (const [sid, cnt] of matchCounts.entries()) {
          if (cnt >= 2 && cnt > bestCount) {
            bestCount = cnt;
            bestId = sid;
          }
        }
        if (bestId) {
          matchedStaffIdByCodeOrTime = bestId;
        }
      }

      const findOrCreateStaffId = (nameRaw: string): string => {
        if (matchedStaffIdByCodeOrTime) return matchedStaffIdByCodeOrTime;

        const candidate = (nameRaw || topName || "").trim();
        const norm = normalizeName(candidate);
        if (!norm) return state.ocrDefaultStaffId || staffList[0]?.id || "staff-001";

        const found = staffList.find((s: any) => {
          if (s.deleted) return false;
          const ns = normalizeName(String(s.name || ""));
          return (
            ns &&
            !/^スタッフ\d+$/.test(ns) &&
            (ns === norm || ns.includes(norm) || norm.includes(ns))
          );
        });
        if (found) return found.id;

        const placeholder = staffList.find(
          (s: any) => !s.deleted && /^スタッフ\s*\d+$/.test(String(s.name || "").trim())
        );
        if (placeholder) {
          placeholder.name = candidate;
          if (cardCode) placeholder.code = cardCode;
          return placeholder.id;
        }

        const code = cardCode || String(staffList.length + 1).padStart(3, "0");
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
