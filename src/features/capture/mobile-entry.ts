/**
 * P-17 · 移动端采集入口（A3）：`Platform.isMobile` 为真时在首屏拇指区挂一个
 * `[data-capture-entry]` 浮动按钮（≥44×44px），点击打开采集面板（URI / 剪贴板 / 批量导入）。
 *
 * 平台行为（D8-05 / 被否方案②）：移动端不调 `navigator.clipboard.readText()`——iOS WKWebView
 * 在无用户手势时返回 rejected；入口只负责把用户带到采集面板，具体动作交给注入的 `run`。
 *
 * 桌面端（`Platform.isMobile === false`）立即 return，不挂任何 DOM。
 * 全部样式内联，避免为一张卡的入口改 `styles.css`；`position:fixed` + `max-width` 保证
 * 375px 下 `document.body.scrollWidth − clientWidth ≤ 0`。
 */
import { Platform, type App } from "obsidian";
import { t } from "../../core/i18n/index";

export const CAPTURE_ENTRY_ATTR = "data-capture-entry" as const;
export const CAPTURE_PANEL_ATTR = "data-capture-panel" as const;
export const CAPTURE_ACTION_ATTR = "data-capture-action" as const;
export const CAPTURE_ENTRY_SIZE = 56 as const;
export const CAPTURE_ACTION_MIN_SIZE = 48 as const;

export type MobileCaptureKind = "uri" | "clipboard" | "import";
export type MobileCaptureRunner = (kind: MobileCaptureKind) => void;

const ENTRY_ID = "sl-capture-entry";
const PANEL_ID = "sl-capture-panel";

interface MobileWorkspace {
  layoutReady?: boolean;
  onLayoutReady?(callback: () => void): void;
}

const ACTIONS: ReadonlyArray<{ kind: MobileCaptureKind; label: string }> = [
  { kind: "uri", label: t("features.capture.2bbd4c1a") },
  { kind: "clipboard", label: t("features.capture.d79dbb84") },
  { kind: "import", label: t("features.capture.14b1962e") },
];

function safeRemove(doc: Document): void {
  doc.getElementById(ENTRY_ID)?.remove();
  doc.getElementById(PANEL_ID)?.remove();
}

function styleButton(element: HTMLElement, css: string): void {
  element.setAttribute("style", css);
}

function createActionButton(doc: Document, kind: MobileCaptureKind, label: string, run: MobileCaptureRunner): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.setAttribute(CAPTURE_ACTION_ATTR, kind);
  button.setAttribute("aria-label", label);
  styleButton(
    button,
    [
      "flex:1 1 0",
      "min-width:0",
      `min-height:${CAPTURE_ACTION_MIN_SIZE}px`,
      "padding:12px 8px",
      "border:0",
      "border-radius:12px",
      "background:var(--interactive-accent)",
      "color:var(--text-on-accent)",
      "font-size:15px",
      "font-weight:600",
      "cursor:pointer",
    ].join(";"),
  );
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    run(kind);
  });
  return button;
}

function mountEntry(doc: Document, run: MobileCaptureRunner): void {
  safeRemove(doc);
  const panel = doc.createElement("div");
  panel.id = PANEL_ID;
  panel.setAttribute(CAPTURE_PANEL_ATTR, "capture");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "采集面板");
  panel.hidden = true;
  styleButton(
    panel,
    [
      "position:fixed",
      "left:12px",
      "right:12px",
      "bottom:calc(168px + env(safe-area-inset-bottom, 0px))",
      "max-width:calc(100vw - 24px)",
      "box-sizing:border-box",
      "display:none",
      "flex-direction:column",
      "gap:8px",
      "padding:12px",
      "border-radius:16px",
      "background:var(--background-primary)",
      "border:1px solid var(--background-modifier-border)",
      "box-shadow:0 -4px 24px rgba(0,0,0,0.18)",
      "z-index:10001",
    ].join(";"),
  );
  const hint = doc.createElement("div");
  hint.textContent = t("features.capture.19ef9f30");
  styleButton(hint, "font-size:12px;line-height:1.4;color:var(--text-muted)");
  panel.appendChild(hint);
  const row = doc.createElement("div");
  styleButton(row, "display:flex;gap:8px;align-items:stretch;max-width:100%;");
  for (const action of ACTIONS) {
    row.appendChild(createActionButton(doc, action.kind, action.label, run));
  }
  panel.appendChild(row);

  const entry = doc.createElement("button");
  entry.id = ENTRY_ID;
  entry.type = "button";
  entry.textContent = t("features.capture.c3f8933d");
  entry.setAttribute(CAPTURE_ENTRY_ATTR, "capture");
  entry.setAttribute("aria-label", "采集");
  entry.setAttribute("title", "采集");
  const size = CAPTURE_ENTRY_SIZE;
  styleButton(
    entry,
    [
      "position:fixed",
      `right:16px`,
      `bottom:calc(96px + env(safe-area-inset-bottom, 0px))`,
      `width:${size}px`,
      `height:${size}px`,
      "min-width:44px",
      "min-height:44px",
      "border:0",
      "border-radius:50%",
      "background:var(--interactive-accent)",
      "color:var(--text-on-accent)",
      "font-size:14px",
      "font-weight:700",
      "cursor:pointer",
      "z-index:10002",
      "box-shadow:0 6px 18px rgba(0,0,0,0.24)",
      "touch-action:manipulation",
    ].join(";"),
  );
  entry.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const open = panel.style.display === "none";
    panel.style.display = open ? "flex" : "none";
    panel.hidden = !open;
  });

  doc.body.appendChild(panel);
  doc.body.appendChild(entry);
  (globalThis as Record<string, unknown>).__SL_CAPTURE_ENTRY__ = {
    mounted: true,
    isMobile: Platform.isMobile,
    selector: `[${CAPTURE_ENTRY_ATTR}]`,
    size: { width: size, height: size },
    actions: ACTIONS.map((action) => action.kind),
    at: new Date().toISOString(),
  };
}

/**
 * 卡面接口契约：`registerMobileEntry(app): void`（`Platform.isMobile` 为假时立即 return，不挂 DOM）。
 * 第二个参数是可选的动作出口（装配层传 `runCaptureCommand`；不传时按钮只记录点击）。
 */
export function registerMobileEntry(app: App, run?: MobileCaptureRunner): void {
  if (!Platform.isMobile) {
    return;
  }
  if (typeof document === "undefined") {
    return;
  }
  const doc = document;
  const runner: MobileCaptureRunner =
    run ??
    ((kind) => {
      (globalThis as Record<string, unknown>).__SL_CAPTURE_ENTRY_LAST__ = { kind, at: Date.now() };
    });
  const workspace = (app as unknown as { workspace?: MobileWorkspace }).workspace;
  const mount = (): void => {
    mountEntry(doc, runner);
  };
  if (workspace?.layoutReady === true) {
    mount();
    return;
  }
  if (workspace?.onLayoutReady !== undefined) {
    workspace.onLayoutReady(mount);
    return;
  }
  mount();
}
