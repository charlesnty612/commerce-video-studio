import { drama } from './drama.mjs';
import { apparel } from './apparel.mjs';
import { ugc } from './ugc.mjs';
import { talking_head } from './talking_head.mjs';
import { beauty } from './beauty.mjs';
import { snacks_daily } from './snacks_daily.mjs';
import { store_visit } from './store_visit.mjs';
import { template } from './template.mjs';

/** 8 大场景静态剧本模板：人物关系、冲突点、镜头结构与话术按场景/玩法差异化。 */
export const SCRIPT_VARIANTS = {
  drama,
  apparel,
  ugc,
  talking_head,
  beauty,
  snacks_daily,
  store_visit,
  template,
};
