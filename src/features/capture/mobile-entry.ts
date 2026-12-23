/**
 * P-17 · 移动端采集入口（A3）：`Platform.isMobile` 为真时在首屏拇指区挂一个
 * `[data-capture-entry]` 浮动按钮（≥44×44px），点击打开采集面板（URI / 剪贴板 / 批量导入）。
 *
 * 平台行为（D8-05 / 被否方案②）：移动端不调 `navigator.clipboard.readText()`——iOS WKWebView
 * 在无用户手势时返回 rejected；入口只负责把用户带到采集面板，具体动作交给注入的 `run`。
 *
 * 桌面端（`Platform.isMobile === false`）立即 return，不挂任何 DOM。
 * 样式在 `src/ui/audit/misc.css`（`.sl-capture-*` 类），不再写内联样式；`position:fixed` +
 * `max-width` 保证 375px 下 `document.body.scrollWidth − clientWidth ≤ 0`。
 */
import { Platform, type App } from "obsidian";
import { t } from "../../core/i18n/index";

export const CAPTURE_ENTRY_ATTR = "data-capture-entry" as const;
export const CAPTURE_PANEL_ATTR = "data-capture-panel" as const;
export const CAPTURE_ACTION_ATTR = "data-capture-action" as const;
export const CAPTURE_ENTRY_SIZE = 56 as const;
export const CAPTURE_ACTION_MIN_SIZE = 48 as const;

/**
 * ui-gap/B · FAB 层级修复：原值 10001/10002 浮在 Obsidian 模态层之上
 * （P-71 真机已知缺陷：设置页等模态打开时 FAB 仍可点）。
 * Obsidian 1.15.1 实测（CDP）：body 上 `--layer-modal: 50`，`.modal-container` 用该值；
 * 另 --layer-status-bar=15、--layer-sidedock=10、--layer-cover=5。
 * 面板取 modal−10（=40）、FAB 取 modal−9（=41）：低于模态层、高于状态栏/停靠层，
 * 且「FAB 高于面板」的现状语义不变（面板 10001 < FAB 10002 → 40 < 41）。
 */
export const CAPTURE_PANEL_Z_INDEX = "calc(var(--layer-modal, 50) - 10)" as const;
export const CAPTURE_ENTRY_Z_INDEX = "calc(var(--layer-modal, 50) - 9)" as const;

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

function createActionButton(doc: Document, kind: MobileCaptureKind, label: string, run: MobileCaptureRunner): HTMLButtonElement {
  const button = createEl("button");
  button.type = "button";
  button.textContent = label;
  button.setAttribute(CAPTURE_ACTION_ATTR, kind);
  button.setAttribute("aria-label", label);
  button.className = "sl-capture-action";
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    run(kind);
  });
  return button;
}

function mountEntry(doc: Document, run: MobileCaptureRunner): void {
  safeRemove(doc);
  const panel = createDiv();
  panel.id = PANEL_ID;
  panel.setAttribute(CAPTURE_PANEL_ATTR, "capture");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", t("features.capture.e0bf88c1"));
  panel.hidden = true;
  panel.className = "sl-capture-panel";
  const hint = createDiv();
  hint.textContent = t("features.capture.19ef9f30");
  hint.className = "sl-capture-hint";
  panel.appendChild(hint);
  const row = createDiv();
  row.className = "sl-capture-actions";
  for (const action of ACTIONS) {
    row.appendChild(createActionButton(doc, action.kind, action.label, run));
  }
  panel.appendChild(row);

  const entry = createEl("button");
  entry.id = ENTRY_ID;
  entry.type = "button";
  entry.textContent = t("features.capture.c3f8933d");
  entry.setAttribute(CAPTURE_ENTRY_ATTR, "capture");
  entry.setAttribute("aria-label", t("features.capture.c3f8933d"));
  entry.setAttribute("title", t("features.capture.c3f8933d"));
  const size = CAPTURE_ENTRY_SIZE;
  entry.className = "sl-capture-entry";
  entry.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    panel.hidden = !panel.hidden;
  });

  doc.body.appendChild(panel);
  doc.body.appendChild(entry);
  (window as unknown as Record<string, unknown>).__SL_CAPTURE_ENTRY__ = {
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
  const doc = activeDocument;
  const runner: MobileCaptureRunner =
    run ??
    ((kind) => {
      (window as unknown as Record<string, unknown>).__SL_CAPTURE_ENTRY_LAST__ = { kind, at: Date.now() };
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
