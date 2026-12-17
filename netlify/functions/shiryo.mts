import type { Context, Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { sendNotifyMail, sendMailTo, CUSTOMER_MAIL_FROM_NAME, CUSTOMER_MAIL_SIGNATURE } from "../lib/google.mts";

// 資料請求（/shiryo/）。ログイン不要で誰でも使えるページ用。
// 資料の一覧は「業者・設定」タブの「📮 資料請求ページ」で編集（settings/main.shiryo={on,intro,items:[{id,name,desc,mail,pdfUrl,pdfName,other}]}）。
// 設定が無いときの最初の資料は SHIRYO_DEFAULTS（住まいるアプリ public/app/index.html の SHIRYO_DEFAULTS と同じ内容）。
// 送られたら：社内タスク（担当者なし＝「👤 割り振り待ち」、作成者「資料請求ページ」、fromShiryo）→ お客様へ確認メール（PDFのリンク付き）→ スタッフへ通知（メール＋LINE WORKS）。
// 誰でも叩けるため、入力チェック・ハニーポット・24時間の上限（全体30件・同じメール3件）を入れている（記録は shiryoLog ストア）。

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
function json(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export const SHIRYO_DEFAULTS = [
  { id: "asolie", name: "ASOLIE（アソリエ）カタログ", desc: "ASOLIEの家づくりがわかるカタログです。", mail: true, pdfUrl: "", pdfName: "", other: false },
  { id: "jirei", name: "施工事例集", desc: "住まいるハウジングが建てたお家の写真集です。", mail: true, pdfUrl: "", pdfName: "", other: false },
  { id: "other", name: "その他の資料", desc: "ご希望の資料を、下の欄にお書きください。", mail: true, pdfUrl: "", pdfName: "", other: true },
];
const MAX_PER_DAY = 30;
const MAX_PER_EMAIL = 3;

const toHalf = (s: string) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[ー－―‐]/g, "-");
const digits = (s: string) => toHalf(s).replace(/\D/g, "");
const clean = (v: any, max: number) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const cleanMulti = (v: any, max: number) => String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);

function configOf(s: any) {
  const c = (s && s.shiryo) || null;
  const items = (c && Array.isArray(c.items) && c.items.length ? c.items : SHIRYO_DEFAULTS)
    .filter((x: any) => x && x.id && String(x.name || "").trim())
    .map((x: any) => ({
      id: String(x.id), name: String(x.name).trim(), desc: String(x.desc || "").trim(),
      mail: x.mail !== false, pdfUrl: String(x.pdfUrl || "").trim(), pdfName: String(x.pdfName || "").trim(), other: !!x.other,
    }))
    .filter((x: any) => x.mail || x.pdfUrl || x.other);
  return { on: !c || c.on !== false, intro: c && typeof c.intro === "string" ? c.intro : "", items };
}
function absUrl(u: string, origin: string) {
  if (!u) return "";
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith("/")) return origin + u;
  return "";
}

export default async (req: Request, context: Context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const origin = new URL(req.url).origin;
  const store = getStore("staffData");
  const settings: any = await store.get("settings/main", { type: "json", consistency: "strong" } as any).catch(() => null);
  const cfg = configOf(settings);

  if (req.method === "GET") {
    if (!cfg.on || !cfg.items.length) return json({ on: false });
    return json({
      on: true, intro: cfg.intro,
      items: cfg.items.map((x) => ({ id: x.id, name: x.name, desc: x.desc, canMail: x.mail || x.other, canPdf: !!absUrl(x.pdfUrl, origin), other: x.other })),
    });
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
  if (body.action !== "request") return json({ error: "unknown_action" }, 400);
  if (clean(body.website, 100)) return json({ ok: true, pdfs: [] }); // ハニーポット
  if (!cfg.on || !cfg.items.length) return json({ error: "closed" }, 403);

  const name = clean(body.name, 50);
  const kana = clean(body.kana, 50);
  const email = clean(body.email, 100).toLowerCase();
  const phone = toHalf(clean(body.phone, 20));
  const zip = toHalf(clean(body.zip, 10));
  const address = clean(body.address, 150);
  const otherText = cleanMulti(body.other, 300);
  const note = cleanMulti(body.note, 500);
  if (!name) return json({ error: "name_required" }, 400);
  if (!email) return json({ error: "email_required" }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "invalid_email" }, 400);
  if (phone) { const d = digits(phone); if (d.length < 10 || d.length > 11 || !/^[0-9()\-\s+]+$/.test(phone)) return json({ error: "invalid_phone" }, 400); }

  // 選んだ資料と受け取り方（郵送／PDF）
  const picks: any[] = [];
  const seen: any = {};
  (Array.isArray(body.items) ? body.items : []).slice(0, 20).forEach((p: any) => {
    const it = cfg.items.find((x) => x.id === String(p && p.id));
    if (!it || seen[it.id]) return;
    const pdf = absUrl(it.pdfUrl, origin);
    let how = p.how === "pdf" ? "pdf" : "mail";
    if (how === "pdf" && !pdf) how = "mail";
    if (how === "mail" && !(it.mail || it.other)) { if (pdf) how = "pdf"; else return; }
    seen[it.id] = 1;
    picks.push({ id: it.id, name: it.name, how, pdfUrl: how === "pdf" ? pdf : "", pdfName: it.pdfName || it.name, other: it.other });
  });
  if (!picks.length) return json({ error: "no_items" }, 400);
  if (picks.some((p) => p.other) && !otherText) return json({ error: "other_required" }, 400);
  const needMail = picks.some((p) => p.how === "mail");
  if (needMail && !address) return json({ error: "address_required" }, 400);

  // いたずら・連打対策
  const log = getStore("shiryoLog");
  try {
    const { blobs } = await log.list({ prefix: "r/" });
    const since = Date.now() - 24 * 3600 * 1000;
    const recent = (await Promise.all(blobs.map((b: any) => log.get(b.key, { type: "json" }).catch(() => null)))).filter((x: any) => x && Date.parse(x.at || "") > since);
    if (recent.length >= MAX_PER_DAY) return json({ error: "too_many" }, 429);
    if (recent.filter((x: any) => x.email === email).length >= MAX_PER_EMAIL) return json({ error: "too_many_email" }, 429);
  } catch {}

  const now = new Date().toISOString();
  const rid = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  await log.setJSON("r/" + rid, { at: now, email }).catch(() => {});

  const howLabel = (p: any) => (p.how === "pdf" ? "PDF" : "郵送");
  const itemsLine = picks.map((p) => p.name + "（" + howLabel(p) + "）").join("、");
  const contactLines =
    `お名前：${name}${kana ? "（" + kana + "）" : ""}\nメール：${email}\n電話：${phone || "（未入力）"}\n` +
    (address || zip ? `ご住所：${zip ? "〒" + zip + " " : ""}${address}\n` : "");
  const content = `【資料請求】${name}様：${itemsLine}\n` + contactLines +
    (otherText ? `ご希望の資料：${otherText}\n` : "") + (note ? `ひとこと：${note}\n` : "") +
    (needMail ? "→ 郵送の分を発送してください" : "→ PDFだけのご請求です（確認メールでリンクを送りました）");

  // お客様への確認メール
  const pdfs = picks.filter((p) => p.how === "pdf");
  const mails = picks.filter((p) => p.how === "mail");
  const mailBody =
    `${name}様\n\n` +
    `このたびは、住まいるハウジングの資料をご請求いただき、ありがとうございます。\n下記の内容で承りました。\n\n` +
    `■ ご請求の資料\n` + picks.map((p) => "・" + p.name + "（" + howLabel(p) + "）").join("\n") + "\n" +
    (otherText ? `ご希望の資料：${otherText}\n` : "") +
    (pdfs.length ? `\n■ PDFでご覧いただける資料\n` + pdfs.map((p) => `・${p.name}\n  ${p.pdfUrl}`).join("\n") + "\n" : "") +
    (mails.length ? `\n■ 郵送でお送りする資料\n${zip ? "〒" + zip + " " : ""}${address}\n${name}様あてに、数日以内に発送いたします。\n` : "") +
    `\n施工事例の写真は、こちらからもご覧いただけます。\n${origin}/gallery/\n` +
    `\nショールーム見学・おうち相談のご予約は、こちらから承っております。\n${origin}/yoyaku/\n` +
    `\nご不明な点がございましたら、このメールにご返信ください。\n※数分たっても届かない場合は、迷惑メールフォルダもご確認ください。\n` +
    CUSTOMER_MAIL_SIGNATURE;
  const sent = await sendMailTo({ to: email, subject: "【住まいるハウジング】資料のご請求を承りました", body: mailBody, fromName: CUSTOMER_MAIL_FROM_NAME });

  // 社内タスク（担当者なし＝割り振り待ち）
  const taskId = "task_shr_" + rid;
  const task = {
    id: taskId, projectId: "", dept: "新築", content,
    assignee: "", instructor: "", creator: "資料請求ページ",
    hasDeadline: false, deadline: "", requestTo: "", requestMethod: "",
    attachmentAssetIds: [], attachments: [], private: false, reflected: false, reflectedAt: null,
    status: "未着手",
    fromShiryo: { name, kana, email, phone, zip, address, items: picks.map((p) => ({ id: p.id, name: p.name, how: p.how })), other: otherText, note, needMail, confirmMail: sent.ok, at: now },
    createdAt: now, updatedAt: now,
  };
  await store.setJSON(`tasks/${taskId}`, task);

  await sendNotifyMail(
    `【資料請求】${name}様から資料のご請求が届きました`,
    `資料請求ページから、資料のご請求が届きました。\n\n■ 資料\n${picks.map((p) => "・" + p.name + "（" + howLabel(p) + "）").join("\n")}\n` +
      (otherText ? `ご希望の資料：${otherText}\n` : "") + `\n${contactLines}` + (note ? `ひとこと：${note}\n` : "") +
      `\n${needMail ? "郵送の分の発送をお願いします。" : "PDFだけのご請求です。"}\n` +
      `お客様への確認メール：${sent.ok ? "送信しました" + (pdfs.length ? "（PDFのリンク付き）" : "") : "送信できませんでした（お客様へご連絡ください）"}\n` +
      `住まいるアプリのホームのタスク（割り振り待ち）に入っています。`
  );

  return json({ ok: true, pdfs: pdfs.map((p) => ({ name: p.name, url: p.pdfUrl })), needMail, confirmMail: sent.ok });
};

export const config: Config = { path: "/api/shiryo" };
