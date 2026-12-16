export const hostApi = window.miniapp ?? window.mcode?.miniapp ?? null;

export const state = {
  tab: 'home', // 'home' | 'templates' | 'works' | 'workspace'
  step: 1, // 1 | 2 | 3
  templateFilter: '全部',
  scenes: [],
  dramaTemplates: [],
  dramaVoices: [],
  dramaSfxPresets: [],
  dramaStudio: null,
  presets: [],
  customTemplates: [],
  projects: [],
  jobs: [],
  batches: [],
  ipAvatarStyles: [],
  ipStudio: { open: false, sourcePhotos: [], voiceSample: null, candidates: [], selectedIndex: 0, styleId: 'studio_founder', name: '', personaNotes: '', generatePosePack: false },
  editingIpAssetId: '',
  tiers: [],
  postProductionOptions: null,
  capabilities: null,
  currentProject: null,
  showSafeZone: true,
  busyAction: '',
  batchCsvDraft: '',
  storageStats: null,
  analyticsSummary: null,
  carouselTheme: 'warm',
  platformCopyTab: 'douyin',
  platformCopyCache: {},
  worksFilter: { q: '', scene: '', platform: '', status: '', campaignId: '' },
  autopilotDraft: { productName: '', sellingPoints: '', sceneIds: ['talking_head', 'ugc'], ipAvatarAssetId: '', brandAssetId: '', includeCarouselCards: true, carouselTheme: 'warm' },
  lastCampaign: null,
  projectPrefs: {}, // 本地已确认、但后端可能尚未落库的字段（productionMode / workflowChoice / selectedPitchId 等）
  shotHints: {}, // 按项目保存的分镜运镜指引，避免后端裁剪字段后编辑内容丢失
};

/** 这些字段以本地最新操作为准，其余字段只在后端缺失时补位。 */
export const LOCAL_FIRST_KEYS = ['selectedPitchId', 'productionMode', 'workflowChoice'];

export const SPEAKING_CHARS_PER_SEC = 4.5;

export const SCENE_SVGS = {
  drama: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5l5 2.5-5 2.5v-5z" fill="currentColor"/></svg>',
  template: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 8h12l-1 12H7L6 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg>',
  apparel: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 4l3 2 3-2 4 3-2 4-2-1v10H9V10l-2 1-2-4 4-3z"/></svg>',
  store: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 9l2-4h12l2 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9z"/><path d="M6 13v7h12v-7"/></svg>',
  mic: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  leaf: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 5c-7 0-12 4-12 11 4 0 10-2 12-11z"/><path d="M7 16c-1 2-2 3-3 4"/></svg>',
  snack: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="12" height="16" rx="2"/><path d="M9 9h6M9 13h6"/></svg>',
  beauty: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="8" y="8" width="8" height="12" rx="2"/><path d="M10 4h4v4h-4z"/></svg>',
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */


let renderHandler = null;

export function registerRenderer(fn) {
  renderHandler = typeof fn === 'function' ? fn : null;
}

export function render() {
  if (renderHandler) renderHandler();
}
