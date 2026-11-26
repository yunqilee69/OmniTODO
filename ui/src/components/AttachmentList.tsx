import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { Alert, Button, Image, Popconfirm, Typography } from "antd";
import { FileOutlined, UploadOutlined } from "@ant-design/icons";
import { useEffect, useState } from "react";
import { api, type AttachmentDto, type TaskDto } from "../api/client";
import { qk } from "../api/queryKeys";

const attachmentKey = (taskId: string) => ["attachments", taskId] as const;
const PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
const RASTER = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"]);

/**
 * Attachments for a task (design §5.6 / §13.2).
 *
 * New files always go to the content-addressed managed store. Existing blob
 * rows stay readable: raster images preview in-app, everything else is opened
 * by the Rust opener from the attachment id.
 */
type Notice =
  | { kind: "error"; message: string }
  | { kind: "fallback"; message: string; attachment: AttachmentDto };

export default function AttachmentList({ task }: { task: TaskDto }) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [preview, setPreview] = useState<{ id: string; url: string } | null>(null);

  const { data: attachments } = useQuery({
    queryKey: attachmentKey(task.id),
    queryFn: () => api.attachmentList(task.id),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: attachmentKey(task.id) });
    qc.invalidateQueries({ queryKey: qk.taskAll });
    qc.invalidateQueries({ queryKey: qk.tasksAll });
  };

  const add = useMutation({
    mutationFn: (path: string) => api.attachmentAddManaged(task.id, path),
    onSuccess: refresh,
    onError: (e) => setNotice({ kind: "error", message: String(e) }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.attachmentRemove(id),
    onSettled: refresh,
  });

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    try {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (event.payload.type !== "drop") return;
          for (const path of event.payload.paths) add.mutate(path);
        })
        .then((un) => {
          if (cancelled) un();
          else dispose = un;
        })
        .catch(() => {});
    } catch {
      /* not running inside Tauri */
    }
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [add, task.id]);

  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview.url);
  }, [preview]);

  const pick = async () => {
    setNotice(null);
    const picked = await open({ multiple: false, title: "选择附件" });
    if (typeof picked === "string") add.mutate(picked);
  };

  const openWithSystem = async (attachment: AttachmentDto) => {
    try {
      await api.attachmentOpen(attachment.id);
      setNotice(null);
    } catch (e) {
      setNotice({ kind: "error", message: String(e) });
    }
  };

  const openAttachment = async (attachment: AttachmentDto) => {
    setNotice(null);
    if (preview) {
      URL.revokeObjectURL(preview.url);
      setPreview(null);
    }
    // SVG/HTML and other non-raster formats never get an object URL.
    if (!isRaster(attachment)) {
      setNotice({
        kind: "fallback",
        message: "此文件类型不支持预览，可用系统打开",
        attachment,
      });
      return;
    }
    if (attachment.size_bytes > PREVIEW_MAX_BYTES) {
      setNotice({
        kind: "fallback",
        message: previewMessage("too-large"),
        attachment,
      });
      return;
    }
    try {
      const result = await api.attachmentPreview(attachment.id);
      if (result.reason === "missing") {
        setNotice({ kind: "error", message: previewMessage(result.reason) });
        return;
      }
      if (result.reason === "too-large") {
        setNotice({
          kind: "fallback",
          message: previewMessage(result.reason),
          attachment,
        });
        return;
      }
      if (result.reason === "not-image" || !result.data) {
        setNotice({
          kind: "fallback",
          message: "不是可预览的图片，可用系统打开",
          attachment,
        });
        return;
      }
      const bytes = Uint8Array.from(result.data);
      const url = URL.createObjectURL(new Blob([bytes], { type: rasterMime(attachment) }));
      setPreview({ id: attachment.id, url });
    } catch (e) {
      setNotice({ kind: "error", message: String(e) });
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="small" icon={<UploadOutlined />} onClick={() => void pick()}>
          添加附件
        </Button>
        <Typography.Text type="secondary" className="text-[11px]">
          或把文件拖到窗口里
        </Typography.Text>
      </div>
      {notice?.kind === "error" && (
        <Alert type="error" showIcon role="alert" title={notice.message} />
      )}
      {notice?.kind === "fallback" && (
        <Alert
          type="warning"
          showIcon
          role="alert"
          title={notice.message}
          action={(
            <Button size="small" onClick={() => void openWithSystem(notice.attachment)}>
              用系统打开
            </Button>
          )}
        />
      )}
      {preview && (
        <Image
          src={preview.url}
          alt="附件预览"
          width={160}
          preview={false}
          onError={() => {
            URL.revokeObjectURL(preview.url);
            setPreview(null);
            setNotice({ kind: "error", message: "图片已损坏，无法预览" });
          }}
        />
      )}
      <ul className="flex flex-col gap-1">
        {(attachments ?? []).length === 0 && <li className="text-xs opacity-60">暂无附件</li>}
        {(attachments ?? []).map((a) => (
          <li key={a.id} className="group flex items-center gap-2 text-small">
            <FileOutlined className="opacity-60" />
            <Typography.Link
              className="min-w-0 flex-1 truncate text-left"
              title={a.file_name}
              onClick={() => void openAttachment(a)}
            >
              {a.file_name}
            </Typography.Link>
            <span className="tabular font-mono-ui text-[11px] opacity-60">
              {formatSize(a.size_bytes)} · {a.storage_kind === "blob" ? "库内" : "托管"}
            </span>
            <Popconfirm title="删除该附件？" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => remove.mutate(a.id)}>
              <Button type="text" size="small" danger className="opacity-0 group-hover:opacity-100" aria-label={`删除 ${a.file_name}`} icon={<span aria-hidden>×</span>} />
            </Popconfirm>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function isRaster(attachment: Pick<AttachmentDto, "file_name" | "mime_type">): boolean {
  const mime = attachment.mime_type?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"].includes(mime)) return true;
  if (mime.startsWith("image/") || mime.startsWith("text/")) return false;
  const ext = attachment.file_name.split(".").pop()?.toLowerCase() ?? "";
  return RASTER.has(ext);
}

function previewMessage(reason: "missing" | "too-large"): string {
  if (reason === "missing") return "附件文件缺失，无法打开";
  return "图片超过预览大小限制，无法打开";
}

function rasterMime(attachment: AttachmentDto): string | undefined {
  const mime = attachment.mime_type?.split(";")[0]?.trim().toLowerCase();
  if (mime === "image/png" || mime === "image/jpeg" || mime === "image/gif"
    || mime === "image/webp" || mime === "image/bmp" || mime === "image/avif") return mime;
  const ext = attachment.file_name.split(".").pop()?.toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext && RASTER.has(ext)) return `image/${ext}`;
  return undefined;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
