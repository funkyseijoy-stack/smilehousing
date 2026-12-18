import type { Context, Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { requestLineNotify, recipientsOf, jstLabel, activePushIds, projectForSend, makeItem, cancelQueuedMessage } from "../lib/line-queue.mts";

// スタッフが「LINEでお知らせ」を押したとき、プロライン経由でお客様のLINEに
// 「おうちノートが更新されました。」を送る。
// 仕組み：プロラインで作った「おうちノート更新のお知らせ」シナリオの
// 「外部システム連携用タグ発動用URL」（https://autosns.jp/api/call-beacon/XXXX/[[uid]]）の
// [[uid]] を、案件に登録したお客様のプロラインID（uid）に置き換えて呼び出す。
// - 発動用URLは、業者・設定タブで入力し settings/main.prolineBeaconUrl に保存（リポジトリには書かない）。
// - 送る人のプロラインIDは、案件の「おうちノート連携」タブで入力し projects/<id>.prolineUids=[{uid,name}] に保存（複数可・全員に送る。以前の prolineUid も読む）。
// - 文面はプロライン側のシナリオで設定する（このプログラムでは文面を持たない）。
// - kind:"message" はスタッフがメッセージを送ったときの自動のお知らせ（文面は同じ「おうちノートが更新されました。」）。
// - 送る時間（2026年11月〜）：夜（20:00〜翌10:00）に頼まれた分は朝10:00に1回だけ、昼は同じお客様へ30分に1回まで
//   （netlify/lib/line-queue.mts、まとめた分は line-queue-flush.mts が送る）。予定に入れたときは {ok:true, queued:true, sendAt, sendAtLabel}。
// - プッシュ通知（2026年11月〜）：お客様が登録した端末にも同じ時に送る（netlify/lib/push.mts）。LINEの送る人が0人でも、
//   届く端末があれば送れる。行に pushSub が付いた人は、その端末に届く間はLINEを送らない。
// - スマホの通知の文（2026年11月〜）：body の text（メッセージの本文・ひとこと）・count（写真の枚数）から、何が更新されたかを出す
//   （line-queue.mts の pushPayload。まとめて送るときは全部をまとめた文）。LINEの文面は変わらない。
// - only（2026年11月27日〜）：送る人の行のプロラインIDの配列。その人だけに送る（LINEか、その行で選んだ通知の端末）。
// - timing（2026年12月18日〜）："now"＝今すぐ（夜・30分のまとめを使わない）／"at"＋sendAt（ISO）＝その時刻に送る。無ければ自動のまとめ。
// 認証は他の機能と同じ合言葉（X-Staff-Token）。
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Staff-Token",
};
// staff-auth.mts と同じ値にしてください。
const STAFF_PASSPHRASE = "sumairu2026";
const BEACON_PREFIX = "https://autosns.jp/api/call-beacon/";

function json(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export default async (req: Request, context: Context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (req.headers.get("x-staff-token") !== STAFF_PASSPHRASE) return json({ error: "unauthorized" }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
  const projectId = String(body.projectId || "");
  if (!projectId) return json({ error: "missing_fields" }, 400);

  // action:"cancel"＝送る予定のお知らせから、消したメッセージの分を外す（2026年12月18日〜）
  if (body.action === "cancel") {
    const r: any = await cancelQueuedMessage(projectId, String(body.msgId || ""), String(body.text || ""));
    return json({ ok: true, ...r, sendAtLabel: r.sendAt ? jstLabel(Date.parse(r.sendAt)) : "" });
  }
  const store = getStore("staffData");
  const project: any = await store.get(`projects/${projectId}`, { type: "json" });
  if (!project || project.deletedAt) return json({ error: "not_found" }, 404);
  // 送る人：prolineUids=[{uid,name,pushSub}]（以前の1人だけの prolineUid も読む）。プッシュ通知で届く人は除く
  const act = await activePushIds(projectId);
  const allUids = recipientsOf(project);
  if (allUids.some((u) => !/^[A-Za-z0-9_-]{1,64}$/.test(u))) return json({ ok: false, error: "bad_uid" }, 400);
  const uids = recipientsOf(await projectForSend({ ...project, id: projectId }), act);
  const settings: any = await store.get("settings/main", { type: "json" });
  const beaconRaw = String((settings && settings.prolineBeaconUrl) || "").trim();
  const beaconOk = !!beaconRaw && beaconRaw.startsWith(BEACON_PREFIX) && beaconRaw.includes("[[uid]]");
  const beacon = beaconOk ? beaconRaw : null;
  // pushOnly＝スマホの通知だけ（LINEは送らない）。通知が届く端末が無ければ何もしない
  const pushOnly = body.pushOnly === true;
  if (pushOnly && !act.size) return json({ ok: false, error: "no_push" }, 400);
  if (!act.size) {
    if (!uids.length) return json({ ok: false, error: "no_uid" }, 400);
    if (!beaconRaw) return json({ ok: false, error: "no_beacon" }, 400);
    if (!beaconOk) return json({ ok: false, error: "bad_beacon" }, 400);
  }

  // only＝この人たちだけに送る（送る人の行のプロラインID。「ご主人だけ」「奥様だけ」）。無ければ全員
  let only: string[] | null = null;
  if (Array.isArray(body.only) && body.only.length) {
    only = body.only.map((u: any) => String(u || "").trim()).filter((u: string) => allUids.includes(u));
    if (!only.length) return json({ ok: false, error: "no_uid" }, 400);
  }
  // timing：スタッフが選んだ送る時（"now"＝今すぐ／"at"＝sendAt の時刻）。無ければ自動のまとめ
  let timing = "";
  let at = 0;
  if (body.timing === "now") timing = "now";
  else if (body.timing === "at") {
    at = Date.parse(String(body.sendAt || ""));
    if (!at || at < Date.now() - 60 * 1000 || at > Date.now() + 31 * 24 * 60 * 60 * 1000) return json({ ok: false, error: "bad_time" }, 400);
    if (at <= Date.now()) timing = "now"; else timing = "at";
  }
  const r: any = await requestLineNotify({ projectId, kind: String(body.kind || "manual"), by: String(body.by || ""), beacon, item: makeItem(body), only, pushOnly, timing, at });
  if (r.queued) return json({ ok: true, queued: true, fixed: !!r.fixed, sendAt: r.sendAt, sendAtLabel: jstLabel(Date.parse(r.sendAt)), push: act.size, line: uids.length });
  if (!r.sent && !r.pushSent) return json({ ok: false, error: act.size ? "push_failed" : "proline_failed", failed: r.failed }, 502);
  return json({ ok: true, sent: r.sent, failed: r.failed, pushSent: r.pushSent, pushTotal: r.pushTotal, lineTo: r.lineTo || [], pushTo: r.pushTo || [] });
};

export const config: Config = {
  path: "/api/note-line-notify",
};
