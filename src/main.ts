import { asTFile } from "./core/util/tfile";
import { Plugin, Notice, requestUrl } from "obsidian";
import { DOMAIN_FLAGS, createDefaultSettings, type DomainFlag, type SunlightSettings } from "./core/settings/schema";
import { loadSettings, migrateSettings } from "./core/settings/migrate";
import { planForSettings, reloadRequiredFlags, type RegistrationPlan } from "./core/settings/gating";
import { EventBus } from "./core/event-bus/bus";
import { SunlightSettingTab } from "./core/settings/tab";
import { PreferenceAdapter, createFilePreferenceStorage } from "./core/prefs";
import { detectLocale, setLocale, t } from "./core/i18n/index";
import { createStatusBar, updateStatusBar } from "./core/view-kit/status-bar";
import { detachViews, openWorkbench, viewRegistrations } from "./core/view-kit/registry";
import { detachBasesLeaves, registerSunlightBasesView } from "./features/bases-query/view";
import { attachBaseMigration } from "./features/bases-query/base-migrate";
import { attachQueryBlocks } from "./features/bases-query/query-block-live";
import { runQueryFromActiveFile } from "./features/bases-query/run-query";
import { attachTaskTable, type TaskTableAttachment } from "./features/tasks/table/table-view";
import { registerNewTaskCommand } from "./features/tasks/new-task-command";
import { registerCaptureCommands } from "./features/capture/commands";
import { attachLibraryView, detachLibrary } from "./features/library/library-view";
import { attachFolderTemplates } from "./features/automation/folder-templates";
import { attachSaveHook } from "./features/automation/save-hook";
import { attachJournalMode, createJournalWeatherProvider, openTodayJournal, registerJournalPeriodCommands, registerWritebackJournalCommand } from "./features/journal/commands";
import { configureWeatherTransport } from "./features/journal/weather";
import { attachJournalMobileCss } from "./features/journal/mobile-css";
import { attachFollowup, detachFollowup } from "./features/crm/followup-view";
import { JOURNAL_COMMAND_NAMES } from "./features/journal/journal-ops";
import { attachBrokenCitations, type BrokenCitationsAttachment } from "./features/research/broken-citations";
import { registerOutlineCommand } from "./features/research/outline-command";
import { registerReferenceCommand } from "./features/research/reference-command";
import { registerNewProjectCommand } from "./features/projects/command";
import { attachPdfAnnotView, type MarginAttachment } from "./features/pdf-annot/margin-view";
import { registerBatchNotesCommand } from "./features/pdf-annot/batch-command";
import { registerPdfWritebackCommand } from "./features/pdf-annot/writeback-command";
import { confirmBatchNotes } from "./features/pdf-annot/batch-modal";
import { registerControlRoomCommand } from "./features/canvas-room/templates";
import { attachCanvasNodeOpen } from "./features/canvas-room/open-node";
import { attachCanvasTouch, type CanvasTouchAttachment } from "./features/canvas-room/touch";
import { attachCanvasQuarantine, type CanvasQuarantineAttachment } from "./features/canvas-room/quarantine";
import { attachWebclip, type WebclipAttachment } from "./features/webclip/view";
import { attachLifeOs, type LifeOsAttachment } from "./features/life-os/view";
import { registerNewLedgerEntryCommand } from "./features/life-os/ledger-command";
import { registerSetBudgetCommand } from "./features/life-os/budget-command";
import { createNetworkGuard, type NetworkGuard } from "./features/life-os/network-guard";
import { appendOuraDecision } from "./features/life-os/product";
import type { OuraDirectDecision } from "./features/life-os/oauth";

/**
 * Sunlight 装配层（≤120 行）：只做注册与门控，不写业务。
 * P-09 只注册一个视图（sunlight-workbench）和一个命令（sunlight:open-workbench）；
 * 任务表格/看板/甘特视图与命令归后续卡片（P-15/P-16），本卡不注册占位。
 * flag 的展示入口只有设置页：14 个 flag 各一行开关，data-flag 仅在开启时写（A3）。
 */
export default class SunlightPlugin extends Plugin {
  settings: SunlightSettings = createDefaultSettings();
  readOnly = false;
  settingsChangeCount = 0;
  /**
   * P-65 · Oura 直连的唯一出网封装（`NetworkGuard`）：设置页二次确认、证据探针都读同一实例。
   * `requestUrl` 只在本装配层注入（NetworkGuard + 天气传输；全仓扫描白名单见
   * `tests/unit/repo-network-allowlist.spec.ts`）。
   */
  ouraGuard: NetworkGuard = createNetworkGuard({ getSettings: () => this.settings.privacy });
  /**
   * B4 · automation `{{weather}}` 的注入点（与日记新建共用同一 provider）。
   * 每次调用重新读当前 settings，避免外部变更后持有旧对象。
   */
  weatherProvider = async (): Promise<string> => createJournalWeatherProvider(this.settings)();
  private tab: SunlightSettingTab | null = null;
  private statusEl: HTMLElement | null = null;
  private reloadTimer: number | null = null;
  private taskTable: TaskTableAttachment | null = null;
  private brokenCitations: BrokenCitationsAttachment | null = null;
  private pdfAnnot: MarginAttachment | null = null;
  private canvasTouch: CanvasTouchAttachment | null = null;
  private canvasQuarantine: CanvasQuarantineAttachment | null = null;
  private webclip: WebclipAttachment | null = null;
  private lifeOs: LifeOsAttachment | null = null;
  /** T34：表格/设置页共用的偏好适配器（views/enums/customFields）。延迟到 onload 创建，避免加载前摸 adapter。 */
  prefs?: PreferenceAdapter;
  /** 上一次装配时的 flag 快照：设置页改动后用它算出「需要重载」的域。 */
  private lastFlags: Record<DomainFlag, boolean> | null = null;

  override async onload(): Promise<void> {
    await this.applyLoadedSettings();
    this.prefs = new PreferenceAdapter(createFilePreferenceStorage(this.app.vault.adapter, { configDir: this.app.vault.configDir }));
    // C 批：读取设置后按平台语言切语言包（en 以 moment.locale() 开头 en 时启用；否则 zh-CN）。
    setLocale(detectLocale());
    // P-65：把真实 requestUrl 注入 NetworkGuard（唯一出网封装）。默认两开关都 false 时它一次都不发。
    this.ouraGuard = createNetworkGuard({
      getSettings: () => this.settings.privacy,
      transport: (request) => this.ouraTransport(request),
    });
    // B4：天气也只在 `networkEnabled=true` 且 `weatherCity` 可解析时才走到这里（fetchWeather 内部门控）。
    configureWeatherTransport(async (url) => {
      const response = await requestUrl({ url, throw: false });
      let json: unknown = null;
      try {
        json = response.json;
      } catch {
        json = null;
      }
      return { status: response.status, text: response.text, json };
    });
    // C-03 §4.4：命令/视图/钩子只按本次 flag 计算一次；未开启的域在 onload 里根本不注册。
    const plan: RegistrationPlan = planForSettings(this.settings);
    this.lastFlags = { ...this.settings.flags };
    for (const view of viewRegistrations(this)) {
      this.registerView(view.type, view.create);
    }
    this.addCommand({ id: "open-workbench", name: "打开工作台", callback: () => void openWorkbench(this) });
    this.addRibbonIcon("sun", t("core.ribbon.workbench"), () => void openWorkbench(this));
    if (plan.basesQuery) {
      registerSunlightBasesView(this);
      attachBaseMigration(this); attachQueryBlocks(this);
      this.addCommand({ id: "run-query", name: "运行查询", callback: () => void runQueryFromActiveFile(this) });
    }
    if (plan.library) {
      attachLibraryView(this);
    }
    // P-15 装配：任务表格视图 + `open-task-table` 命令 + 事件总线/撤销栈（业务全在 features/tasks/table）。
    if (plan.tasks) {
      this.taskTable = attachTaskTable(this);
      // G2-04 装配：契约命令 `new-task`（D1 §6）→ Modal → `tasks/<标题>.md`（模板在 features/tasks）。
      registerNewTaskCommand(this);
    } else {
      // 审计 p0b F2：tasks 关闭时不注册表格，也不能把上一次运行的 `__SL_TASK_TABLE__` 留给
      // 其他域（capture/lifeOs 读的是本进程内存总线）。
      delete (window as unknown as Record<string, unknown>).__SL_TASK_TABLE__;
    }
    // 无任务表格时仍给 capture/lifeOs 一条总线，避免下游拿到 null。
    const bus = this.taskTable?.bus ?? new EventBus();
    // P-36 装配：文件夹模板 + 保存钩子（业务全在 features/automation）。
    if (plan.automation) {
      attachFolderTemplates(this);
      attachSaveHook(this);
    }
    if (plan.capture) {
      registerCaptureCommands(this, bus, {
        // P1a：`requestUrl` 仍在装配层注入（全仓出网白名单只认 main.ts），capture 内核只收函数。
        request: async (url) => {
          const response = await requestUrl({ url, throw: false });
          return { status: response.status, text: response.text };
        },
      });
    }
    this.tab = new SunlightSettingTab(this); this.addSettingTab(this.tab);
    this.statusEl = createStatusBar(this, this);
    // P-40 装配：今天日记的打开命令只在这里注册一次（业务在 features/journal/open.ts）；写回命令沿用 P-39。
    if (plan.journal) {
      this.addCommand({ id: "open-journal", name: t(JOURNAL_COMMAND_NAMES.openToday), callback: () => void openTodayJournal(this, this.statusEl) });
      registerWritebackJournalCommand(this, this.statusEl);
      // N3：年/月日记入口（用户拍板「做年、月、日」；日仍是 open-journal）。
      registerJournalPeriodCommands(this, this.statusEl);
      // P-41 装配：onLayoutReady 判 PN 模式（handoff 时命令名加「（只读）」）＋ 窄屏日记正文行高/溢出守卫。
      attachJournalMode(this);
      attachJournalMobileCss(this);
    }
    // P-45 装配：断链行内标记 + 状态栏计数（业务在 features/research/broken-citations）。
    if (plan.research) {
      this.brokenCitations = attachBrokenCitations(this);
      // P1e：研究大纲入口（把 outline-panel 的解析接到命令面板）。
      registerOutlineCommand(this);
      // completeness P1-research：参考文献重建入口（正文 @citekey → ## 参考文献，C-01/C-04）。
      registerReferenceCommand({
        app: {
          vault: {
            getMarkdownFiles: () => this.app.vault.getMarkdownFiles(),
            adapter: this.app.vault.adapter,
            processPath: (path, fn) => {
              const file = asTFile(this.app.vault.getAbstractFileByPath(path));
              if (file === null) {
                return Promise.reject(new Error(`missing file: ${path}`));
              }
              return this.app.vault.process(file, fn);
            },
          },
          metadataCache: this.app.metadataCache,
          workspace: this.app.workspace,
        },
        settings: this.settings,
        addCommand: (command) => this.addCommand(command),
        notice: (message) => new Notice(message),
        events: { emit: (name, input) => bus.emit(name, input) },
      });
    }
    if (plan.projects) {
      // P1e：项目模板创建入口（把 project-template 的 newProject 接到命令面板）。
      registerNewProjectCommand(this);
    }
    // P-52 装配：`flags.pdfAnnot=true` 才注册 `sunlight-pdf-margin` 视图 + `open-pdf-annotations` 命令
    // （门控仍走 P-51 的 `attachPdfAnnot()`：视图/命令/设置段三处同一入口，C-03 §4.4）。
    if (plan.pdfAnnot) {
      this.pdfAnnot = attachPdfAnnotView(this);
      // completeness P1-pdf-batch：批量文献笔记入口（当前文件夹 PDF → dry-run → 确认 → 20/批）。
      registerBatchNotesCommand({
        app: this.app,
        settings: this.settings,
        addCommand: (command) => this.addCommand(command),
        notice: (message) => new Notice(message),
        confirm: (preview) => confirmBatchNotes(this.app, preview),
        bus,
      });
      // DEFERRED-11：导出当前 PDF 的批注副本（只写 .annotated.pdf + .bak，永不改原 PDF）。
      registerPdfWritebackCommand({
        app: this.app,
        addCommand: (command) => this.addCommand(command),
      });
    }
    // P-56 装配：命令「新建文章控制室」+ 画布 `file` 节点双击（开笔记 + 写反链）+ 触控命中区/手势分离
    // （业务全在 features/canvas-room，装配层只登记一次）。
    if (plan.canvasRoom) {
      registerControlRoomCommand(this);
      attachCanvasNodeOpen(this);
      this.canvasTouch = attachCanvasTouch(this);
      // P-57 装配：坏画布隔离（坏 JSON 画布打不开、file-open 不触发，检测点在 vault modify/create
      // → `.bad` + `.err.json` → 错误码/「恢复自 .bad」错误面）；
      // 写盘冲突判定不在这里做（guard 只在写入瞬间做，见 features/canvas-room/write-canvas.ts）。
      this.canvasQuarantine = attachCanvasQuarantine(this);
    }
    // P-60 装配：`flags.webclip=true` 才注册 `sunlight-webclip` 视图、`open-webclip`/`clip-clipboard`
    // 命令与 `obsidian://sunlight` 协议入口（三处同一门控，C-03 §4.4）。
    this.webclip = attachWebclip(this);
    // P-64 装配：`flags.lifeOs=true` 才注册 `sunlight-lifeos` 视图 + 「打开 Life OS」「记录睡眠」两条命令
    // （三处同一门控，C-03 §4.4；业务全在 features/life-os）。P-65 同门控再注册「导入 Oura 导出」。
    this.lifeOs = attachLifeOs(this, bus);
    // completeness B2：逐笔账本入口（`Ledger/<date>-<slug>.md` + 自动分类/收入），同一 lifeOs 门控。
    if (plan.lifeOs) {
      registerNewLedgerEntryCommand(this);
      registerSetBudgetCommand(this);
    }
    // P-68 装配：注册 `sunlight-followup` 视图 + `open-followup` 命令（「该联系谁」CRM 提醒与纠错）。
    if (plan.crm) {
      attachFollowup(this);
    }
  }

  override onunload(): void {
    configureWeatherTransport(null);
    if (this.reloadTimer !== null) {
      window.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    detachViews(this);
    detachBasesLeaves(this.app);
    this.taskTable?.detach(); detachLibrary(this.app);
    this.brokenCitations?.detach();
    this.brokenCitations = null;
    // P-52：detachLeavesOfType + 反注册（C-02 §2.6）。
    this.pdfAnnot?.detach();
    this.pdfAnnot = null;
    this.canvasTouch?.detach();
    this.canvasTouch = null;
    this.canvasQuarantine?.detach();
    this.canvasQuarantine = null;
    this.webclip?.detach();
    this.webclip = null;
    this.lifeOs?.detach();
    this.lifeOs = null;
    // P-68：关掉「该联系谁」leaf（C-02 §2.6）。
    detachFollowup(this.app);
    this.taskTable = null;
    this.statusEl?.remove();
    this.statusEl = null;
    this.tab = null;
  }

  /** A2：外部改 data.json 时重读；300ms 防抖（ST05），只重建受影响分组。 */
  override onExternalSettingsChange(): void {
    if (this.reloadTimer !== null) {
      window.clearTimeout(this.reloadTimer);
    }
    this.reloadTimer = window.setTimeout(() => {
      this.reloadTimer = null;
      void this.reloadSettings();
    }, 300);
  }

  /** 设置页每次改动立即写盘（不在 onunload 里存）。 */
  async saveSettings(): Promise<void> {
    if (this.readOnly) {
      return;
    }
    this.settings = migrateSettings(JSON.parse(JSON.stringify(this.settings))).settings;
    await this.saveData(this.settings);
    this.applyFlagSideEffects();
  }

  /**
   * P-65 · Oura 直连的真正出网注入点：只有 `NetworkGuard` 放行后才走到这里。
   * 全仓 `requestUrl(` 调用白名单 = 本文件（装配注入）+ `features/webclip/mobile-import.ts`（P-60/P-61
   * 既有调用点）；白名单常量与扫描断言见 `tests/unit/repo-network-allowlist.spec.ts`。
   */
  private async ouraTransport(request: {
    readonly url: string;
    readonly method: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  }): Promise<{ status: number; text: string }> {
    const response = await requestUrl({
      url: request.url,
      method: request.method,
      ...(request.headers === undefined ? {} : { headers: { ...request.headers } }),
      ...(request.body === undefined ? {} : { body: request.body }),
      throw: false,
    });
    return { status: response.status, text: response.text };
  }

  /** P-65 · `enableOuraDirect({confirm:true})` 成功后把 ADR-17 追加进库内 `DECISIONS.md`。 */
  async recordOuraDecision(decision: OuraDirectDecision): Promise<string> {
    return appendOuraDecision(this.app, decision);
  }

  private async applyLoadedSettings(): Promise<void> {
    const result = await loadSettings(this);
    this.settings = result.settings;
    this.readOnly = result.code === "SL-SET-002";
    for (const warning of result.warnings) {
      console.warn(`[sunlight] ${warning}`);
    }
    (window as unknown as Record<string, unknown>).__SL_SETTINGS__ = this.settings;
  }

  private async reloadSettings(): Promise<void> {
    const before = JSON.stringify(this.settings);
    const previousFlags = { ...this.settings.flags };
    const result = await loadSettings(this);
    this.settings = result.settings;
    this.readOnly = result.code === "SL-SET-002";
    for (const warning of result.warnings) {
      console.warn(`[sunlight] ${warning}`);
    }
    (window as unknown as Record<string, unknown>).__SL_SETTINGS__ = this.settings;
    this.applyFlagSideEffects();
    this.tab?.applyExternalChange(previousFlags);
    if (JSON.stringify(this.settings) === before) {
      return;
    }
    this.settingsChangeCount += 1;
    this.app.workspace.trigger("sunlight:settings-changed", { settings: this.settings });
  }

  private applyFlagSideEffects(): void {
    if (this.statusEl) {
      updateStatusBar(this.statusEl, this);
    }
    const previous = this.lastFlags;
    this.lastFlags = { ...this.settings.flags };
    // C-03 §4.4：命令/视图已按 flag 物理注册，运行期无法反注册 → 提示重载（重载后按新 plan 装配）。
    if (previous !== null) {
      const changed = reloadRequiredFlags(previous, this.settings.flags);
      if (changed.length > 0) {
        new Notice(t("core.settings.b983b86d", { v0: changed.join("、") }));
      }
    }
    // 命令/视图/设置页读同一份 settings.flags：这里只做一致性日志，不做副本。
    (window as unknown as Record<string, unknown>).__SL_FLAG_SNAPSHOT__ = {
      domainFlags: DOMAIN_FLAGS.length,
      enabled: DOMAIN_FLAGS.filter((flag) => this.settings.flags[flag]).length,
      pendingReload: previous === null ? [] : reloadRequiredFlags(previous, this.settings.flags),
    };
  }
}
