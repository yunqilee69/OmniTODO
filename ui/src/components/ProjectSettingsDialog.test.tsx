import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App as AntApp } from "antd";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_COLORS } from "../lib/projectColors";
import { useUiStore } from "../stores/ui";
import NavMenu from "./NavMenu";
import ProjectSettingsDialog, {
  ProjectSettingsProvider,
  useProjectSettings,
} from "./ProjectSettingsDialog";

const {
  projectList,
  projectGet,
  projectUpdate,
  settingsGet,
  settingsSet,
  sectionList,
  sectionCreate,
} = vi.hoisted(() => ({
  projectList: vi.fn(),
  projectGet: vi.fn(),
  projectUpdate: vi.fn(),
  settingsGet: vi.fn(),
  settingsSet: vi.fn(),
  sectionList: vi.fn(),
  sectionCreate: vi.fn(),
}));

vi.mock("../api/client", () => ({
  api: {
    projectList: () => projectList(),
    projectGet: (id: string) => projectGet(id),
    projectUpdate: (id: string, patch: unknown) => projectUpdate(id, patch),
    settingsGet: (key: string) => settingsGet(key),
    settingsSet: (key: string, value: unknown) => settingsSet(key, value),
    sectionList: (projectId: string) => sectionList(projectId),
    sectionCreate: (input: unknown) => sectionCreate(input),
    tagList: () => Promise.resolve([]),
    projectCreate: vi.fn(),
    projectDelete: vi.fn(),
  },
}));

const CURRENT = {
  id: "p-current",
  name: "当前项目",
  color: PROJECT_COLORS[0],
  stats: { open: 1, completed: 0, overdue: 0 },
};
const OTHER = {
  id: "p-other",
  name: "其它项目",
  color: PROJECT_COLORS[2],
  stats: { open: 3, completed: 1, overdue: 0 },
};

function GearProbe() {
  const { open } = useProjectSettings();
  return (
    <button type="button" aria-label="项目显示设置" onClick={() => open(CURRENT.id)}>
      项目显示设置
    </button>
  );
}

function PathProbe() {
  const location = useLocation();
  return <div data-testid="path">{location.pathname}</div>;
}

function Harness() {
  const [projectId, setProjectId] = useState<string | null>(null);
  return (
    <ProjectSettingsProvider
      value={{
        projectId,
        open: setProjectId,
        close: () => setProjectId(null),
      }}
    >
      <NavMenu />
      <GearProbe />
      <ProjectSettingsDialog
        projectId={projectId}
        open={projectId !== null}
        onClose={() => setProjectId(null)}
      />
      <PathProbe />
    </ProjectSettingsProvider>
  );
}

function mount(path = "/project/p-current") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AntApp>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="*" element={<Harness />} />
          </Routes>
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
}

async function openFromRail(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: `项目操作：${name}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /编辑/ }));
  return screen.findByRole("dialog", { name: "项目设置" });
}

beforeEach(() => {
  useUiStore.setState({ sidebarCollapsed: false });
  projectList.mockResolvedValue([CURRENT, OTHER]);
  projectGet.mockImplementation(async (id: string) => {
    if (id === CURRENT.id) return CURRENT;
    if (id === OTHER.id) return OTHER;
    throw new Error(`missing ${id}`);
  });
  projectUpdate.mockImplementation(async (id: string) => ({ id }));
  settingsGet.mockImplementation(async (key: string) => {
    if (key === "ui.project.show_completed") return true;
    if (key === "ui.project.sort") return "manual";
    return null;
  });
  settingsSet.mockResolvedValue(undefined);
  sectionList.mockResolvedValue([{ id: "s1", project_id: OTHER.id, name: "已有板块" }]);
  sectionCreate.mockResolvedValue({ id: "s2", name: "新板块" });
});

describe("project settings dialog", () => {
  it("is the same dialog from the project gear and the rail edit menu", async () => {
    mount();

    fireEvent.click(screen.getByRole("button", { name: "项目显示设置" }));
    const fromGear = await screen.findByRole("dialog", { name: "项目设置" });
    await waitFor(() =>
      expect(within(fromGear).getByRole("textbox", { name: "项目名称" })).toHaveValue("当前项目"),
    );
    fireEvent.click(within(fromGear).getByRole("button", { name: /取\s*消/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const fromRail = await openFromRail("当前项目");
    expect(within(fromRail).getByRole("textbox", { name: "项目名称" })).toHaveValue("当前项目");
    expect(screen.getByTestId("path")).toHaveTextContent("/project/p-current");
  });

  it("edits another project from the rail without touching the open one or navigating", async () => {
    mount();
    const dialog = await openFromRail("其它项目");

    expect(screen.getByTestId("path")).toHaveTextContent("/project/p-current");
    const name = within(dialog).getByRole("textbox", { name: "项目名称" });
    await waitFor(() => expect(name).toHaveValue("其它项目"));

    fireEvent.change(name, { target: { value: "改后的其它项目" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "项目颜色" }));
    fireEvent.click(await screen.findByRole("radio", { name: `颜色 ${PROJECT_COLORS[4]}` }));
    fireEvent.click(within(dialog).getByRole("button", { name: /保\s*存/ }));

    await waitFor(() =>
      expect(projectUpdate).toHaveBeenCalledWith("p-other", {
        name: "改后的其它项目",
        color: PROJECT_COLORS[4],
      }),
    );
    expect(projectUpdate).not.toHaveBeenCalledWith("p-current", expect.anything());
    expect(screen.getByTestId("path")).toHaveTextContent("/project/p-current");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps the global show-completed and sort settings, and rejects a duplicate name", async () => {
    mount();
    const dialog = await openFromRail("其它项目");

    fireEvent.click(within(dialog).getByRole("switch", { name: "显示已完成的任务" }));
    await waitFor(() =>
      expect(settingsSet).toHaveBeenCalledWith("ui.project.show_completed", false),
    );

    fireEvent.click(within(dialog).getByRole("radio", { name: "优先级" }));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledWith("ui.project.sort", "prioritydesc"));

    fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), {
      target: { value: "当前项目" },
    });
    expect(within(dialog).getByText("已经有同名项目了")).toBeInTheDocument();
    projectUpdate.mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: /保\s*存/ }));
    expect(projectUpdate).not.toHaveBeenCalled();
  });

  it("creates a section for the dialog's project and keeps the dialog open", async () => {
    mount();
    const dialog = await openFromRail("其它项目");
    fireEvent.click(within(dialog).getByRole("button", { name: /新\s*建\s*板\s*块/ }));

    const name = await screen.findByRole("textbox", { name: "板块名称" });
    fireEvent.change(name, { target: { value: "新板块" } });
    const confirm = screen
      .getAllByRole("button", { name: /创\s*建/ })
      .find((button) => button.closest(".ant-modal-confirm"));
    expect(confirm).toBeTruthy();
    fireEvent.click(confirm!);

    await waitFor(() =>
      expect(sectionCreate).toHaveBeenCalledWith({ project_id: "p-other", name: "新板块" }),
    );
    expect(sectionList).toHaveBeenCalledWith("p-other");
    expect(screen.getByRole("dialog", { name: "项目设置" })).toBeInTheDocument();
  });

  it("stays open and shows the error when saving fails", async () => {
    projectUpdate.mockRejectedValueOnce(new Error("offline"));
    mount();
    const dialog = await openFromRail("其它项目");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), {
      target: { value: "改后的其它项目" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /保\s*存/ }));

    expect(await within(dialog).findByText("保存失败，请重试。")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "项目设置" })).toBeInTheDocument();
  });

  it("retargets an already open dialog without keeping the previous draft", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "项目显示设置" }));
    const dialog = await screen.findByRole("dialog", { name: "项目设置" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), {
      target: { value: "未保存的当前项目" },
    });

    fireEvent.click(await screen.findByRole("button", { name: "项目操作：其它项目" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /编辑/ }));
    await waitFor(() =>
      expect(within(dialog).getByRole("textbox", { name: "项目名称" })).toHaveValue("其它项目"),
    );
    expect(screen.getByTestId("path")).toHaveTextContent("/project/p-current");
  });
});
