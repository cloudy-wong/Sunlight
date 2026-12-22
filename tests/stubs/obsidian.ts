/**
 * Minimal `obsidian` module stub for Node unit tests (established during sunlight-maker T00).
 * Only the symbols imported by tested modules need runtime values; UI classes are inert bases.
 */
export class ItemView {
  app: any;
  leaf: any;
  contentEl: any;
  containerEl: any;
  constructor(leaf?: any) {
    this.leaf = leaf;
    this.app = leaf?.app;
    this.contentEl = makeEl();
    this.containerEl = makeEl();
  }
  getViewType(): string { return ""; }
  getDisplayText(): string { return ""; }
  registerEvent(_e: any): void {}
  registerDomEvent(_t: any, _n: any, _h: any): void {}
  registerInterval(_n: number): number { return _n; }
}

export class Modal {
  app: any;
  contentEl: any;
  modalEl: any;
  titleEl: any;
  constructor(app?: any) {
    this.app = app;
    this.contentEl = makeEl();
    this.modalEl = makeEl();
    this.titleEl = makeEl();
  }
  open(): void {}
  close(): void {}
  onOpen(): void {}
  onClose(): void {}
}

export class PluginSettingTab {
  app: any;
  plugin: any;
  containerEl: any;
  constructor(app?: any, plugin?: any) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = makeEl();
  }
  display(): void {}
  hide(): void {}
}

export class Setting {
  constructor(_container?: any) {}
  setName(_n: string): this { return this; }
  setDesc(_d: string): this { return this; }
  setClass(_c: string): this { return this; }
  setHeading(): this { return this; }
  addText(_cb: any): this { return this; }
  addTextArea(_cb: any): this { return this; }
  addToggle(_cb: any): this { return this; }
  addDropdown(_cb: any): this { return this; }
  addButton(_cb: any): this { return this; }
  addExtraButton(_cb: any): this { return this; }
  addSlider(_cb: any): this { return this; }
}

export class Notice {
  constructor(_message?: any, _timeout?: number) {}
  setMessage(_m: string): this { return this; }
  hide(): void {}
}

export class TFile {}
export class TFolder {}
export class MarkdownView {}
export class TextFileView {}
export class FileView {}
export class WorkspaceLeaf {}
export class Component {}
export class Events {}
export class Menu {
  constructor() {}
  addItem(_cb: any): this { return this; }
  addSeparator(): this { return this; }
  showAtMouseEvent(_e: any): void {}
  showAtPosition(_p: any): void {}
  hide(): void {}
}
export class MenuItem {
  setTitle(_t: string): this { return this; }
  setIcon(_i: string): this { return this; }
  onClick(_cb: any): this { return this; }
  setDisabled(_d: boolean): this { return this; }
}
export class ButtonComponent {
  buttonEl: any = makeEl();
  constructor(_container?: any) {}
  setButtonText(_t: string): this { return this; }
  setIcon(_i: string): this { return this; }
  onClick(_cb: any): this { return this; }
  setCta(): this { return this; }
  setDisabled(_d: boolean): this { return this; }
  setTooltip(_t: string): this { return this; }
}
export class TextComponent {
  inputEl: any = makeEl();
  constructor(_container?: any) {}
  setValue(_v: string): this { return this; }
  setPlaceholder(_p: string): this { return this; }
  onChange(_cb: any): this { return this; }
}
export class DropdownComponent {
  selectEl: any = makeEl();
  constructor(_container?: any) {}
  addOption(_v: string, _t: string): this { return this; }
  addOptions(_o: Record<string, string>): this { return this; }
  setValue(_v: string): this { return this; }
  onChange(_cb: any): this { return this; }
}
export class ToggleComponent {
  toggleEl: any = makeEl();
  constructor(_container?: any) {}
  setValue(_v: boolean): this { return this; }
  onChange(_cb: any): this { return this; }
}
export class ExtraButtonComponent {
  extraSettingsEl: any = makeEl();
  constructor(_container?: any) {}
  setIcon(_i: string): this { return this; }
  onClick(_cb: any): this { return this; }
  setTooltip(_t: string): this { return this; }
}
export class AbstractInputSuggest<T = unknown> {
  constructor(_app?: any, _inputEl?: any) {}
  close(): void {}
}
export class Keymap {}
export class MarkdownRenderer {
  static render(_app: any, _md: string, _el: any, _src: string, _ctx: any): Promise<void> { return Promise.resolve(); }
}
export class TAbstractFile {}
export class Vault {}
export class MetadataCache {}
export class Workspace {}
export class App {}
export class FileSystemAdapter {}
export class Platform {}
export class PlatformEx {}
export function setIcon(el: any, iconId: string): void {
  if (el && typeof el.setAttribute === "function") el.setAttribute("data-icon", iconId);
}
export function setTooltip(_el: any, _text: string, _pos?: string): void {}
export function normalizePath(p: string): string { return p.replace(/\\/g, "/"); }
export function debounce<T extends (...a: any[]) => any>(fn: T, _ms?: number): T { return fn; }
export function moment(_d?: any): any {
  const m: any = {
    format: () => "2026-01-01",
    isValid: () => true,
    toDate: () => new Date(),
    valueOf: () => 0,
    locale: () => m,
    startOf: () => m,
    endOf: () => m,
    add: () => m,
    subtract: () => m,
    diff: () => 0,
    isoWeek: () => 1,
    year: () => 2026,
    month: () => 0,
    date: () => 1,
    day: () => 0,
  };
  return m;
}
export function requestUrl(_req: any): Promise<any> {
  return Promise.resolve({ status: 0, text: "", json: null, arrayBuffer: new ArrayBuffer(0) });
}
export function sanitizeHTMLToDom(_html: string): any { return makeEl(); }
function parseYamlScalar(raw: string): any {
  const s = raw.trim();
  if (s === "" ) return "";
  if (s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((part) => parseYamlScalar(part));
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try { return JSON.parse(s); } catch { /* fall through */ }
    }
    return s.slice(1, -1);
  }
  return s;
}

export function parseYaml(yaml: string): any {
  const lines = String(yaml ?? "").split(/\r?\n/);
  const out: Record<string, any> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const m = /^([^\s:#][^:]*):(?:\s*(.*))?$/.exec(line);
    if (m === null) continue;
    const key = m[1].trim();
    const rest = (m[2] ?? "").trim();
    if (rest !== "") {
      out[key] = parseYamlScalar(rest);
      continue;
    }
    const items: any[] = [];
    const nested: Record<string, any> = {};
    while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]) && lines[i + 1].trim() !== "") {
      i += 1;
      const child = lines[i].trim();
      if (child.startsWith("- ")) {
        items.push(parseYamlScalar(child.slice(2)));
      } else {
        const mm = /^([^:]+):\s*(.*)$/.exec(child);
        if (mm !== null) nested[mm[1].trim()] = parseYamlScalar(mm[2]);
      }
    }
    out[key] = items.length > 0 ? items : nested;
  }
  return out;
}

function stringifyYamlScalar(v: any): string {
  if (v === null) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);
  if (s === "") return '""';
  if (/[:#\[\]{}&*!|>'"%@`]/.test(s) || s.trim() !== s || /\r|\n/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

export function stringifyYaml(v: any): string {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return "";
  const lines: string[] = [];
  for (const [key, item] of Object.entries(v)) {
    if (item === undefined) continue;
    if (Array.isArray(item)) {
      lines.push(`${key}:`);
      for (const entry of item) lines.push(`  - ${stringifyYamlScalar(entry)}`);
    } else if (item !== null && typeof item === "object") {
      lines.push(`${key}:`);
      for (const [childKey, child] of Object.entries(item as Record<string, unknown>)) {
        lines.push(`  ${childKey}: ${stringifyYamlScalar(child)}`);
      }
    } else {
      lines.push(`${key}: ${stringifyYamlScalar(item)}`);
    }
  }
  return lines.join("\n");
}
export function getLinkpath(link: string): string { return link; }
export function getFrontMatterInfo(_content: string): any { return { frontmatter: "", contentStart: 0 }; }
export function addIcon(_name: string, _svg: string): void {}

function makeEl(): any {
  const el: any = {
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    children: [],
    empty() {},
    addClass() {},
    removeClass() {},
    setText() {},
    appendChild(c: any) { el.children.push(c); return c; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    setAttribute() {},
    getAttribute() { return null; },
    remove() {},
    focus() {},
  };
  return el;
}

export function getIconIds(): string[] {
  return ["circle", "loader", "ban", "check", "x", "flame", "arrow-up", "minus", "arrow-down"];
}
