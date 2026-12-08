// Sunlight · ui-gap/D · 工作台 14 个域的标题/描述键（单一来源，设置页与工作台共用标题键）。
//
// 标题：复用设置页已有的 core.settings.* 标题键（与 SunlightSettingTab 同一组键，行为不变）。
// 描述：core.domain.<flag>.desc（zh-CN.json 新增 14 键，值 = 各域一句真实描述）。
import type { DomainFlag } from "../settings/schema";

export const DOMAIN_TITLE_KEYS: Record<DomainFlag, string> = {
  tasks: "core.settings.3172b317",
  basesQuery: "core.settings.08836609",
  capture: "core.settings.74a2bb72",
  journal: "core.settings.bf50d671",
  projects: "core.settings.22336e6b",
  automation: "core.settings.90e4e9bd",
  library: "core.settings.68e16b6c",
  research: "core.settings.b31c66f6",
  docs: "core.settings.10691272",
  lifeOs: "core.settings.8691e14b",
  crm: "core.settings.2a13d05e",
  webclip: "core.settings.a6d663a3",
  pdfAnnot: "core.settings.6e5bd707",
  canvasRoom: "core.settings.a87b0e28",
};

export const DOMAIN_DESC_KEYS: Record<DomainFlag, string> = {
  tasks: "core.domain.tasks.desc",
  basesQuery: "core.domain.basesQuery.desc",
  capture: "core.domain.capture.desc",
  journal: "core.domain.journal.desc",
  projects: "core.domain.projects.desc",
  automation: "core.domain.automation.desc",
  library: "core.domain.library.desc",
  research: "core.domain.research.desc",
  docs: "core.domain.docs.desc",
  lifeOs: "core.domain.lifeOs.desc",
  crm: "core.domain.crm.desc",
  webclip: "core.domain.webclip.desc",
  pdfAnnot: "core.domain.pdfAnnot.desc",
  canvasRoom: "core.domain.canvasRoom.desc",
};
