import { getStore } from "@netlify/blobs";
import { listSubs, isActive, sendPushToProject } from "./push.mts";
import { isDemoProject } from "./boaxel.mts";
import { waitingAsks } from "./ask-count.mts";

// お客様へのLINEのお知らせ（プロライン経由）を、時間帯でまとめて送る。
// - 夜（20:00〜翌10:00、日本時間）に頼まれた分は、朝10:00に1回だけ送る（同じお客様へ何人が何回頼んでも1回）。
// - 昼（10:00〜20:00）は、同じお客様へ前に送ってから30分たっていればすぐ送り、30分以内なら
//   「前回＋30分」に1回だけ送る（その間に頼まれた分はまとめる）。
// - たまった分は line-queue-flush.mts（5分おきの定期関数）が送る。
// - プッシュ通知（netlify/lib/push.mts、2026年11月〜）も同じ時に一緒に送る。送る人の行に pushSub（端末ID）が付いていて、
//   その端末に通知が届いたら、その人にはLINEを送らない（届かなかった・止まっている端末なら、その人にもLINEを送る）。
// 状態は "lineQueue" ストアの <案件ID> に {projectId,lastSentAt,lastSentBy,pending:{sendAt,firstAt,kinds,by}}。
export const NIGHT_START_MIN = 20 * 60; // 20:00
export const MORNING_MIN = 10 * 60;     // 10:00
export const GAP_MS = 30 * 60 * 1000;   // 30分
const BEACON_PREFIX = "https://autosns.jp/api/call-beacon/";
const JST = 9 * 60 * 60 * 1000;

export function jstMinutes(ms: number) {
  const d = new Date(ms + JST);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
// 次の朝10:00（日本時間）のUTCミリ秒
export function nextMorning(ms: number) {
  const d = new Date(ms + JST);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 10, 0, 0) - JST;
  if (t <= ms) t += 24 * 60 * 60 * 1000;
  return t;
}
export function isNight(ms: number) {
  const m = jstMinutes(ms);
  return m < MORNING_MIN || m >= NIGHT_START_MIN;
}
export function jstLabel(ms: number) {
  const d = new Date(ms + JST);
  const now = new Date(Date.now() + JST);
  const sameDay = d.getUTCDate() === now.getUTCDate() && d.getUTCMonth() === now.getUTCMonth();
  const tm = new Date(Date.now() + JST + 24 * 60 * 60 * 1000);
  const tomorrow = d.getUTCDate() === tm.getUTCDate() && d.getUTCMonth() === tm.getUTCMonth();
  const hm = d.getUTCHours() + ":" + String(d.getUTCMinutes()).padStart(2, "0");
  return (sameDay ? "" : tomorrow ? "明日" : (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + " ") + hm;
}

// LINEを送る人。activePush（届く端末のIDの集合）を渡すと、プッシュ通知で届く人（行の pushSub が届く端末）は外す
export function recipientsOf(project: any, activePush?: Set<string>): string[] {
  const rows: any[] = Array.isArray(project && project.prolineUids)
    ? project.prolineUids
    : (project && project.prolineUid ? [{ uid: project.prolineUid }] : []);
  const list: string[] = rows
    .filter((r: any) => !(activePush && r && r.pushSub && activePush.has(String(r.pushSub))))
    .map((r: any) => String((r && r.uid) || "").trim()).filter(Boolean);
  return Array.from(new Set(list)).slice(0, 10);
}
// 行に選んだ端末が止まっていても、同じ名前の届く端末があればそちらを選んだものとして扱う
// （同じ人が登録し直した・2台目を外したときに、LINEが勝手に復活しないように）
export function remapPushRows(project: any, subs: any[]) {
  if (!project || !Array.isArray(project.prolineUids)) return project;
  const byId: Record<string, any> = {};
  subs.forEach((x: any) => { byId[String(x.id)] = x; });
  const rows = project.prolineUids.map((r: any) => {
    if (!r || !r.pushSub) return r;
    const cur = byId[String(r.pushSub)];
    if (cur && isActive(cur)) return r;
    const nm = String((cur && cur.name) || "").trim();
    if (!nm) return r;
    const alt = subs.filter((x: any) => isActive(x) && String(x.name || "").trim() === nm)
      .sort((a: any, b: any) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
    return alt ? { ...r, pushSub: String(alt.id) } : r;
  });
  return { ...project, prolineUids: rows };
}
export async function projectForSend(project: any) {
  if (!project || !project.id) return project;
  return remapPushRows(project, await listSubs(project.id));
}
export async function activePushIds(projectId: string) {
  return new Set((await listSubs(projectId)).filter(isActive).map((x: any) => String(x.id)));
}
// 何が更新されたか（スマホの通知の文に使う。LINEはプロラインの決まった文面なので使わない）
// item = {kind:"message"|"photo"|"comment"|"manual", text?, count?, at}
export type NotifyItem = { kind: string; text?: string; count?: number; at?: string; msgId?: string };
export function makeItem(body: any): NotifyItem {
  const kind = String((body && body.kind) || "manual");
  const text = String((body && body.text) || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const count = Math.max(0, Math.min(99, parseInt((body && body.count) as any, 10) || 0));
  const msgId = String((body && body.msgId) || "").slice(0, 80);
  return msgId ? { kind, text, count, at: new Date().toISOString(), msgId } : { kind, text, count, at: new Date().toISOString() };
}
function cut(t: string, n: number) { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; }
// page＝お客様の端末のページ（note＝おうちノート／kiroku＝お打合せの記録ページ）
// asks＝お返事待ちの「ご確認・ご決定のお願い」の件数。「お知らせ」ボタンだけで送るとき（おうちノート）の文に使う
export function pushPayload(items: NotifyItem[], page: string, asks = 0) {
  const kiroku = page === "kiroku";
  const app = kiroku ? "お打合せの記録" : "おうちノート";
  // お打合せの記録ページにはアルバム（写真）が無いので、写真のお知らせは出さない
  const list = (items || []).filter((x) => x && !(kiroku && x.kind === "photo"));
  const last = (k: string) => [...list].reverse().find((x) => x.kind === k && x.text);
  const msgs = list.filter((x) => x.kind === "message" && x.text);
  const photos = list.filter((x) => x.kind === "photo");
  const cmt = last("comment");
  const parts: { title: string; body: string; line: string }[] = [];
  if (msgs.length) {
    const t = cut(msgs[msgs.length - 1].text || "", 60) + (msgs.length > 1 ? `（ほか${msgs.length - 1}件）` : "");
    parts.push({ title: "住まいるハウジングからメッセージ", body: t, line: "💬 メッセージ：" + t });
  }
  if (photos.length) {
    const n = photos.reduce((a, x) => a + (x.count || 0), 0);
    const c = last("photo");
    const t = (n ? `${n}枚の写真が届きました。` : "写真が届きました。") + (c ? cut(c.text || "", 40) : "");
    parts.push({ title: "新しい写真が届きました", body: t, line: "📷 " + t });
  }
  if (cmt) {
    const t = cut(cmt.text || "", 60);
    parts.push({ title: "スタッフからのひとこと", body: t, line: "📝 ひとこと：" + t });
  }
  if (!parts.length && asks > 0 && !kiroku) return { title: app, body: `ご確認のお願いが${asks}件あります。` };
  if (!parts.length) return { title: app, body: app + "が更新されました。" };
  if (parts.length === 1) return { title: parts[0].title, body: parts[0].body };
  return { title: app + "が更新されました", body: parts.map((x) => x.line).join("\n") };
}

// いま送る：LINE（プッシュ通知で届く人を除く）とプッシュ通知の両方
// only＝送る人の行のプロラインID（「ご主人だけ」「奥様だけ」）。無い／空なら全員（行に無い端末にも通知を送る）
// pushOnly＝スマホの通知だけ送り、LINEは送らない（スタッフのメッセージを、通知を登録したお客様へいつも届けるため）
export async function deliverNow(projectId: string, beacon: string | null, items: NotifyItem[] = [], only?: string[] | null, pushOnly?: boolean) {
  if (pushOnly) beacon = null;
  const store = getStore("staffData");
  let project: any = await store.get(`projects/${projectId}`, { type: "json", consistency: "strong" } as any);
  if (!project || project.deletedAt) return { sent: 0, failed: [] as string[], pushSent: 0, pushTotal: 0 };
  let onlySubs: Set<string> | undefined;
  if (only && only.length) {
    const want = new Set(only.map(String));
    const rows0: any[] = Array.isArray(project.prolineUids) ? project.prolineUids : (project.prolineUid ? [{ uid: project.prolineUid }] : []);
    const picked = rows0.filter((r: any) => r && want.has(String(r.uid)));
    project = { ...project, prolineUids: picked };
    delete project.prolineUid;
    const remap0 = remapPushRows(project, await listSubs(projectId));
    onlySubs = new Set((remap0.prolineUids || []).map((r: any) => String((r && r.pushSub) || "")).filter(Boolean));
  }
  // 先に通知を送り、届いた端末を選んでいる人にだけLINEを送らない（届かなかった人にはこの回もLINEを送る）
  const act = await activePushIds(projectId);
  let p = { sent: 0, total: 0 };
  let okIds = new Set<string>();
  if (act.size && !(onlySubs && !onlySubs.size)) {
    try {
      const manualOnly = !(items || []).some((x) => x && x.kind !== "manual");
      const asks = manualOnly && project.noteView !== "kiroku" ? await waitingAsks({ ...project, id: projectId }) : 0;
      const pr = await sendPushToProject(projectId, (page: string) => pushPayload(items, page, asks), onlySubs, project.noteView); p = { sent: pr.sent, total: pr.total }; okIds = pr.okIds; }
    catch (e) { console.error("push failed", e); }
  }
  const subsAfter = await listSubs(projectId);
  const remapped = remapPushRows(project, subsAfter);
  const uids = recipientsOf(remapped, okIds);
  const r = beacon && uids.length ? await sendBeacon(beacon, uids) : { sent: 0, failed: [] as string[] };
  // 誰に何で届けたか（画面に出す・ログに残す）
  const rows: any[] = Array.isArray(remapped && remapped.prolineUids) ? remapped.prolineUids : [];
  const nameOfUid = (u: string) => { const row = rows.find((x: any) => x && String(x.uid) === u); return (row && row.name) || u; };
  const lineTo = beacon ? uids.map(nameOfUid) : [];
  const pushTo = subsAfter.filter((x: any) => okIds.has(String(x.id))).map((x: any) => x.name || "名前なし");
  console.log("deliverNow", projectId, JSON.stringify({ rows: rows.map((x: any) => ({ uid: x && x.uid, pushSub: x && x.pushSub })), okIds: Array.from(okIds), lineTo: uids, only: only || null }));
  return { sent: r.sent, failed: r.failed, pushSent: p.sent, pushTotal: p.total, lineTo, pushTo };
}
export function checkBeacon(settings: any): string | null {
  const beacon = String((settings && settings.prolineBeaconUrl) || "").trim();
  if (!beacon || !beacon.startsWith(BEACON_PREFIX) || !beacon.includes("[[uid]]")) return null;
  return beacon;
}
export async function sendBeacon(beacon: string, uids: string[]) {
  const failed: string[] = [];
  for (const uid of uids) {
    try {
      const res = await fetch(beacon.replace("[[uid]]", encodeURIComponent(uid)), { method: "GET" });
      if (!res.ok) failed.push(uid);
    } catch { failed.push(uid); }
  }
  return { sent: uids.length - failed.length, failed };
}

// 頼まれたときに呼ぶ。すぐ送るか、まとめて送る予定に入れるかを決める。
// timing（2026年12月18日〜）：スタッフが送るときに選ぶ。"now"＝夜・30分の決まりに関係なく今すぐ（待っていた分も一緒に送る）／
// "at"＝at（UTCミリ秒）に送る（待っていた分も一緒にその時刻へ。夜でも朝へずらさない＝pending.fixed）。無いときは従来の自動のまとめ。
export async function requestLineNotify(opts: { projectId: string; kind: string; by: string; beacon: string | null; uids?: string[]; item?: NotifyItem; only?: string[] | null; pushOnly?: boolean; timing?: string; at?: number }) {
  const q = getStore("lineQueue");
  const now = Date.now();
  const cur: any = (await q.get(opts.projectId, { type: "json", consistency: "strong" } as any)) || { projectId: opts.projectId };
  const only = opts.only && opts.only.length ? opts.only.map(String) : null;
  const merge = (p: any, fresh = false) => {
    // 送る相手：新しく予定に入れるときはこの回の相手。すでに予定があれば合わせる（どちらかが全員なら全員）
    if (fresh) { if (only) p.only = only; else delete p.only; if (opts.pushOnly) p.pushOnly = true; else delete p.pushOnly; }
    else if (!opts.pushOnly) delete p.pushOnly; // LINEも送る頼みが入ったら、まとめた回はLINEも送る
    else if (!p.only || !only) delete p.only;
    else p.only = Array.from(new Set([...p.only, ...only]));
    p.kinds = Array.from(new Set([...(p.kinds || []), opts.kind || "manual"]));
    p.by = Array.from(new Set([...(p.by || []), opts.by || ""].filter(Boolean)));
    if (opts.item) p.items = [...(p.items || []), opts.item].slice(-20);
    return p;
  };
  if (opts.timing === "at" && opts.at) {
    if (cur.pending && cur.pending.sendAt) cur.pending = merge(cur.pending);
    else cur.pending = merge({ firstAt: new Date(now).toISOString() }, true);
    cur.pending.sendAt = new Date(opts.at).toISOString();
    cur.pending.fixed = true;
    await q.setJSON(opts.projectId, cur);
    return { queued: true, sendAt: cur.pending.sendAt, fixed: true };
  }
  // デモの案件（練習用）は試しやすいよう、夜・30分の間隔に関係なくいつもすぐ送る（たまっていた予定も消す）
  const proj: any = await getStore("staffData").get(`projects/${opts.projectId}`, { type: "json", consistency: "strong" } as any);
  if (isDemoProject(proj) || opts.timing === "now") {
    const pendOnly = cur.pending ? (cur.pending.only && only ? Array.from(new Set([...cur.pending.only, ...only])) : null) : only;
    const pendPushOnly = !!opts.pushOnly && !(cur.pending && !cur.pending.pushOnly);
    const r = await deliverNow(opts.projectId, opts.beacon, [...((cur.pending && cur.pending.items) || []), ...(opts.item ? [opts.item] : [])], pendOnly, pendPushOnly);
    delete cur.pending;
    cur.lastSentAt = new Date(now).toISOString();
    cur.lastSentBy = opts.by || "";
    await q.setJSON(opts.projectId, cur);
    return { queued: false, demo: isDemoProject(proj), now: opts.timing === "now", ...r };
  }
  if (cur.pending && cur.pending.sendAt) {
    cur.pending = merge(cur.pending);
    await q.setJSON(opts.projectId, cur);
    return { queued: true, sendAt: cur.pending.sendAt };
  }
  let sendAt = 0;
  if (isNight(now)) sendAt = nextMorning(now);
  else if (cur.lastSentAt && now - Date.parse(cur.lastSentAt) < GAP_MS) sendAt = Date.parse(cur.lastSentAt) + GAP_MS;
  if (sendAt && isNight(sendAt)) sendAt = nextMorning(sendAt);
  if (sendAt) {
    cur.pending = merge({ sendAt: new Date(sendAt).toISOString(), firstAt: new Date(now).toISOString() }, true);
    await q.setJSON(opts.projectId, cur);
    return { queued: true, sendAt: cur.pending.sendAt };
  }
  const r = await deliverNow(opts.projectId, opts.beacon, opts.item ? [opts.item] : [], only, !!opts.pushOnly);
  if (r.sent || r.pushSent) {
    cur.lastSentAt = new Date(now).toISOString();
    cur.lastSentBy = opts.by || "";
    await q.setJSON(opts.projectId, cur);
  }
  return { queued: false, ...r };
}

// 定期関数から呼ぶ。送る時刻が来た分を送る。
export async function flushLineQueue() {
  const q = getStore("lineQueue");
  const store = getStore("staffData");
  const now = Date.now();
  const { blobs } = await q.list();
  if (!blobs.length) return { sent: 0 };
  const settings: any = await store.get("settings/main", { type: "json" });
  const beacon = checkBeacon(settings);
  let sentCount = 0;
  for (const b of blobs) {
    const cur: any = await q.get(b.key, { type: "json", consistency: "strong" } as any);
    if (!cur || !cur.pending || !cur.pending.sendAt) continue;
    if (Date.parse(cur.pending.sendAt) > now) continue;
    // 昼に予約した分でも、送る時刻が夜（20時以降）にずれ込んだら、翌朝10時へ回す
    if (isNight(now) && !cur.pending.fixed) { cur.pending.sendAt = new Date(nextMorning(now)).toISOString(); await q.setJSON(b.key, cur); continue; }
    const r = await deliverNow(b.key, beacon, cur.pending.items || [], cur.pending.only || null, !!cur.pending.pushOnly);
    cur.lastSentAt = new Date(now).toISOString();
    cur.lastSentBy = (cur.pending.by || []).join("、");
    cur.lastResult = { sent: r.sent, failed: r.failed, pushSent: r.pushSent, pushTotal: r.pushTotal, kinds: cur.pending.kinds || [] };
    delete cur.pending;
    await q.setJSON(b.key, cur);
    sentCount += (r.sent || r.pushSent) ? 1 : 0;
  }
  return { sent: sentCount };
}

// 送る予定のお知らせから、消したメッセージの分を外す（2026年12月18日〜）。
// msgId が同じもの（無い以前の分は、メッセージの文が同じもの）を外し、予定に何も残らなければ予定ごと取り消す。
export async function cancelQueuedMessage(projectId: string, msgId: string, text: string) {
  const q = getStore("lineQueue");
  const cur: any = await q.get(projectId, { type: "json", consistency: "strong" } as any);
  if (!cur || !cur.pending || !cur.pending.sendAt) return { found: false, cancelled: false, remaining: 0 };
  const items: NotifyItem[] = cur.pending.items || [];
  const t = String(text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const keep = items.filter((x) => !((msgId && x.msgId === msgId) || (!x.msgId && x.kind === "message" && t && x.text === t)));
  const found = keep.length !== items.length;
  if (!found) return { found: false, cancelled: false, remaining: items.length, sendAt: cur.pending.sendAt };
  if (!keep.length) {
    delete cur.pending;
    await q.setJSON(projectId, cur);
    return { found: true, cancelled: true, remaining: 0 };
  }
  cur.pending.items = keep;
  cur.pending.kinds = Array.from(new Set(keep.map((x) => x.kind || "manual")));
  await q.setJSON(projectId, cur);
  return { found: true, cancelled: false, remaining: keep.length, sendAt: cur.pending.sendAt };
}
