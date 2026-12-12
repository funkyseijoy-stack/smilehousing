import type { Context, Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import webpush from "web-push";
import { sendNotifyMail } from "../lib/google.mts";
import { getVapid, subIdOf, listSubs, listAllSubs, publicSub, saveSub, isActive, sendPushToProject, PUSH_MAX_PER_PROJECT } from "../lib/push.mts";

// お客様のスマホへのプッシュ通知の登録（/api/push、2026年11月〜）。送るのは netlify/lib/line-queue.mts（LINEのお知らせと同じ時）。
// お客様（おうちノート /note/・お打合せの記録ページ /kiroku/、案件ID p と noteToken か earlyToken t で確認）：
//   GET ?p&t → {publicKey}／POST {action:"subscribe", sub, name, page, url}／{action:"unsubscribe", endpoint}／{action:"status", endpoint}
// スタッフ（X-Staff-Token に合言葉）：GET → {subs:[…]}（全案件、鍵は返さない）
//   POST {action:"rename"|"remove"|"test", projectId, id, name}
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Staff-Token",
};
// staff-auth.mts と同じ値にしてください。
const STAFF_PASSPHRASE = "sumairu2026";

function json(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function cleanName(s: any) { return String(s || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 30); }
function normNm(s: any) { return String(s || "").replace(/[\s　]/g, "").replace(/(様|さま|さん)$/, ""); }

// 通知を登録した端末を、LINEの送る人の行（prolineUids）に自動で結び付ける（その人にはLINEを送らず通知だけになる）。
// どの行の人か分かるときだけ：名前が同じ・どちらかがもう一方を含む・名字（先頭2文字）が同じ行が1つだけ、
// または送る人がまだ通知と結び付いていない1人だけのとき。分からなければ何もしない（スタッフが手で選ぶ）。
async function autoLinkRow(projectId: string, subId: string, name: string, activeIds: Set<string>) {
  const st = getStore("staffData");
  const proj: any = await st.get(`projects/${projectId}`, { type: "json", consistency: "strong" } as any);
  if (!proj || !Array.isArray(proj.prolineUids) || !proj.prolineUids.length) return null;
  const rows: any[] = proj.prolineUids;
  if (rows.some((r: any) => r && String(r.pushSub || "") === subId)) return null; // すでに結び付いている
  const free = rows.filter((r: any) => r && r.uid && !(r.pushSub && activeIds.has(String(r.pushSub))));
  if (!free.length) return null;
  const nm = normNm(name);
  let pick: any = null;
  if (nm) {
    const hit = free.filter((r: any) => { const rn = normNm(r.name); return rn && (rn === nm || rn.includes(nm) || nm.includes(rn)); });
    if (hit.length === 1) pick = hit[0];
    else if (!hit.length && nm.length >= 2) {
      const sur = free.filter((r: any) => { const rn = normNm(r.name); return rn.length >= 2 && rn.slice(0, 2) === nm.slice(0, 2); });
      if (sur.length === 1) pick = sur[0];
    }
  }
  if (!pick && rows.length === 1 && free.length === 1) pick = free[0];
  if (!pick) return null;
  pick.pushSub = subId;
  pick.pushAuto = new Date().toISOString();
  proj.updatedAt = new Date().toISOString();
  await st.setJSON(`projects/${projectId}`, proj);
  return pick.name || pick.uid;
}

// 新しく通知を登録してくれたお客様へ、お礼のメッセージを自動で送る（メッセージ欄に残し、その端末に通知も送る）
async function sendWelcome(projectId: string, sub: any, pageName: string) {
  const now = new Date().toISOString();
  const id = "msg_pw_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const text = (sub.name ? sub.name + "様\n" : "") +
    "通知の登録ありがとうございます。\nこれから" + pageName + "が更新されたときや、スタッフからメッセージをお送りしたときに、このスマホにお知らせが届きます。\n住まいるハウジング";
  await getStore("staffData").setJSON(`messages/${id}`, { id, projectId, content: text, sender: "住まいるハウジング", fromCustomer: false, autoWelcome: true, createdAt: now, updatedAt: now });
  await sendPushToProject(projectId, { title: "住まいるハウジングからメッセージ", body: "通知の登録ありがとうございます。更新があると、ここにお知らせが届きます。" }, new Set([String(sub.id)]));
}

export default async (req: Request, context: Context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  const url = new URL(req.url);
  const staff = req.headers.get("x-staff-token") === STAFF_PASSPHRASE;
  let body: any = null;
  if (req.method === "POST") { try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); } }
  else if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);

  // ---- スタッフ ----
  if (staff && !(body && body.p) && !url.searchParams.get("p")) {
    if (req.method === "GET") {
      const subs = (await listAllSubs()).map(publicSub);
      return json({ ok: true, subs });
    }
    const pid = String(body.projectId || ""), id = String(body.id || "");
    if (!pid || !id || pid.includes("/") || id.includes("/")) return json({ error: "missing_fields" }, 400);
    const s = getStore("pushSubs");
    const doc: any = await s.get(`${pid}/${id}`, { type: "json", consistency: "strong" } as any);
    if (!doc) return json({ error: "not_found" }, 404);
    if (body.action === "rename") { doc.name = cleanName(body.name); await saveSub(doc); return json({ ok: true, sub: publicSub(doc) }); }
    if (body.action === "remove") { doc.disabledAt = new Date().toISOString(); doc.disabledWhy = "staff"; await saveSub(doc); return json({ ok: true, sub: publicSub(doc) }); }
    if (body.action === "test") {
      if (!isActive(doc)) return json({ ok: false, error: "inactive" }, 400);
      const v = await getVapid();
      webpush.setVapidDetails("https://sprightly-pegasus-9b65a7.netlify.app/", v.publicKey, v.privateKey);
      try {
        await webpush.sendNotification(doc.sub, JSON.stringify({ title: doc.page === "kiroku" ? "お打合せの記録" : "おうちノート", body: "通知のテストです。届いていれば設定は完了です。", url: doc.url || "/" }), { TTL: 3600 } as any);
        doc.lastOkAt = new Date().toISOString(); doc.failCount = 0; await saveSub(doc);
        return json({ ok: true });
      } catch (e: any) {
        const code = e && e.statusCode;
        if (code === 404 || code === 410) { doc.disabledAt = new Date().toISOString(); doc.disabledWhy = "gone"; await saveSub(doc); }
        return json({ ok: false, error: code === 404 || code === 410 ? "gone" : "send_failed" }, 502);
      }
    }
    return json({ error: "unknown_action" }, 400);
  }

  // ---- お客様 ----
  const projectId = String((body ? body.p : url.searchParams.get("p")) || "");
  const token = String((body ? body.t : url.searchParams.get("t")) || "");
  if (!projectId || !token || projectId.includes("/")) return json({ error: "missing_link" }, 400);
  const project: any = await getStore("staffData").get(`projects/${projectId}`, { type: "json" });
  if (!project || project.deletedAt || !((project.noteToken && project.noteToken === token) || (project.earlyToken && project.earlyToken === token))) {
    return json({ error: "invalid_link" }, 403);
  }
  if (req.method === "GET") {
    const v = await getVapid();
    return json({ ok: true, publicKey: v.publicKey });
  }
  const endpoint = String((body.sub && body.sub.endpoint) || body.endpoint || "");
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000) return json({ error: "bad_endpoint" }, 400);
  const id = subIdOf(endpoint);
  const s = getStore("pushSubs");
  const key = `${projectId}/${id}`;
  const cur: any = await s.get(key, { type: "json", consistency: "strong" } as any);
  if (body.action === "status") {
    return json({ ok: true, registered: isActive(cur), name: cur ? cur.name || "" : "" });
  }
  if (body.action === "unsubscribe") {
    if (cur && !cur.disabledAt) { cur.disabledAt = new Date().toISOString(); cur.disabledWhy = "customer"; await saveSub(cur); }
    return json({ ok: true });
  }
  if (body.action !== "subscribe") return json({ error: "unknown_action" }, 400);
  const keys = body.sub && body.sub.keys;
  if (!keys || typeof keys.p256dh !== "string" || typeof keys.auth !== "string" || keys.p256dh.length > 200 || keys.auth.length > 100) return json({ error: "bad_keys" }, 400);
  const page = body.page === "kiroku" ? "kiroku" : "note";
  if (!cur || !isActive(cur)) {
    const active = (await listSubs(projectId)).filter(isActive);
    if (active.length >= PUSH_MAX_PER_PROJECT) return json({ error: "limit_reached" }, 429);
  }
  const now = new Date().toISOString();
  const doc: any = {
    ...(cur || {}),
    id, projectId, page,
    name: cleanName(body.name) || (cur && cur.name) || "",
    url: `/${page}/?p=${encodeURIComponent(projectId)}&t=${encodeURIComponent(token)}`,
    sub: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
    ua: String(req.headers.get("user-agent") || "").slice(0, 200),
    createdAt: (cur && cur.createdAt) || now, updatedAt: now, failCount: 0,
  };
  delete doc.disabledAt; delete doc.disabledWhy;
  await saveSub(doc);
  // 新しい端末の登録だけ、スタッフへメールで知らせる（登録し直しは知らせない。失敗しても登録は止めない）
  if (!cur) {
    try {
      const who = String(project.name || project.customer || projectId);
      const ua = doc.ua;
      const dev = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "その他の端末";
      const pageName = page === "kiroku" ? "お打合せの記録ページ" : "おうちノート";
      const actives = (await listSubs(projectId)).filter(isActive);
      const total = actives.length;
      let linked: string | null = null;
      const hasLineRows = Array.isArray(project.prolineUids) && project.prolineUids.some((r: any) => r && r.uid);
      try { linked = await autoLinkRow(projectId, String(doc.id), doc.name || "", new Set(actives.map((x: any) => String(x.id)))); } catch (e) { console.log("auto link failed", e); }
      try { await sendWelcome(projectId, doc, pageName); } catch (e) { console.log("welcome failed", e); }
      const jst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 16);
      await sendNotifyMail(
        `【通知の登録】${who}`,
        `${/様$/.test(who) ? who : who + "様"}が、スマホの通知を受け取る登録をしました。\n\n` +
        `お名前：${doc.name || "（未入力）"}\n端末：${dev}\nページ：${pageName}\n日時：${jst}\n` +
        `この案件で通知が届く端末：${total}台\n\n` +
        (!hasLineRows
          ? `このお客様はLINEの登録が無いので、更新やスタッフのメッセージは、このスマホに通知で届きます。`
          : linked
          ? `LINEの送る人「${linked}」を自動で「🔔 通知で届く」にしました（この方にはLINEは送らず、通知だけになります）。違っていたら、住まいるアプリの案件の「おうちノート連携」タブ「📣 お客様へのお知らせ」で直してください。`
          : `住まいるアプリの案件の「おうちノート連携」タブ「📣 お客様へのお知らせ」で、この方を「🔔 通知で届く」にすると、LINEは送らず通知だけになります（どの方か自動では分からなかったため、そのままにしています）。`) +
        `\nお客様には、登録のお礼のメッセージを自動で送りました。`
      );
    } catch (e) { console.log("push notify mail failed", e); }
  }
  return json({ ok: true, id, name: doc.name });
};

export const config: Config = {
  path: "/api/push",
};
