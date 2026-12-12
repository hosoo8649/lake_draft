/** 미리보기용 제목·설명·이미지 — 태그를 하나씩 잘라 읽어서 어떤 페이지에도 오래 걸리지 않아요 */
export function readMeta(html: string) {
  const tags = new Map<string, string>();
  for (const m of html.matchAll(/<meta\b[^>]{0,2000}>/gi)) {
    const attr = (n: string) => m[0].match(new RegExp(`\\b${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
    const key = attr("property") ?? attr("name");
    const content = attr("content");
    const k = (key?.[1] ?? key?.[2])?.toLowerCase();
    const v = content?.[1] ?? content?.[2];
    if (k && v && !tags.has(k)) tags.set(k, v);
  }
  const meta = (p: string) => tags.get(p);
  return {
    title: meta("og:title") ?? html.match(/<title[^>]{0,200}>([^<]{1,500})<\/title>/i)?.[1]?.trim() ?? "",
    description: meta("og:description") ?? meta("description") ?? "",
    image: meta("og:image") ?? "",
  };
}
