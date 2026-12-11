import { getStore } from "@netlify/blobs";
import { sendWorksDM, worksConfigured } from "./lineworks.mts";

// Google API 共通処理（アクセストークン取得・通知メール送信）。
// 保存済みのリフレッシュトークン（googleAuth ストアの "gmail"）を使う。
// カレンダーを使うには、住まいるアプリの Google 連携をカレンダー権限つきでやり直す必要がある。

export const NOTIFY_TO = "smilehousing8@gmail.com";
// 「お客様予約」カレンダー（smilehousing8@gmail.com で共有されているカレンダー）
export const CUSTOMER_CALENDAR_ID =
  "e6267bdeb2588554b92706493bd7805585d8693153647800912b396fc8525dc5@group.calendar.google.com";
export const HOLIDAY_CALENDAR_ID = "ja.japanese#holiday@group.v.calendar.google.com";

export async function getAccessToken(): Promise<
  { ok: true; accessToken: string; scope: string } | { ok: false; error: string }
> {
  const clientId = Netlify.env.get("GOOGLE_CLIENT_ID");
  const clientSecret = Netlify.env.get("GOOGLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) return { ok: false, error: "server_not_configured" };
  const store = getStore("googleAuth");
  const data: any = await store.get("gmail", { type: "json", consistency: "strong" });
  if (!data || !data.refresh_token) return { ok: false, error: "google_not_connected" };
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: data.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const tokenData: any = await res.json();
  if (!res.ok || !tokenData.access_token) return { ok: false, error: "refresh_failed" };
  return { ok: true, accessToken: tokenData.access_token, scope: String(data.scope || "") };
}

function mimeHeader(text: string) {
  if (/^[\x00-\x7F]*$/.test(text)) return text;
  return "=?UTF-8?B?" + Buffer.from(text, "utf-8").toString("base64") + "?=";
}

export type SendResult = { ok: boolean; id?: string; threadId?: string };

// 指定した宛先へメールを送る（共有Gmail smilehousing8@gmail.com から。返信はそのGmailに届く）。
// 失敗しても例外は投げず ok:false を返す。subject の改行は取り除く（ヘッダーインジェクション対策）。
export async function sendMailTo(opts: { to: string; subject: string; body: string; fromName?: string }): Promise<SendResult> {
  try {
    const t = await getAccessToken();
    if (!t.ok) { await alertGoogleBroken((t as any).error).catch(() => false); return { ok: false }; }
    const subject = opts.subject.replace(/[\r\n]+/g, " ").trim();
    const lines = [
      ...(opts.fromName ? ["From: " + mimeHeader(opts.fromName) + " <" + NOTIFY_TO + ">"] : []),
      "To: " + opts.to,
      "Subject: " + mimeHeader(subject),
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(opts.body, "utf-8").toString("base64").replace(/(.{76})/g, "$1\r\n"),
    ];
    const raw = Buffer.from(lines.join("\r\n"), "utf-8")
      .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { Authorization: "Bearer " + t.accessToken, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
    });
    if (!res.ok) return { ok: false };
    const j: any = await res.json().catch(() => ({}));
    return { ok: true, id: j.id, threadId: j.threadId };
  } catch {
    return { ok: false };
  }
}

// スタッフへの通知メールを送る。失敗しても呼び出し元の処理は止めない（true/false を返すだけ）。
// あわせて、ともこ（朋子）の LINE WORKS にも同じ内容を送る（Gmail の連携が切れていても届くように）。
export async function sendNotifyMail(subject: string, body: string): Promise<boolean> {
  const mailOk = (await sendMailTo({ to: NOTIFY_TO, subject, body })).ok;
  const worksOk = await sendAdminWorks(subject + "\n\n" + body).catch(() => false);
  return mailOk || worksOk;
}

// ---- お客様からのお知らせ・連携切れの警告を届ける LINE WORKS の相手 ----
export const NOTIFY_WORKS_NAME = "朋子";
async function adminWorksId(): Promise<string> {
  try {
    const s: any = await getStore("staffData").get("settings/main", { type: "json" });
    const v = s && s.staffWorksIds && typeof s.staffWorksIds[NOTIFY_WORKS_NAME] === "string" ? s.staffWorksIds[NOTIFY_WORKS_NAME].trim() : "";
    return /^\S+$/.test(v) ? v : "";
  } catch { return ""; }
}
export async function sendAdminWorks(text: string): Promise<boolean> {
  if (!worksConfigured()) return false;
  const id = await adminWorksId();
  if (!id) { console.log("admin_works_no_id"); return false; }
  return await sendWorksDM(id, text + "\n\n（住まいるアプリからの自動通知です）");
}

// Google（Gmail・カレンダー）の連携が切れているとき、LINE WORKS へ警告する（20時間に1回まで）。
export async function alertGoogleBroken(reason: string): Promise<boolean> {
  if (reason !== "refresh_failed" && reason !== "google_not_connected") return false;
  const store = getStore("googleAuth");
  const last: any = await store.get("brokenAlert", { type: "json", consistency: "strong" }).catch(() => null);
  if (last && last.at && Date.now() - Date.parse(last.at) < 20 * 3600 * 1000) return false;
  await store.setJSON("brokenAlert", { at: new Date().toISOString(), reason });
  return await sendAdminWorks(
    "⚠【住まいるアプリ】Gmailの連携が切れています\n\n" +
    "お客様からのメッセージのお知らせメール・予約のカレンダー登録・Gmailの取り込みが止まっています。\n" +
    "住まいるアプリの「業者・設定」タブの「Gmailと連携する」で、連携し直してください。\n" +
    "（くり返し切れるときは、Google Cloud の「OAuth 同意画面」で「アプリを公開」（本番環境）にしてください）"
  );
}

// お客様宛メールの共通の差出人名・署名
export const CUSTOMER_MAIL_FROM_NAME = "住まいるハウジング";
export const CUSTOMER_MAIL_SIGNATURE = "\n――――――――――――\n住まいるハウジング\n（このメールにご返信いただければ、担当者に届きます）";
