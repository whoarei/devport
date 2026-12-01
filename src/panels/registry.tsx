import type { ReactNode } from "react";
import type { AppCommandId } from "../shortcuts";
import { Icon } from "../components/Icon";

/**
 * 面板注册表：界面所有功能模块（侧栏面板 + 中间区面板）的元数据。
 * 新增面板 = 在 PANELS 中加一项 + 在 ./components 的 PANEL_COMPONENTS 中关联组件，
 * 工作台渲染、侧栏导航、视图菜单和布局状态持久化全部自动适配。
 *
 * 本文件只含元数据（不 import 组件实现），保证 layoutState.ts 可以安全引用。
 */

export type PanelId = "workspace" | "deviceWorkspace" | "commands" | "runtime" | "history" | "editor" | "console" | "transfer";

/** dock 槽位：sidebar 由 sidebarPosition 决定占据左/右，center 居中默认占主宽度 */
export type DockId = "sidebar" | "center";

export interface PanelDef {
  id: PanelId;
  dock: DockId;
  /** 菜单 / 面板标题的 i18n key */
  titleKey: string;
  /** 是否生成视图菜单项，默认 true */
  manualVisibility?: boolean;
  /** 显隐入口共用的应用命令（包含快捷键与焦点处理）。 */
  toggleCommand?: AppCommandId;
  /** 侧栏导航图标 */
  icon?: ReactNode;
  defaultVisible: boolean;
}

/** 数组顺序即面板显示与视图菜单顺序 */
export const PANELS: PanelDef[] = [
  { id: "workspace", dock: "sidebar", titleKey: "menu.workspacePanel", icon: <Icon name="folder" />, defaultVisible: true },
  { id: "deviceWorkspace", dock: "sidebar", titleKey: "deviceWorkspace.title", icon: <Icon name="server" />, defaultVisible: false },
  { id: "commands", dock: "sidebar", titleKey: "menu.commandsPanel", icon: <Icon name="terminal" />, defaultVisible: true },
  { id: "runtime", dock: "sidebar", titleKey: "menu.runtimePanel", icon: <Icon name="code" />, defaultVisible: false },
  { id: "history", dock: "sidebar", titleKey: "runHistory.title", icon: <Icon name="clock" />, defaultVisible: true },
  { id: "editor", dock: "center", titleKey: "menu.editorPanel", manualVisibility: false, defaultVisible: false },
  { id: "console", dock: "center", titleKey: "menu.consolePanel", toggleCommand: "toggleConsole", defaultVisible: true },
  { id: "transfer", dock: "center", titleKey: "transfer.title", defaultVisible: false },
];

export function panelsInDock(dock: DockId): PanelDef[] {
  return PANELS.filter((panel) => panel.dock === dock);
}
