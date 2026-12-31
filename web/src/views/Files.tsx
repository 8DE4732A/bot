import { useEffect, useState, useRef } from "react";
import { authToken } from "../api";
import { readTab, saveTab } from "./DesktopWorkspace";

type Item = { id: string; name: string; mime: string; size: number };
export function endpoint(
  agentId: string,
  sessionId: string,
  conversationId = "",
) {
  return (
    "/api/desk-files?" +
    new URLSearchParams({ agentId, sessionId, conversationId })
  );
}
async function request(url: string, method = "GET", body?: File) {
  const r = await fetch(url, {
    method,
    body,
    headers: {
      "x-bot-token": await authToken(),
      ...(body
        ? {
            "x-file-name": encodeURIComponent(body.name),
            "Content-Type": body.type || "application/octet-stream",
          }
        : {}),
    },
  });
  if (!r.ok) throw Error((await r.json()).error || "附件不可用");
  return r;
}
function Preview({ url }: { url: string }) {
  const [src, set] = useState("");
  useEffect(() => {
    let active = true,
      link = "";
    request(url)
      .then((r) => r.blob())
      .then((b) => {
        if (active) set((link = URL.createObjectURL(b)));
      })
      .catch(() => {});
    return () => {
      active = false;
      if (link) URL.revokeObjectURL(link);
    };
  }, [url]);
  return src ? <img src={src} alt="图片预览" /> : <span>▧</span>;
}
export function Cards({
  files,
  url,
  remove,
}: {
  files: Item[];
  url: string;
  remove?: (id: string) => void;
}) {
  return (
    <div className="desk-files">
      {files.map((f) => (
        <div key={f.id}>
          {f.mime.startsWith("image/") ? (
            <Preview url={url + "&id=" + f.id} />
          ) : (
            <span>▤</span>
          )}
          <span>
            {f.name}
            <small>{Math.ceil(f.size / 1024)} KB</small>
          </span>
          {remove && (
            <button aria-label={"移除 " + f.name} onClick={() => remove(f.id)}>
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
export function Sent({ text, url }: { text: string; url: string }) {
  const [body, tail] = text.split("[desk-files]");
  if (tail)
    try {
      const items = JSON.parse(tail.split("\n")[0]);
      if (
        Array.isArray(items) &&
        items.length <= 4 &&
        items.every(
          (i) =>
            typeof i.name === "string" &&
            typeof i.mime === "string" &&
            typeof i.id === "string" &&
            /^[a-f0-9-]{36}$/.test(i.id) &&
            Number.isFinite(i.size),
        )
      )
        return (
          <>
            {body}
            <Cards files={items} url={url} />
          </>
        );
    } catch {}
  return <>{text}</>;
}
export function useFiles(
  key: string,
  url: string,
  notice: (s: string) => void,
) {
  const [files, set] = useState(() => readTab<Item[]>(key, []));
  const [loading, busy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const op = useRef(false);
  function update(items: Item[]) {
    set(items);
    saveTab(key, items.length ? items : undefined);
  }
  async function add(list: FileList) {
    if (op.current || !list.length) return;
    const input = Array.from(list);
    if (
      files.length + input.length > 4 ||
      input.some((f) => !f.size || f.size > 8388608)
    )
      return notice("最多 4 个非空文件，每个不超过 8 MiB");
    op.current = true;
    busy(true);
    notice("");
    let next = files;
    try {
      for (const f of input) {
        const item = await (await request(url, "POST", f)).json();
        next = [...next, item];
        update(next);
      }
    } catch (e) {
      notice(String(e));
    } finally {
      busy(false);
      op.current = false;
    }
  }
  function remove(id: string) {
    if (op.current) return;
    update(files.filter((i) => i.id !== id));
    void request(url + "&id=" + id, "DELETE").catch(() => {});
  }
  return { files, loading, add, picker, clear: () => update([]), remove };
}
