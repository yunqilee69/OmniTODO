import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto, TaskDto } from "../api/client";
import AttachmentList, { isRaster } from "./AttachmentList";

const mocks = vi.hoisted(() => ({
  attachmentList: vi.fn(),
  attachmentPreview: vi.fn(),
  attachmentOpen: vi.fn(),
  attachmentAddManaged: vi.fn(),
  attachmentRemove: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: mocks }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const task: TaskDto = {
  id: "task-1", project_id: null, parent_id: null, section_id: null, series_id: null,
  occurrence_at: null, title: "task", description: null, priority: "none", status: "todo",
  completed_at: null, start_at: null, due_at: null, all_day: false, timezone: null,
  remind_enabled: false, remind_at: null, remind_offset_min: null, recurrence_rule: null,
  recurrence_until: null, tag_ids: [], tags: [], has_attachments: true, has_subtasks: false,
  subtask_done: 0, subtask_total: 0, sort_order: 0, created_at: 0, updated_at: 0, version: 1,
};
const attachment = (over: Partial<AttachmentDto> = {}): AttachmentDto => ({
  id: "a1", task_id: task.id, file_name: "photo.png", storage_kind: "blob", rel_path: null,
  mime_type: "image/png", size_bytes: 12, sha256: null, created_at: 0, ...over,
});

function mount(rows: AttachmentDto[]) {
  mocks.attachmentList.mockResolvedValue(rows);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><AttachmentList task={task} /></QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.attachmentPreview.mockResolvedValue({ data: [137, 80, 78, 71], reason: null });
  mocks.attachmentOpen.mockResolvedValue(undefined);
  mocks.attachmentAddManaged.mockResolvedValue(attachment({ storage_kind: "managed" }));
  mocks.attachmentRemove.mockResolvedValue(undefined);
});

describe("attachment routing", () => {
  it("previews supported raster files in app", async () => {
    const created: string[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob.type);
      return "blob:photo";
    });
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    mount([attachment()]);
    fireEvent.click(await screen.findByText("photo.png"));
    expect(await screen.findByRole("img", { name: "附件预览" })).toHaveAttribute("src", "blob:photo");
    expect(created).toEqual(["image/png"]);
    expect(mocks.attachmentPreview).toHaveBeenCalledWith("a1");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
  });

  it("keeps a visible error for a missing preview and does not open it", async () => {
    mocks.attachmentPreview.mockResolvedValue({ data: null, reason: "missing" });
    mount([attachment()]);
    fireEvent.click(await screen.findByText("photo.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("附件文件缺失，无法打开");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "用系统打开" })).not.toBeInTheDocument();
  });

  it("shows an oversized preview notice with a manual system opener", async () => {
    mount([attachment({ size_bytes: 24 * 1024 * 1024 })]);
    fireEvent.click(await screen.findByText("photo.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("图片超过预览大小限制，无法打开");
    expect(mocks.attachmentPreview).not.toHaveBeenCalled();
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "用系统打开" }));
    await waitFor(() => expect(mocks.attachmentOpen).toHaveBeenCalledWith("a1"));
  });

  it("shows a manual system opener when preview reports an oversized file", async () => {
    mocks.attachmentPreview.mockResolvedValue({ data: null, reason: "too-large" });
    mount([attachment()]);
    fireEvent.click(await screen.findByText("photo.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("图片超过预览大小限制，无法打开");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "用系统打开" }));
    await waitFor(() => expect(mocks.attachmentOpen).toHaveBeenCalledWith("a1"));
  });

  it("offers the system opener when preview says the file is not an image", async () => {
    mocks.attachmentPreview.mockResolvedValue({ data: null, reason: "not-image" });
    mount([attachment()]);
    fireEvent.click(await screen.findByText("photo.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("不是可预览的图片，可用系统打开");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "用系统打开" }));
    await waitFor(() => expect(mocks.attachmentOpen).toHaveBeenCalledWith("a1"));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("shows a visible error when preview throws", async () => {
    mocks.attachmentPreview.mockRejectedValue(new Error("preview failed"));
    mount([attachment()]);
    fireEvent.click(await screen.findByText("photo.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Error: preview failed");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
  });

  it("offers a system opener for non-images without previewing them", async () => {
    mount([attachment({ file_name: "notes.pdf", mime_type: "application/pdf" })]);
    fireEvent.click(await screen.findByText("notes.pdf"));
    expect(await screen.findByRole("alert")).toHaveTextContent("此文件类型不支持预览，可用系统打开");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
    expect(mocks.attachmentPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "用系统打开" }));
    await waitFor(() => expect(mocks.attachmentOpen).toHaveBeenCalledWith("a1"));
  });

  it("does not create a preview for trusted SVG or HTML content", async () => {
    const createObjectURL = vi.fn(() => "blob:unsafe");
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    mount([
      attachment({ id: "svg", file_name: "drawing.svg", mime_type: "image/svg+xml" }),
      attachment({ id: "html", file_name: "page.html", mime_type: "text/html" }),
    ]);
    fireEvent.click(await screen.findByText("drawing.svg"));
    expect(await screen.findByRole("alert")).toHaveTextContent("此文件类型不支持预览，可用系统打开");
    expect(mocks.attachmentOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "用系统打开" }));
    await waitFor(() => expect(mocks.attachmentOpen).toHaveBeenCalledWith("svg"));
    fireEvent.click(screen.getByText("page.html"));
    expect(await screen.findByRole("alert")).toHaveTextContent("此文件类型不支持预览，可用系统打开");
    expect(mocks.attachmentOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "用系统打开" }));
    await waitFor(() => expect(mocks.attachmentOpen).toHaveBeenCalledWith("html"));
    expect(mocks.attachmentPreview).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole("img", { name: "附件预览" })).not.toBeInTheDocument();
  });

  it("selects the upload button by its visible text", async () => {
    mount([]);
    const label = await screen.findByText("添加附件");
    expect(label.closest("button")).toBeInTheDocument();
    expect(mocks.attachmentAddManaged).not.toHaveBeenCalled();
  });
});

describe("raster classification", () => {
  it("rejects active document formats", () => {
    expect(isRaster(attachment({ file_name: "x.svg", mime_type: "image/svg+xml" }))).toBe(false);
    expect(isRaster(attachment({ file_name: "x.html", mime_type: "text/html" }))).toBe(false);
    expect(isRaster(attachment({ file_name: "x.png", mime_type: null }))).toBe(true);
  });
});
