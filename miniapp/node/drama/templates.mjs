/**
 * v3.4 短剧带货模板库与编剧节奏引擎（纯 ESM、零外部依赖）。
 *
 * 设计目标：
 * 1) 面向小白用户：开箱即用 5 套高频转化短剧套路，默认配好 2 人卡司、默认音色、默认场景与 30s 三幕分段（8s + 12s + 10s）。
 * 2) 面向 H3 分段一致性：每段显式声明 `transitionStrategy`（opening_collection / chain_last_frame / cut_collection）与情绪音效。
 * 3) 面向完播与转化：内置 4.5 字/秒口播红绿灯校验、一键精简台词、以及“前 8s 强冲突不露货 → 中段道具反转 → 尾段挂车”植入节奏检查。
 */

export const DRAMA_SPEAKING_CPS = 4.5;
const NON_SPEAKABLE_RE = /[\s\p{P}\p{S}]/gu;

export const DRAMA_VOICE_PRESETS = Object.freeze([
  { id: 'female-shaonv', label: '爽朗女主（年轻清亮）', roleHint: '女主 / 职场新人' },
  { id: 'female-yujie', label: '犀利闺蜜 / 霸气御姐', roleHint: '闺蜜 / 主管 / 挑刺角色' },
  { id: 'female-tianmei', label: '温柔宝妈（亲和自然）', roleHint: '宝妈 / 邻居 / 好物分享' },
  { id: 'female-chengshu', label: '挑剔婆婆 / 成熟长辈', roleHint: '婆婆 / 资深前辈' },
  { id: 'male-qn-qingse', label: '年轻男主（清爽真实）', roleHint: '相亲对象 / 男友 / 同事' },
  { id: 'male-qn-jingying', label: '沉稳霸总 / 专业旁白', roleHint: '老板 / 旁白解说' },
]);

export const DRAMA_TEMPLATES = Object.freeze([
  {
    id: 'bestie_twist',
    title: '闺蜜反差打脸',
    badge: '美妆个护爆款',
    tagline: '闺蜜炫耀大牌嘲讽我，结果当场被我的平替效果惊呆求链接',
    categories: ['美妆护肤', '个护香氛', '饰品穿搭'],
    coverGradient: 'linear-gradient(135deg, #ff6b6b 0%, #ff8e53 100%)',
    coverEmoji: '💅',
    totalDuration: 30,
    segmentPlan: [8, 12, 10],
    defaultScene: {
      name: '闺蜜下午茶卡座',
      locationAnchor: '暖光网红奶茶店靠窗卡座，木质桌面，浅米色柔光背景，景深柔和',
      lightingAnchor: '柔和自然侧逆光，肤色通透自然，暖调电影质感',
    },
    defaultCast: [
      {
        id: 'cast_lead',
        role: 'protagonist',
        name: '林晚（女主）',
        persona: '表面低调、实则精明的省钱达人',
        appearance: '25岁中国年轻女性，自然黑茶色中长发，淡妆清透',
        outfitAnchor: '米白色针织开衫，简约金色耳钉',
        voiceId: 'female-shaonv',
        emotionDefault: 'confident',
        subtitleColor: '#FFFFFF',
      },
      {
        id: 'cast_rival',
        role: 'rival',
        name: '茜茜（嘴硬闺蜜）',
        persona: '爱面子的大牌控，嘴硬心软容易被种草',
        appearance: '26岁中国年轻女性，微卷长发，精致妆容',
        outfitAnchor: '酒红色修身西装外套，珍珠项链',
        voiceId: 'female-yujie',
        emotionDefault: 'surprised',
        subtitleColor: '#FFE066',
      },
    ],
    acts: [
      {
        id: 'act1_hook',
        title: '冲突抓人（不露货）',
        durationSec: 8,
        productVisible: false,
        transitionStrategy: 'opening_collection',
        bgmMood: 'tense',
        sfxCue: 'whoosh',
        cameraHint: '双人中近景切闺蜜挑眉特写，快节奏推进',
        visualTemplate: '奶茶店卡座里，{{rival}}把大牌包装往桌上一放，皱眉盯着{{lead}}一脸不信，{{lead}}淡定微笑',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'angry', text: '你不会真信几十块的东西能打过大牌吧？别糊弄我了！' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'confident', text: '别急，你先摸一下我手背再说。' },
        ],
      },
      {
        id: 'act2_reveal',
        title: '道具反转（自然亮货）',
        durationSec: 12,
        productVisible: true,
        transitionStrategy: 'cut_collection',
        bgmMood: 'twist',
        sfxCue: 'impact',
        cameraHint: '正反打切商品在手中自然递出特写，光影与上段一致',
        visualTemplate: '{{lead}}从包里自然拿出{{product}}递给{{rival}}试用，{{rival}}上手一试眼睛瞬间瞪大，表情从怀疑变成震惊',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'surprised', text: '等等，这质地怎么比我那支还服帖？你藏哪买的？' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '就是这款{{product}}，{{sellingPoint}}，用一次你就懂了！' },
          { speakerId: 'cast_rival', type: 'os', emotion: 'surprised', text: '（内心OS：完了，我刚花冤枉钱了……）' },
        ],
      },
      {
        id: 'act3_cta',
        title: '情绪种草（丝滑挂车）',
        durationSec: 10,
        productVisible: true,
        transitionStrategy: 'chain_last_frame',
        bgmMood: 'upbeat',
        sfxCue: 'ding',
        cameraHint: '承接上段尾帧推向女主微笑举品特写，节奏明快',
        visualTemplate: '{{rival}}急着抢过手机要链接，{{lead}}笑着把{{product}}举到镜头前展示细节，暖光下质感通透',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'happy', text: '快把链接发我！今天还有活动吗？' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '{{priceHook}}，同款直接点左下角小黄车，晚了真没库存！' },
        ],
      },
    ],
  },
  {
    id: 'workplace_slap',
    title: '职场逆袭打脸',
    badge: '数码家电首选',
    tagline: '被同事当众质疑效率低，拿出神器 10 秒搞定全场安静',
    categories: ['数码3C', '办公好物', '小家电', '咖啡饮品'],
    coverGradient: 'linear-gradient(135deg, #3b82f6 0%, #6366f1 100%)',
    coverEmoji: '💼',
    totalDuration: 30,
    segmentPlan: [8, 12, 10],
    defaultScene: {
      name: '现代写字楼工位区',
      locationAnchor: '明亮现代玻璃幕墙办公室工位，浅灰极简办公桌，冷暖平衡自然光',
      lightingAnchor: '通透办公室自然侧光，画面干净利落，无杂乱背景',
    },
    defaultCast: [
      {
        id: 'cast_lead',
        role: 'protagonist',
        name: '陈默（效率王者）',
        persona: '冷静靠谱的职场实力派',
        appearance: '27岁中国年轻职场女性，利落低马尾，干净妆容',
        outfitAnchor: '雾霾蓝衬衫配浅灰西装裤',
        voiceId: 'female-shaonv',
        emotionDefault: 'confident',
        subtitleColor: '#FFFFFF',
      },
      {
        id: 'cast_rival',
        role: 'rival',
        name: '赵主管（质疑同事）',
        persona: '爱挑刺的急性子同事，结果秒变真香',
        appearance: '32岁中国男性，黑框眼镜，微皱眉头',
        outfitAnchor: '深藏青色立领polo衫，挂工牌',
        voiceId: 'male-qn-jingying',
        emotionDefault: 'angry',
        subtitleColor: '#FFE066',
      },
    ],
    acts: [
      {
        id: 'act1_hook',
        title: '冲突抓人（不露货）',
        durationSec: 8,
        productVisible: false,
        transitionStrategy: 'opening_collection',
        bgmMood: 'tense',
        sfxCue: 'heartbeat',
        cameraHint: '推镜头切主管拍桌质疑，再切主角淡定抬头',
        visualTemplate: '办公室工位前，{{rival}}拿着文件夹语气急促地质问{{lead}}，周围气氛紧张，{{lead}}面不改色',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'angry', text: '客户十分钟后就要看结果，你现在还没慌，来得及吗？' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'confident', text: '不用十分钟，给我三十秒就行。' },
        ],
      },
      {
        id: 'act2_reveal',
        title: '道具反转（自然亮货）',
        durationSec: 12,
        productVisible: true,
        transitionStrategy: 'cut_collection',
        bgmMood: 'twist',
        sfxCue: 'impact',
        cameraHint: '从主角手部拿起商品切到主管惊讶表情反打',
        visualTemplate: '{{lead}}从容拿起桌上的{{product}}演示操作，{{rival}}凑近一看瞬间愣住，眉头舒展露出佩服神情',
        dialogue: [
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'confident', text: '全靠这个{{product}}，{{sellingPoint}}，一步直接省一半时间。' },
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'surprised', text: '好家伙，早知道有这玩意我昨晚也不用加班到十一点了！' },
        ],
      },
      {
        id: 'act3_cta',
        title: '情绪种草（丝滑挂车）',
        durationSec: 10,
        productVisible: true,
        transitionStrategy: 'chain_last_frame',
        bgmMood: 'upbeat',
        sfxCue: 'ding',
        cameraHint: '顺接上段尾帧，主角微笑展示商品细节与口播引导',
        visualTemplate: '{{rival}}掏出手机准备下单，{{lead}}面向镜头从容举起{{product}}展示细节质感',
        dialogue: [
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '打工人的命也是命，{{priceHook}}，左下角直接拍同款！' },
        ],
      },
    ],
  },
  {
    id: 'inlaw_comeback',
    title: '婆媳反差真香',
    badge: '家居厨电高转化',
    tagline: '婆婆嫌我乱花钱买新玩意，亲手试完当天让我再买两套',
    categories: ['家居日用', '厨电清洁', '家纺收纳'],
    coverGradient: 'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)',
    coverEmoji: '🏠',
    totalDuration: 30,
    segmentPlan: [8, 12, 10],
    defaultScene: {
      name: '温馨现代客厅与开放厨房',
      locationAnchor: '整洁温馨的原木风现代家庭客厅与餐桌区，柔和自然采光',
      lightingAnchor: '明亮居家暖白光，生活气息真实自然',
    },
    defaultCast: [
      {
        id: 'cast_lead',
        role: 'protagonist',
        name: '小雅（机智儿媳）',
        persona: '温和有耐心、擅长用实际效果说话',
        appearance: '28岁中国女性，柔和扎发，亲和笑容',
        outfitAnchor: '浅杏色棉麻居家连衣裙',
        voiceId: 'female-tianmei',
        emotionDefault: 'happy',
        subtitleColor: '#FFFFFF',
      },
      {
        id: 'cast_rival',
        role: 'rival',
        name: '王阿姨（挑剔婆婆）',
        persona: '节俭挑剔，但只要真好用立刻真香夸爆',
        appearance: '55岁中国阿姨，整齐短发，表情生动',
        outfitAnchor: '浅藕荷色针织开衫配家居裤',
        voiceId: 'female-chengshu',
        emotionDefault: 'angry',
        subtitleColor: '#FFE066',
      },
    ],
    acts: [
      {
        id: 'act1_hook',
        title: '冲突抓人（不露货）',
        durationSec: 8,
        productVisible: false,
        transitionStrategy: 'opening_collection',
        bgmMood: 'tense',
        sfxCue: 'record_scratch',
        cameraHint: '客厅中景切婆婆皱眉摆手，节奏轻快有烟火气',
        visualTemplate: '客厅餐桌旁，{{rival}}叉着腰念叨快递盒太多，{{lead}}笑眯眯地拉她坐下看演示',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'angry', text: '天天买这些花里胡哨的，哪有手洗来得省钱实在？' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '妈您别生气，您亲手试一下，不好用我立马退！' },
        ],
      },
      {
        id: 'act2_reveal',
        title: '道具反转（自然亮货）',
        durationSec: 12,
        productVisible: true,
        transitionStrategy: 'cut_collection',
        bgmMood: 'twist',
        sfxCue: 'impact',
        cameraHint: '商品实操特写切婆婆由皱眉转大笑反打',
        visualTemplate: '{{lead}}递上{{product}}让{{rival}}亲自试用，效果立竿见影，{{rival}}忍不住连连点头夸赞',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'surprised', text: '哎哟真省劲儿！比我以前忙活半天还干净！' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '这就是{{product}}，{{sellingPoint}}，专门给家里省力气的！' },
        ],
      },
      {
        id: 'act3_cta',
        title: '情绪种草（丝滑挂车）',
        durationSec: 10,
        productVisible: true,
        transitionStrategy: 'chain_last_frame',
        bgmMood: 'upbeat',
        sfxCue: 'ding',
        cameraHint: '承接上段尾帧，婆媳同框微笑推荐商品',
        visualTemplate: '{{rival}}乐呵呵让{{lead}}再给姨妈家也拍一套，{{lead}}举起{{product}}面对镜头展示',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'happy', text: '快趁便宜再给我姐家也拍两套！' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '{{priceHook}}，家里刚需直接点左下角带走！' },
        ],
      },
    ],
  },
  {
    id: 'blind_date_flip',
    title: '相亲反转惊艳',
    badge: '穿搭礼盒爆款',
    tagline: '以为对方很敷衍，没想到掏出细节好物直接把气氛拉满',
    categories: ['服饰鞋包', '香氛礼盒', '零食茶饮', '珠宝配饰'],
    coverGradient: 'linear-gradient(135deg, #ec4899 0%, #8b5cf6 100%)',
    coverEmoji: '✨',
    totalDuration: 30,
    segmentPlan: [8, 12, 10],
    defaultScene: {
      name: '氛围感西餐厅卡座',
      locationAnchor: '暖黄氛围灯轻奢西餐厅双人卡座，木纹桌面，暖色背景虚化',
      lightingAnchor: '暖调电影感侧逆光，皮肤柔和有光泽',
    },
    defaultCast: [
      {
        id: 'cast_lead',
        role: 'protagonist',
        name: '苏晴（高品味女主）',
        persona: '注重质感与细节的都市女生',
        appearance: '26岁中国年轻女性，温柔波浪长发，精致淡妆',
        outfitAnchor: '香槟色法式衬衫，简洁锁骨链',
        voiceId: 'female-shaonv',
        emotionDefault: 'happy',
        subtitleColor: '#FFFFFF',
      },
      {
        id: 'cast_rival',
        role: 'rival',
        name: '陆川（反转男主）',
        persona: '外表低调、出手极其懂品味的细节控',
        appearance: '28岁中国年轻男性，利落短发，干净清爽',
        outfitAnchor: '深灰色羊绒针织衫配白T打底',
        voiceId: 'male-qn-qingse',
        emotionDefault: 'confident',
        subtitleColor: '#FFE066',
      },
    ],
    acts: [
      {
        id: 'act1_hook',
        title: '冲突抓人（不露货）',
        durationSec: 8,
        productVisible: false,
        transitionStrategy: 'opening_collection',
        bgmMood: 'tense',
        sfxCue: 'whoosh',
        cameraHint: '餐厅双人镜头切女主微妙表情，营造悬念',
        visualTemplate: '西餐厅餐桌前，{{lead}}略带礼貌疏离地看着低调打扮的{{rival}}，正准备礼貌结束聊天',
        dialogue: [
          { speakerId: 'cast_lead', type: 'os', emotion: 'neutral', text: '（内心OS：介绍人说他很懂品味，怎么看着这么普通……）' },
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'confident', text: '初次见面，给你带了个小东西，看看合不合你心意。' },
        ],
      },
      {
        id: 'act2_reveal',
        title: '道具反转（自然亮货）',
        durationSec: 12,
        productVisible: true,
        transitionStrategy: 'cut_collection',
        bgmMood: 'twist',
        sfxCue: 'impact',
        cameraHint: '桌面推递商品特写切女主眼前一亮的反转镜头',
        visualTemplate: '{{rival}}轻轻把{{product}}推到桌前，{{lead}}打开一看眼神瞬间亮了，笑容藏都藏不住',
        dialogue: [
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'surprised', text: '天哪，你怎么知道我最近一直在找这款{{product}}？' },
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'happy', text: '{{sellingPoint}}，送人自用都不踩雷。' },
        ],
      },
      {
        id: 'act3_cta',
        title: '情绪种草（丝滑挂车）',
        durationSec: 10,
        productVisible: true,
        transitionStrategy: 'chain_last_frame',
        bgmMood: 'upbeat',
        sfxCue: 'ding',
        cameraHint: '顺接上段尾帧，女主手持商品近景种草口播',
        visualTemplate: '氛围瞬间变甜，{{lead}}爱不释手地举起{{product}}向镜头展示包装与细节',
        dialogue: [
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '真心建议送礼直接抄作业！{{priceHook}}，同款就在左下角！' },
        ],
      },
    ],
  },
  {
    id: 'mom_rescue',
    title: '宝妈自救翻盘',
    badge: '母婴日用爆款',
    tagline: '带娃手忙脚乱差点崩溃，闺蜜塞来神器三秒解放双手',
    categories: ['母婴用品', '儿童营养', '家庭日用', '早教好物'],
    coverGradient: 'linear-gradient(135deg, #10b981 0%, #0ea5e9 100%)',
    coverEmoji: '🍼',
    totalDuration: 30,
    segmentPlan: [8, 12, 10],
    defaultScene: {
      name: '阳光明亮的亲子客厅',
      locationAnchor: '干净温暖的奶油风家庭客厅，浅色地毯与沙发，明亮自然日光',
      lightingAnchor: '柔和自然日光，清爽干净，真实生活质感',
    },
    defaultCast: [
      {
        id: 'cast_lead',
        role: 'protagonist',
        name: '安安妈（真实宝妈）',
        persona: '真诚实在、痛点感极强的新手妈妈',
        appearance: '30岁中国女性，随性丸子头，自然亲切',
        outfitAnchor: '浅鹅黄色纯棉家居卫衣',
        voiceId: 'female-tianmei',
        emotionDefault: 'happy',
        subtitleColor: '#FFFFFF',
      },
      {
        id: 'cast_rival',
        role: 'helper',
        name: '彤彤姐（二胎闺蜜）',
        persona: '经验老道的二胎过来人，专治各种带娃焦虑',
        appearance: '32岁中国女性，清爽短发，利落干练',
        outfitAnchor: '浅牛仔蓝衬衫配白色内搭',
        voiceId: 'female-yujie',
        emotionDefault: 'confident',
        subtitleColor: '#FFE066',
      },
    ],
    acts: [
      {
        id: 'act1_hook',
        title: '冲突抓人（不露货）',
        durationSec: 8,
        productVisible: false,
        transitionStrategy: 'opening_collection',
        bgmMood: 'tense',
        sfxCue: 'heartbeat',
        cameraHint: '手持轻晃纪实感切宝妈叹气，再切闺蜜笑着走来',
        visualTemplate: '客厅沙发旁，{{lead}}看着一桌杂物无奈扶额叹气，{{rival}}在旁边笑着摇头',
        dialogue: [
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'sad', text: '每天带娃连口热饭都吃不上，这日子什么时候是个头啊……' },
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'confident', text: '谁让你还在用老办法硬扛？看看我给你带什么来了！' },
        ],
      },
      {
        id: 'act2_reveal',
        title: '道具反转（自然亮货）',
        durationSec: 12,
        productVisible: true,
        transitionStrategy: 'cut_collection',
        bgmMood: 'twist',
        sfxCue: 'impact',
        cameraHint: '自然递出商品并演示使用，宝妈瞬间松口气笑开',
        visualTemplate: '{{rival}}把{{product}}递给{{lead}}现场一试，{{lead}}长舒一口气露出惊喜笑容',
        dialogue: [
          { speakerId: 'cast_rival', type: 'dialogue', emotion: 'happy', text: '二胎妈妈压箱底的{{product}}，{{sellingPoint}}！' },
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'surprised', text: '哇这也太省心了，早买半年我能少遭多少罪！' },
        ],
      },
      {
        id: 'act3_cta',
        title: '情绪种草（丝滑挂车）',
        durationSec: 10,
        productVisible: true,
        transitionStrategy: 'chain_last_frame',
        bgmMood: 'upbeat',
        sfxCue: 'ding',
        cameraHint: '承接上段尾帧，宝妈微笑举品分享给镜头',
        visualTemplate: '{{lead}}轻松坐在沙发上微笑展示{{product}}细节，阳光洒在客厅里温馨治愈',
        dialogue: [
          { speakerId: 'cast_lead', type: 'dialogue', emotion: 'happy', text: '真心安利给所有新手妈妈！{{priceHook}}，左下角直接囤！' },
        ],
      },
    ],
  },
]);

export function listDramaTemplates() {
  return DRAMA_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    title: tpl.title,
    badge: tpl.badge,
    tagline: tpl.tagline,
    categories: tpl.categories,
    coverGradient: tpl.coverGradient,
    coverEmoji: tpl.coverEmoji,
    totalDuration: tpl.totalDuration,
    segmentPlan: tpl.segmentPlan,
    castCount: tpl.defaultCast.length,
    defaultSceneName: tpl.defaultScene.name,
  }));
}

export function getDramaTemplate(templateId) {
  const id = String(templateId || '').trim();
  return DRAMA_TEMPLATES.find((t) => t.id === id) || DRAMA_TEMPLATES[0];
}

export function countSpeakableChars(text) {
  return String(text || '').replace(NON_SPEAKABLE_RE, '').length;
}

/**
 * 评估单段对白语速红绿灯（按 4.5 字/秒核算，给多角色对话留出气口余量）。
 */
export function evaluateDialoguePacing(dialogue = [], durationSec = 10) {
  const lines = Array.isArray(dialogue) ? dialogue : [];
  const totalChars = lines.reduce((sum, line) => sum + countSpeakableChars(line?.text), 0);
  const pauseSec = Math.max(0, lines.length - 1) * 0.25;
  const dur = Math.max(3, Number(durationSec) || 10);
  const maxChars = Math.max(8, Math.floor((dur - pauseSec) * DRAMA_SPEAKING_CPS));
  const estimatedSec = Number((totalChars / DRAMA_SPEAKING_CPS + pauseSec).toFixed(1));
  const overBySec = Number(Math.max(0, estimatedSec - dur).toFixed(1));

  let status = 'green';
  let label = '语速舒适';
  if (estimatedSec > dur + 1.2) {
    status = 'red';
    label = `偏长 +${overBySec}s`;
  } else if (estimatedSec > dur) {
    status = 'amber';
    label = `略紧 +${overBySec}s`;
  } else if (totalChars < Math.max(6, Math.floor(maxChars * 0.35))) {
    status = 'amber';
    label = '台词偏少';
  }

  return {
    totalChars,
    maxChars,
    durationSec: dur,
    estimatedSec,
    overBySec,
    status,
    label,
  };
}

/**
 * 小白一键精简超长台词，使其自然落回目标秒数内。
 */
export function compactDialogueForDuration(dialogue = [], durationSec = 10) {
  const lines = Array.isArray(dialogue) ? dialogue : [];
  const pacing = evaluateDialoguePacing(lines, durationSec);
  if (pacing.totalChars <= pacing.maxChars || !lines.length) {
    return lines.map((line) => ({ ...line }));
  }
  const ratio = Math.max(0.45, (pacing.maxChars - 2) / Math.max(1, pacing.totalChars));
  return lines.map((line) => {
    const raw = String(line?.text || '').trim();
    if (!raw) return { ...line };
    const targetLen = Math.max(6, Math.floor(raw.length * ratio));
    if (raw.length <= targetLen) return { ...line };
    // 优先在标点处截断，保持自然中文语感
    const slice = raw.slice(0, targetLen);
    const punctIdx = Math.max(slice.lastIndexOf('，'), slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('。'));
    const trimmed = (punctIdx >= Math.floor(targetLen * 0.65) ? slice.slice(0, punctIdx + 1) : `${slice.replace(/[，、；：]+$/, '')}！`).trim();
    return { ...line, text: trimmed };
  });
}

/**
 * 校验带货短剧的植入节奏（前段不硬广保完播，中后段自然亮货与引导）。
 */
export function evaluateImplantRhythm(segments = []) {
  const list = Array.isArray(segments) ? segments : [];
  const issues = [];
  if (list.length >= 2 && list[0]?.productVisible) {
    issues.push('第 1 段冲突开场建议暂不露货，优先保前 8 秒完播率');
  }
  const revealIndex = list.findIndex((seg) => Boolean(seg?.productVisible));
  if (revealIndex === -1) {
    issues.push('全剧尚未设置商品入画段落，建议在第 2 段自然亮出商品');
  }
  const firstRevealSec = revealIndex <= 0
    ? 0
    : list.slice(0, revealIndex).reduce((s, seg) => s + (Number(seg?.durationSec) || 10), 0);

  return {
    ok: issues.length === 0,
    firstRevealSegment: revealIndex,
    firstRevealSec,
    issues,
  };
}

function interpolate(template, vars) {
  return String(template || '').replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars[key] ?? ''));
}

/**
 * 根据套路模板与极简商品输入，一键生成小白友好的完整短剧方案。
 */
export function buildDramaProjectDraft({
  templateId = 'bestie_twist',
  productName = '',
  sellingPoint = '',
  priceHook = '',
  seriesTitle = '',
  episodeNumber = 1,
  totalEpisodes = 1,
} = {}) {
  const tpl = getDramaTemplate(templateId);
  const product = String(productName || '爆款好物').trim();
  const point = String(sellingPoint || '颜值高还特别好用').trim();
  const price = String(priceHook || '今天直播间同款直降到手价超划算').trim();
  const cast = tpl.defaultCast.map((c) => ({ ...c, avatarMediaId: '', avatarUrl: '' }));
  const vars = {
    product,
    sellingPoint: point,
    priceHook: price,
    lead: cast[0]?.name?.split('（')[0] || '女主',
    rival: cast[1]?.name?.split('（')[0] || '配角',
  };

  const segments = tpl.acts.map((act, index) => {
    const dialogue = act.dialogue.map((line, lineIdx) => ({
      id: `dlg_${index + 1}_${lineIdx + 1}`,
      speakerId: line.speakerId,
      type: line.type || 'dialogue',
      emotion: line.emotion || 'neutral',
      text: interpolate(line.text, vars),
    }));
    return {
      index,
      id: act.id,
      title: act.title,
      durationSec: act.durationSec,
      productVisible: act.productVisible,
      transitionStrategy: act.transitionStrategy,
      bgmMood: act.bgmMood,
      sfxCue: act.sfxCue,
      cameraHint: act.cameraHint,
      castIds: cast.map((c) => c.id),
      visualPrompt: interpolate(act.visualTemplate, vars),
      dialogue,
      pacing: evaluateDialoguePacing(dialogue, act.durationSec),
      status: 'pending',
      videoMedia: null,
      lastFrameMedia: null,
      qcReport: null,
    };
  });

  const dramaConfig = {
    templateId: tpl.id,
    templateTitle: tpl.title,
    seriesTitle: String(seriesTitle || `${product}·${tpl.title}`).trim(),
    episodeNumber: Math.max(1, Number(episodeNumber) || 1),
    totalEpisodes: Math.max(1, Number(totalEpisodes) || 1),
    totalDuration: segments.reduce((s, seg) => s + seg.durationSec, 0),
    segmentPlan: segments.map((seg) => seg.durationSec),
    scene: {
      ...tpl.defaultScene,
      anchorMediaId: '',
      anchorUrl: '',
    },
    cast,
    segments,
    jCutLeadSec: 0.3,
    showEpisodeBadge: true,
    implantRhythm: evaluateImplantRhythm(segments),
  };

  // 同时映射成兼容现有管线的标准 shots 结构，便于合规检查、导包与分析直接复用
  const shots = segments.map((seg, i) => ({
    id: `drama_seg_${i + 1}`,
    index: i,
    role: seg.title,
    seconds: seg.durationSec,
    visualCn: seg.visualPrompt,
    cameraHint: seg.cameraHint,
    voiceover: seg.dialogue.map((d) => d.text).join(' '),
    subtitle: seg.dialogue.map((d) => d.text).join(' '),
    status: 'pending',
  }));

  return {
    productName: product,
    sellingPoints: [point],
    priceHook: price,
    dramaConfig,
    shots,
  };
}
