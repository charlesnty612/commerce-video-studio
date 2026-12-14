/**
 * 创意脚本与提示词引擎统一门面（v3.0 模块化拆分）。
 *
 * 实际实现按职责拆分至：
 * - ./creative/dna.mjs      — 口播节奏校验、Product DNA 推断、4 张创意企划卡与共享场景元数据
 * - ./creative/scripts.mjs  — 8 大场景 × 多玩法差异化脚本生成与字数压缩
 * - ./creative/prompts.mjs  — 锁品首/尾帧图片提示词与双轨视频提示词编译
 */
export {
  SPEAKING_CHARS_PER_SEC,
  evaluateShotPacing,
  evaluateProjectPacing,
  buildDeterministicProductDna,
  buildCreativePitches,
} from './creative/dna.mjs';

export { buildSceneWorkflowScript } from './creative/scripts.mjs';

export { compileImagePrompt, compileVideoPrompt } from './creative/prompts.mjs';
