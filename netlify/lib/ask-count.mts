// おうちノートのホームの「🙋 ご確認・ご決定のお願い」が、いまお返事待ちで何件あるかを数える（スマホの通知の文に使う）。
// 数え方は public/note/index.html の requestRowHtml（askItems・askDup・consItems・chgDone・dropTwinNotes・追加見積り）と**同じ内容**。
// 画面側の条件を変えるときは、ここも直すこと。📌 お知らせ（お返事のいらないもの）は数えない。
const SITE = "https://sprightly-pegasus-9b65a7.netlify.app";

function catAll(c: any): any[] {
  let a = (c.items || []).concat(c.roomMisc || []);
  (c.rooms || []).forEach((r: any) => { a = a.concat(r.items || []); });
  return a;
}
function amountNum(v: any): number | null {
  let t = String(v || "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248)).replace(/[,，\s円¥￥]/g, "");
  const neg = /^[-−－ー‐▲△]/.test(t);
  if (neg) t = t.replace(/^[-−－ー‐▲△]+/, "").replace(/^[¥￥]/, "");
  const m = t.match(/^(\d+(?:\.\d+)?)(万)?/);
  if (!m) return null;
  const n = Math.round(parseFloat(m[1]) * (m[2] ? 10000 : 1));
  return neg ? -n : n;
}
// 返事待ちの（金額入り・減額でない）追加見積りか
function estWaiting(x: any) {
  const pend = x.estimateState ? x.estimateState === "金額確認中" : !String(x.amount || "").trim();
  const n = amountNum(x.amount);
  return !pend && !!x.id && !(n != null && n < 0) && (x.customerResponse || "未回答") === "未回答";
}
function chgLabel(c: any, x: any) {
  const kind = x.type === "note" ? "打合せ記録" : (x.type === "planboard" || (x.isQuote && x.quoteType !== "定価") ? "プランボード" : (x.isQuote ? "お見積り" : "写真・資料"));
  const t = Date.parse(x.at || x.date || "");
  const d = new Date(t + 9 * 3600000); // 画面はお客様の端末（日本時間）の日付
  return (c ? c.name + "・" : "") + kind + (isNaN(t) ? "" : `（${d.getUTCMonth() + 1}/${d.getUTCDate()}）`);
}

export function countAsks(j: any): number {
  const messages: any[] = j.messages || [];
  const cats: any[] = j.categories || [];
  const time = (v: any) => Date.parse(v || "") || 0;

  // 同じ内容の打合せ記録が2件あるときは1件だけ（dropTwinNotes）
  const norm = (v: any) => String(v || "").replace(/\s+/g, "");
  const thread: any = {}, groups: any = {}, decided: any = {}, drop: any = {};
  messages.forEach((m) => { if (/^[nl]:(.+)$/.test(m.chgKey || "")) thread[m.chgKey] = 1; });
  cats.forEach((c) => catAll(c).forEach((x) => {
    if (x.type !== "note" || !x.id || x.partial) return;
    if (x.cardStatus === "決定") decided[x.id] = 1;
    if (thread[x.key]) thread[x.id] = 1;
    if (x.lineCard) return;
    const body = norm(x.talk) + "|" + norm(x.decided) + "|" + norm(x.open);
    if (body.length < 12) return;
    let fs = x.files || [];
    (x.lines || []).forEach((l: any) => { fs = fs.concat(l.files || []); });
    const sig = [x.date, body, norm(x.message), x.estId || "", fs.map((f: any) => norm(f.name) || f.url).sort().join("/")].join("#");
    (groups[sig] = groups[sig] || []).push(x);
  }));
  Object.values(groups).forEach((g: any) => {
    if (g.length < 2) return;
    g.sort((a: any, b: any) => (decided[b.id] ? 1 : 0) - (decided[a.id] ? 1 : 0) || String(b.upd || b.at || "").localeCompare(String(a.upd || a.at || "")));
    g.slice(1).forEach((x: any) => { if (x.id !== g[0].id && !thread[x.id]) drop[x.id] = 1; });
  });
  const items = (c: any) => catAll(c).filter((x) => !(x.type === "note" && drop[x.id]));

  // 変更のご依頼を送ったカードか（chgDone）
  const chgDone = (c: any, x: any) => {
    if (!x.key) return false;
    const lab = "【変更のご依頼】" + chgLabel(c, x), tail = chgLabel(null, x), at = time(x.at || x.date);
    return messages.some((m) => {
      if (!m.fromCustomer || time(m.createdAt) < at) return false;
      if (m.chgKey) return m.chgKey === x.key;
      const first = String(m.content || "").split("\n")[0];
      if (first.indexOf(lab) === 0) return true;
      if (first.indexOf("【変更のご依頼】") !== 0 || first.slice(-tail.length) !== tail) return false;
      const names = [c.name, x.label];
      (c.rooms || []).forEach((r: any) => { if ((r.items || []).indexOf(x) >= 0) names.push(r.name); });
      return names.some((n) => n && first.indexOf(n) >= 0);
    });
  };
  // 記録全体と行の両方に決定ボタンがあるときは1つに（askDup）
  const askDup = (c: any, x: any) => {
    if (x.type !== "note" || !x.id) return false;
    const same = items(c).filter((y) => y.type === "note" && y.id === x.id && y.showDecide);
    const whole = same.find((y) => !y.lineCard && !y.partial), lines = same.filter((y) => y.lineCard);
    if (!whole || !lines.length) return false;
    const urls: any = {};
    lines.forEach((l) => (l.files || []).forEach((f: any) => { urls[f.url] = 1; }));
    const useWhole = (whole.files || []).some((f: any) => !urls[f.url]);
    if (!x.lineCard) return !useWhole;
    return useWhole || (whole.cardStatus || "検討中") !== "検討中" || chgDone(c, whole);
  };

  let n = (j.confirms || []).length;
  const asked: any = {}, estShown: any = {}, seenKey: any = {};
  const ests: any[] = j.estimates || [];
  cats.forEach((c) => {
    items(c).forEach((x) => {
      if (x.key && !x.partial && !seenKey[x.key]) { seenKey[x.key] = 1; if (x.showDecide) asked[x.key] = 1; }
      if (!x.showDecide || x.homeHide || (x.cardStatus || "検討中") !== "検討中" || chgDone(c, x) || askDup(c, x)) return;
      n++;
      // 金額と決定ボタンがこのカードの中に出る追加見積りは、別に数えない（comboEstOf）
      if (x.type === "note" && !x.partial && x.estId) {
        const e = ests.find((v) => v.id === x.estId);
        if (e && estWaiting(e)) estShown[e.id] = 1;
      }
    });
  });
  // 💭 ご検討いただきたいこと（consItems）
  const seen: any = {};
  (j.notes || []).filter((x: any) => !drop[x.id]).sort((a: any, b: any) => String(b.date || "").localeCompare(String(a.date || ""))).forEach((x: any) => {
    if (x.homeHide || asked["n:" + x.id]) return;
    String(x.open || "").split("\n").map((t) => t.trim()).filter(Boolean).forEach((t) => {
      if (seen[t]) return;
      seen[t] = 1;
      if (messages.some((m) => m.fromCustomer && String(m.content || "").indexOf("【決めました】「" + t + "」") === 0 && time(m.createdAt) >= time(x.createdAt))) return;
      if ((x.lines || []).some((l: any) => l.t === t && l.key && asked[l.key])) return;
      n++;
    });
  });
  ests.forEach((x) => { if (estWaiting(x) && !estShown[x.id]) n++; });
  return n;
}

// お客様の画面と同じデータ（/api/note-data）を読んで数える。読めないときは 0（通知はふつうの文で送る）
export async function waitingAsks(project: any): Promise<number> {
  if (!project || !project.id || !project.noteToken) return 0;
  try {
    const res = await fetch(`${SITE}/api/note-data?p=${encodeURIComponent(project.id)}&t=${encodeURIComponent(project.noteToken)}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return 0;
    return countAsks(await res.json());
  } catch (e) { console.error("waitingAsks failed", e); return 0; }
}
