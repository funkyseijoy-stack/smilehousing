// お客様がページ（おうちノート／お打合せの記録ページ）を開いたら、スタッフが送ったメッセージに「既読」を付け、
// 新しく既読になったものがあれば、スタッフ（共有Gmail＋朋子のLINE WORKS）へ1回だけ知らせる。
// 画面側（public/note/index.html・public/kiroku/index.html）は、スタッフのログインがある端末（住まいるアプリと同じ端末）からは呼ばない。
import type { getStore } from "@netlify/blobs";
import { sendNotifyMail } from "./google.mts";

function jstLabel(iso: string) {
  const d = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export async function markMessagesRead(store: ReturnType<typeof getStore>, project: any, page: string) {
  const projectId = String(project.id || "");
  if (!projectId) return { marked: 0 };
  const { blobs } = await store.list({ prefix: "messages/" });
  const all = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json", consistency: "strong" } as any).catch(() => null)));
  const now = new Date().toISOString();
  const targets = (all.filter(Boolean) as any[]).filter((m) =>
    m.projectId === projectId && !m.deletedAt && !m.fromCustomer && !m.autoWelcome && !m.readAt && String(m.createdAt || "") <= now);
  if (!targets.length) return { marked: 0 };
  for (const m of targets) {
    try { await store.setJSON(`messages/${m.id}`, { ...m, readAt: now, readPage: page }); } catch (e) { console.log("markRead failed", m.id, e); }
  }
  const who = project.customer || "お客様";
  const pageName = page === "kiroku" ? "お打合せの記録ページ" : "おうちノート";
  const lines = targets
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")))
    .slice(-5)
    .map((m) => `・${jstLabel(m.createdAt)} ${m.sender || ""}：${String(m.content || "（写真・資料）").replace(/\s+/g, " ").slice(0, 40)}`);
  try {
    await sendNotifyMail(
      `【既読】${who}様がメッセージを見ました（${project.name || ""}）`,
      `${who}様が${pageName}を開き、スタッフからのメッセージ${targets.length}件が既読になりました。\n` +
      lines.join("\n") +
      `\n\n住まいるアプリの案件の「💬 メッセージ」タブに「👀 既読」と出ます。`
    );
  } catch (e) { console.log("read notify failed", e); }
  return { marked: targets.length };
}
