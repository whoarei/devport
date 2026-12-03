import type { SVGProps } from "react";

const paths = {
  folder: <path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h4l2 2h6A1.5 1.5 0 0 1 17.5 7.5v8A1.5 1.5 0 0 1 16 17H4a1.5 1.5 0 0 1-1.5-1.5Z" />,
  folderOpen: <><path d="M2.5 10V5.5A1.5 1.5 0 0 1 4 4h4l2 2h6a1.5 1.5 0 0 1 1.5 1.5V9" /><path d="M4 9h13.5l-2 8h-13Z" /></>,
  file: <><path d="M11.5 2.5H5A1.5 1.5 0 0 0 3.5 4v12A1.5 1.5 0 0 0 5 17.5h10a1.5 1.5 0 0 0 1.5-1.5V7.5Z" /><path d="M11.5 2.5v5h5" /></>,
  code: <path d="m6.5 6-4 4 4 4m7-8 4 4-4 4m-2-11-3 14" />,
  config: <><path d="M3 5h14M3 10h14M3 15h14" /><path d="M7 3v4m6 1v4m-6 1v4" /></>,
  text: <path d="M4 4h12M4 8h12M4 12h12M4 16h7" />,
  chevronRight: <path d="m8 5 5 5-5 5" />,
  chevronDown: <path d="m5 8 5 5 5-5" />,
  close: <path d="m5.5 5.5 9 9m0-9-9 9" />,
  plus: <path d="M10 4v12M4 10h12" />,
  terminal: <><rect x="2.5" y="3.5" width="15" height="13" rx="2" /><path d="m6 7 3 3-3 3m5 0h3" /></>,
  clock: <><circle cx="10" cy="10" r="7.5" /><path d="M10 5.5v5l3 2" /></>,
  server: <><rect x="3" y="3" width="14" height="6" rx="1.5" /><rect x="3" y="11" width="14" height="6" rx="1.5" /><path d="M6 6h.01M6 14h.01M10 6h4m-4 8h4" /></>,
  monitor: <><rect x="2.5" y="3" width="15" height="11" rx="1.5" /><path d="M6 17h8m-4-3v3" /></>,
  palette: <path d="M10 2.5a7.5 7.5 0 0 0 0 15h1.1a1.45 1.45 0 0 0 1.08-2.42 1.45 1.45 0 0 1 1.08-2.42H15a2.5 2.5 0 0 0 2.5-2.5A7.5 7.5 0 0 0 10 2.5ZM6 9h.01M8.5 6h.01M12 6.1h.01M14.5 9h.01" />,
  sun: <><circle cx="10" cy="10" r="3.5" /><path d="M10 2v1.5m0 13V18M2 10h1.5m13 0H18M4.3 4.3l1.1 1.1m9.2 9.2 1.1 1.1m0-11.4-1.1 1.1m-9.2 9.2-1.1 1.1" /></>,
  moon: <path d="M17.1 12A7.4 7.4 0 0 1 8 2.9 7.4 7.4 0 1 0 17.1 12Z" />,
  serial: <path d="M7 2v4m6-4v4M5 6h10v3a5 5 0 0 1-10 0Zm5 8v4" />,
  save: <path d="M4 3h10l3 3v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm2 0v5h7V3M6 17v-5h8v5" />,
  arrowUp: <path d="M10 16V4m-5 5 5-5 5 5" />,
  arrowRight: <path d="M4 10h12m-5-5 5 5-5 5" />,
  arrowLeft: <path d="M16 10H4m5-5-5 5 5 5" />,
  portForward: <>
    <rect x="1.75" y="12" width="5" height="5" rx="1" />
    <path d="M6.75 14.5H8a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2h1.25" />
    <rect x="13.25" y="3" width="5" height="5" rx="1" />
  </>,
  transfer: <><path d="M2.5 11V5a1 1 0 0 1 1-1H8l2 2h6.5a1 1 0 0 1 1 1v4" /><path d="M6 17V9m-2.5 2.5L6 9l2.5 2.5M14 9v8m-2.5-2.5L14 17l2.5-2.5" /></>,
  settings: <><path d="m8.5 2.5-.4 1.8-1.6.9-1.8-.5-1.5 2.6 1.4 1.3v1.9l-1.4 1.3 1.5 2.6 1.8-.5 1.6.9.4 1.8h3l.4-1.8 1.6-.9 1.8.5 1.5-2.6-1.4-1.3V8.6l1.4-1.3-1.5-2.6-1.8.5-1.6-.9-.4-1.8Z" /><circle cx="10" cy="9.6" r="2.6" /></>,
  refresh: <path d="M16.5 8A7 7 0 1 0 17 12M17 3v5h-5" />,
  alert: <><circle cx="10" cy="10" r="7.5" /><path d="M10 6v5m0 3h.01" /></>,
  info: <><circle cx="10" cy="10" r="7.5" /><path d="M10 9v5m0-8h.01" /></>,
  play: <path d="m7 4 9 6-9 6Z" />,
  check: <path d="m4 10 4 4 8-8" />,
  more: <><circle cx="4" cy="10" r=".7" /><circle cx="10" cy="10" r=".7" /><circle cx="16" cy="10" r=".7" /></>,
} as const;

export type IconName = keyof typeof paths;

/** Shared optical size and stroke for workbench controls and file browsers. */
export function Icon({ name, className = "", ...props }: SVGProps<SVGSVGElement> & { name: IconName }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`ui-icon ${className}`} {...props}>{paths[name]}</svg>;
}

export function FileIcon({ name, directory = false, expanded = false }: { name: string; directory?: boolean; expanded?: boolean }) {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  const kind = directory ? "folder" : /^(py|sh|bash|ps1|bat|cmd|js|jsx|ts|tsx|rs|c|cpp|h|hpp|go|java|html|css|sql)$/.test(extension) ? "code"
    : /^(json|toml|yaml|yml|ini|conf|xml)$/.test(extension) || /^(Dockerfile|CMakeLists\.txt|\.gitignore)$/i.test(name) ? "config"
    : /^(md|txt|rst|log)$/.test(extension) ? "text" : "file";
  return <Icon name={directory && expanded ? "folderOpen" : kind} className={`file-icon file-icon-${kind}`} />;
}
