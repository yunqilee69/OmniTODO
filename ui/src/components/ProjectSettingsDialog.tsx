import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Divider,
  Flex,
  Input,
  Modal,
  Segmented,
  Switch,
  Typography,
} from "antd";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type Sort } from "../api/client";
import { qk } from "../api/queryKeys";
import { useProjectSections } from "../hooks/useProjectSections";
import { useSetting } from "../hooks/useSetting";
import { nextProjectColor, PROJECT_COLORS } from "../lib/projectColors";
import ProjectColorPicker from "./ProjectColorPicker";

/** Ordering choices offered by the project's display settings (design §13.1). */
const SORT_OPTIONS: { value: Sort; label: string }[] = [
  { value: "manual", label: "手动" },
  { value: "dueasc", label: "截止日期" },
  { value: "createddesc", label: "创建时间" },
  { value: "prioritydesc", label: "优先级" },
];

/**
 * One project-settings dialog for both entry points (the project header's gear
 * and a rail project's "编辑").
 *
 * The target is a project id, not "whatever view is open". Editing another
 * project from the rail therefore writes that project, and never navigates to
 * it. Name and colour are that project's; "show completed" and sort stay on the
 * existing global settings keys — they were never stored per project, and this
 * change is not authorised to migrate them.
 *
 * "新建板块" reuses the section dialog (`promptCreate`): the same empty/duplicate
 * check, and the same query invalidation, so the open list and board refresh.
 */
export interface ProjectSettingsContextValue {
  projectId: string | null;
  open: (projectId: string) => void;
  close: () => void;
}

const ProjectSettingsContext = createContext<ProjectSettingsContextValue | null>(null);

export function ProjectSettingsProvider({
  value,
  children,
}: {
  value: ProjectSettingsContextValue;
  children: ReactNode;
}) {
  return <ProjectSettingsContext.Provider value={value}>{children}</ProjectSettingsContext.Provider>;
}

export function useProjectSettings() {
  const value = useContext(ProjectSettingsContext);
  if (!value) throw new Error("useProjectSettings must be used inside ProjectSettingsProvider");
  return value;
}

export default function ProjectSettingsDialog({
  projectId,
  open,
  onClose,
}: {
  projectId: string | null;
  open: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = projectId ?? "";

  const { data: project, isError: projectError } = useQuery({
    queryKey: qk.project(id),
    queryFn: () => api.projectGet(id),
    enabled: open && Boolean(id),
  });
  const { data: projects } = useQuery({
    queryKey: qk.projects,
    queryFn: () => api.projectList(),
    enabled: open,
  });

  const { value: showCompleted, set: setShowCompleted } = useSetting<boolean>(
    "ui.project.show_completed",
    true,
  );
  const { value: sort, set: setSort } = useSetting<Sort>("ui.project.sort", "manual");
  const sections = useProjectSections(id);

  const [name, setName] = useState("");
  const [color, setColor] = useState<string>(PROJECT_COLORS[0]);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Re-seed whenever the dialog opens or its target changes, including a switch
  // while it is already open. A stale draft from the previous project must not
  // be what gets saved.
  useEffect(() => {
    if (!open) return;
    setSaveError(null);
    setName("");
    if (!project || project.id !== id) return;
    setName(project.name);
    setColor(project.color ?? nextProjectColor((projects ?? []).map((p) => p.color)));
  }, [open, id, project, projects]);

  const save = useMutation({
    mutationFn: (v: { id: string; name: string; color: string }) =>
      api.projectUpdate(v.id, { name: v.name, color: v.color }),
    onSuccess: (_data, v) => {
      setSaveError(null);
      qc.invalidateQueries({ queryKey: qk.projects });
      qc.invalidateQueries({ queryKey: qk.project(v.id) });
      qc.invalidateQueries({ queryKey: qk.projectAll });
      onClose();
    },
    onError: () => setSaveError("保存失败，请重试。"),
  });

  const trimmed = name.trim();
  const duplicate =
    trimmed.length > 0 &&
    (projects ?? []).some(
      (p) => p.id !== id && p.name.trim().toLocaleLowerCase() === trimmed.toLocaleLowerCase(),
    );
  const canSave = Boolean(id) && trimmed.length > 0 && !duplicate && !save.isPending;

  const close = () => {
    if (save.isPending) return;
    onClose();
  };

  const submit = () => {
    if (!canSave || !id) return;
    setSaveError(null);
    save.mutate({ id, name: trimmed, color });
  };

  return (
    <Modal
      open={open && Boolean(projectId)}
      title="项目设置"
      okText="保存"
      cancelText="取消"
      confirmLoading={save.isPending}
      okButtonProps={{ disabled: !canSave }}
      onOk={submit}
      onCancel={close}
      destroyOnHidden
    >
      <Flex vertical gap={16} style={{ paddingTop: 4 }}>
        {projectError && (
          <Typography.Text type="danger">无法读取该项目，请关闭后重试。</Typography.Text>
        )}

        <Flex vertical gap={6}>
          <Typography.Text>项目名称</Typography.Text>
          <Input
            autoFocus
            value={name}
            placeholder="项目名"
            aria-label="项目名称"
            status={!trimmed || duplicate ? "error" : undefined}
            onChange={(e) => {
              setName(e.target.value);
              setSaveError(null);
            }}
            onPressEnter={submit}
          />
          {!trimmed && (
            <Typography.Text type="danger" className="text-[11px]">
              项目名称不能为空
            </Typography.Text>
          )}
          {duplicate && (
            <Typography.Text type="danger" className="text-[11px]">
              已经有同名项目了
            </Typography.Text>
          )}
        </Flex>

        <Flex align="center" gap={8}>
          <Typography.Text type="secondary" className="text-xs">
            颜色
          </Typography.Text>
          <ProjectColorPicker value={color} onChange={setColor} />
          <Typography.Text type="secondary" className="text-xs">
            在日历、标签等跨项目视图里用它区分这个项目的任务
          </Typography.Text>
        </Flex>

        <Divider style={{ margin: 0 }} />

        <Flex align="flex-start" justify="space-between" gap={16}>
          <Flex vertical gap={2}>
            <Typography.Text>显示已完成的任务</Typography.Text>
            <Typography.Text type="secondary" className="text-[11px]">
              关闭后列表和看板只留未完成的，顶部计数仍统计全部。
            </Typography.Text>
          </Flex>
          <Switch
            checked={showCompleted}
            aria-label="显示已完成的任务"
            onChange={(v) => setShowCompleted(v)}
          />
        </Flex>

        <Flex vertical gap={6}>
          <Typography.Text>排序方式</Typography.Text>
          <Segmented
            block
            aria-label="排序方式"
            value={sort}
            onChange={(v) => setSort(v as Sort)}
            options={SORT_OPTIONS}
          />
          <Typography.Text type="secondary" className="text-[11px]">
            只有「手动」可以拖拽调整顺序；看板始终按手动顺序排列每一列。
          </Typography.Text>
        </Flex>

        <Divider style={{ margin: 0 }} />

        <Flex align="center" justify="space-between" gap={16}>
          <Flex vertical gap={2}>
            <Typography.Text>板块</Typography.Text>
            <Typography.Text type="secondary" className="text-[11px]">
              新建后列表和看板都会出现这一列。
            </Typography.Text>
          </Flex>
          <Button disabled={!id} onClick={() => sections.promptCreate()}>
            新建板块
          </Button>
        </Flex>

        {saveError && (
          <Typography.Text type="danger" className="text-[11px]">
            {saveError}
          </Typography.Text>
        )}
      </Flex>
    </Modal>
  );
}
