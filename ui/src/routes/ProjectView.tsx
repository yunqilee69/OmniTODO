import { useQuery } from "@tanstack/react-query";
import { Button, Segmented, Space, Tooltip, Typography } from "antd";
import { SettingOutlined } from "@ant-design/icons";
import { useMemo } from "react";
import { useParams } from "react-router-dom";
import { api, type Sort } from "../api/client";
import { qk } from "../api/queryKeys";
import BoardView from "../components/BoardView";
import CalendarBoard from "../components/CalendarBoard";
import PageContent from "../components/PageContent";
import PageHeader from "../components/PageHeader";
import { useProjectSettings } from "../components/ProjectSettingsDialog";
import TaskComposer from "../components/TaskComposer";
import TaskList, { type SectionGrouping } from "../components/TaskList";
import { useProjectSections } from "../hooks/useProjectSections";
import { useSetting } from "../hooks/useSetting";
import { projectFilter } from "../lib/filter";
import { useUiStore } from "../stores/ui";

/** Which way a project's tasks are laid out (Todoist's `view_mode`). */
type ProjectViewMode = "list" | "board" | "calendar";

const VIEW_OPTIONS: { value: ProjectViewMode; label: string }[] = [
  { value: "list", label: "列表" },
  { value: "board", label: "看板" },
  { value: "calendar", label: "日历" },
];

/**
 * Project view: the same tasks as a list, a board or a calendar (design §13.1).
 *
 * The mode is a per-project setting, the way Todoist keeps `view_mode` on the
 * view options of a project rather than on the client — so a project opens the
 * way it was left, whichever device asks.
 *
 * The three modes share the project's tasks and its sections; what changes is the
 * shape. The list groups by section, the board makes each section a column, and
 * the calendar scopes the app's calendar to this project. Only the list has a
 * sort setting: a board's column order *is* the manual order, and a calendar's is
 * time.
 */
export default function ProjectView() {
  const { id = "" } = useParams();
  const selectTask = useUiStore((s) => s.selectTask);
  const { open: openProjectSettings } = useProjectSettings();
  const { value: showCompleted } = useSetting<boolean>("ui.project.show_completed", true);
  const { value: sort } = useSetting<Sort>("ui.project.sort", "manual");
  const { value: mode, set: setMode } = useSetting<ProjectViewMode>("ui.project.view_mode", "list");

  const { data: project } = useQuery({
    queryKey: qk.project(id),
    queryFn: () => api.projectGet(id),
    enabled: Boolean(id),
  });

  const sections = useProjectSections(id);

  const filter = useMemo(
    () => projectFilter(id, { includeCompleted: showCompleted, sort }),
    [id, showCompleted, sort],
  );
  const stats = project?.stats;

  const grouping: SectionGrouping = {
    projectId: id,
    projectName: project?.name,
    projectColor: project?.color,
    sections: sections.sections,
    collapsed: sections.collapsed,
    onToggleCollapse: sections.toggleCollapse,
    onRename: (section, name) => sections.rename.mutate({ id: section.id, name }),
    // The count comes off the section itself: it is the core's live top-level
    // count, which is what the dialog is about to release or delete.
    onDelete: (section) => sections.promptDelete(section, section.task_count),
    onMove: sections.move,
  };

  return (
    <section className="flex h-full min-h-0 flex-col">
      <PageHeader
        title={
          <Space size={8}>
            {project?.color && (
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ background: project.color }}
              />
            )}
            {project?.name ?? "项目"}
          </Space>
        }
        meta={
          stats && (
            <Space size={6} split={<span style={{ opacity: 0.35 }}>·</span>}>
              <span>未完成 {stats.open}</span>
              <span>已完成 {stats.completed}</span>
              {stats.overdue > 0 && (
                <Typography.Text style={{ color: "var(--prio-urgent)" }}>
                  逾期 {stats.overdue}
                </Typography.Text>
              )}
            </Space>
          )
        }
        tools={
          <Space size={4}>
            <Segmented
              size="small"
              value={mode}
              onChange={(v) => setMode(v as ProjectViewMode)}
              options={VIEW_OPTIONS}
            />
            <Tooltip title="显示设置">
              <Button
                type="text"
                size="small"
                aria-label="项目显示设置"
                icon={<SettingOutlined />}
                onClick={() => id && openProjectSettings(id)}
              />
            </Tooltip>
          </Space>
        }
      />

      {mode === "board" ? (
        <PageContent wide>
          <BoardView
            projectId={id}
            includeCompleted={showCompleted}
            sections={sections}
            onOpenTask={selectTask}
          />
        </PageContent>
      ) : mode === "calendar" ? (
        <PageContent wide>
          <CalendarBoard projectId={id} embedded />
        </PageContent>
      ) : (
        <PageContent taskList>
          <TaskList
            filter={filter}
            // Dragging only means something in the manual order.
            sortable={sort === "manual"}
            onOpenTask={selectTask}
            emptyHint="这个项目还没有任务"
            grouping={grouping}
            footer={
              <TaskComposer
                projectId={id}
                projectName={project?.name}
                projectColor={project?.color}
              />
            }
          />
        </PageContent>
      )}

    </section>
  );
}
