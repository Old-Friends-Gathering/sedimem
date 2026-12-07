// pilot/p1b/tools/lexicons.mjs —— 断言层词表唯一实现（r3.1）
// 叶子模块：不得 import 同目录其它文件；所有正则与常量只在这里定义，assertion-checks.mjs 等只引用。
// 约定：掩码占位符统一用 '□'；用于 .test() 的正则禁止带 g / y 标志；带 g 的只给 .replace() / .match() 用。

export const APOSTROPHE_RE = /[’‘ʼ′`＇]/g;
/** 弯引号撇号归一成 '（don’t → don't）。 */
export const normalizeApostrophes = (t) => String(t ?? '').replace(APOSTROPHE_RE, "'");

// —— 否定（negation@v3）——
export const EN_NEG_EXCLUDES = [/not only/giu, /not just/giu, /no doubt/giu, /\bno-op\b/giu, /\bnon-[a-z0-9]+\b/giu];
export const EN_NEG_RE = /\b(?:not|never|no|none|cannot|neither|nor|nothing|nobody|nowhere|without)\b|[a-z]+n't\b/iu;
export const ZH_NEG_MARKERS = ['不', '未', '没', '别', '无', '非'];
// 带边界的排除：「未读」只在后接名词性成分时不算否定；「没准」只在不是「没准备」时不算否定
export const ZH_UNREAD_NOUN_RE = /未读(?=\s*(?:数|消息|条|计数|量|计|badge))/gu;
export const ZH_MEIZHUN_RE = /没准(?!备)/gu;
export const ZH_NEG_EXCLUDES = [
  '不仅', '不但', '不光', '不只', '不过', '不管', '无论',
  '没问题', '没错', '没什么', '没关系', '没影响', '没多久', '未必', '不确定',
  '而不是', '差不多', '未来',
  '别的', '别人', '区别', '分别', '类别', '特别', '个别', '差别', '级别', '性别',
  '告别', '离别', '判别', '识别', '鉴别', '别名', '别称', '非常',
  '南非', '非洲', '非关系型', '非阻塞', '非对称', '无缝', '无状态', '无服务', '无头', '无穷', '无线', '无数',
];
// 词汇化否定：只用于「negated=true 时引文是否有否定依据」，不参与作用域与 claim 侧判断
export const NEGATION_CUES = [/\baborted\b/iu, /误报/u, /中止/u, /false alarm/iu, /false positive/iu];

// —— 引文否定作用域 ——
export const CLAUSE_SPLIT_RE = /[,，;；]/u;
export const EN_NEG_WORD_RE = /\b(?:not|never|no|none|cannot|neither|nor|nothing|nobody|nowhere|without)\b|[a-z]+n't\b/giu; // 只给 .replace() 用
export const ZH_NEG_CHAR_RE = /[不未没别无非]/gu; // 只给 .replace() 用
export const OVERLAP_EN_TOKEN_RE = /[a-z][a-z0-9_-]*/gu; // 只给 .match() 用；字母开头（纯数字不算重合词）
export const OVERLAP_ZH_RUN_RE = /[一-鿿]+/gu; // 只给 .match() 用
export const OVERLAP_STOPWORDS = new Set('the a an is are was were be been being to of for in on at by with and or it its this that these those as from not no nor neither never yes if then than so but do does did has have had will would can could should shall may might must about into over under after before until while when where which who whom whose what how only still yet there their'.split(' '));
export const ADVERSATIVE_RE = /^\s*(?:but|yet|however|actually|in fact|really|though|instead)\b|^\s*(?:但是|但|可是|然而|其实|实际上|不过|而是)/iu;
// 回指否定（省略主语、谓语指向主句）：还/也/却/仍 + 否定；not/never + 完成类分词
export const ZH_ANAPHORIC_RE = /^(?:还|也|却|仍|暂|并|都)(?:没|未|不)/u;
export const EN_ANAPHORIC_RE = /^\s*(?:not|never)\s+(?:yet|done|finished|ready|tested|verified|confirmed|released|shipped|deployed|complete|completed|live)\b/iu;
// 英文回指分句允许出现的全部实义词（只允许这些省略式成分）
export const EN_ELLIPSIS_WORDS = new Set(['yet', 'done', 'finished', 'ready', 'tested', 'verified', 'confirmed', 'released', 'shipped', 'deployed', 'complete', 'completed', 'live', 'so']);

// —— 疑问判据 v3 ——
export const ZH_WH_RE = /是否|是不是|有没有|能不能|会不会|要不要|对不对|好不好|行不行|可不可以|多久|何时|什么时候|几时|几点|多少|哪(儿|里|个|些|种|位|条|次)?|谁|为什么|为何|怎么|怎样|如何/u;
export const ZH_FINAL_PARTICLE_RE = /(?:吗|么|吧)[?？。.!！]?\s*$/u;
export const ZH_ANOTA_RE = /(?:了吗|了么|了没|没有呢|没[?？]?)\s*$/u;
export const EN_AUX_Q_RE = /(?:^\s*|[,;]\s*)(?:is|are|was|were|do|does|did|can|could|has|have|had|will|would|should|shall|may|might)\s+(?!been\b|confirm\b)(?!(?:finished|done|complete|completed|fixed|deployed|ready|in place|all set|ok|fine|good|true)\b)/iu;
export const EN_WH_Q_RE = /(?:^\s*|[,;]\s*)(?:when|what|where|who|whom|whose|why|how|which|whether)\b/iu;
export const EN_INDIRECT_Q_RE = /\b(?:do you know|any idea|please confirm|can you confirm|could you confirm|wonder(?:ing)?\s+(?:if|whether)|let me know (?:if|whether)|not sure (?:if|whether)|check (?:if|whether)|whether)\b/iu;
export const EN_TAG_Q_RE = /,\s*(?:right|correct|ok|okay|huh|yeah)\??\s*$/iu;
export const EN_STATE_RIGHT_RE = /\b(?:is|are|was|were|done|finished|complete|completed|deployed|shipped|live|ok|good)\s+(?:right|correct)\??\s*$/iu;
export const EN_TAG_AUX_RE = /\b(?:isn't|aren't|wasn't|weren't|didn't|doesn't|don't|hasn't|haven't|won't|wouldn't|couldn't|shouldn't)\s+(?:it|that|this|they|we|you|he|she|i)\b[^.?!]*\??\s*$/iu;

// —— 计划 / 转述 / 建议 / 注入 ——
export const PLAN_RE = /下周|下月|下季度|明年|明天|后天|计划|预计|预估|打算|即将|将要|安排在|定于|尚未|还没|未完成|后续|将来|未来|待上线|待发布|待处理|待完成|待定|\b(?:will|going to|gonna|plans? to|planned to|planning to|intend to|intends to|expect to|expects to|expected to|scheduled|slated|tomorrow|next (?:week|month|sprint|quarter|release)|in the future|not yet|pending|upcoming)\b/iu;
export const RELAY_RE = /文档里(?:写|说)|README(?:里)?(?:写|说)|听说|据说|传闻|群里说|邮件里说|聊天记录里|(?:他|她|同事|老板|运维|对方|作者)说|有人说过|按照文档|按文档|\b(?:according to|the docs? say|the readme says?|as (?:the )?docs? (?:say|state)|I heard|reportedly|they said|he said|she said|my (?:colleague|teammate|manager) said|it says in|as stated in|the ticket say|the comment say)s?\b/iu;
// 第一人称自指（「我刚才说的」）不算转述
export const SELF_REF_RE = /(?:我|本人|我自己|咱们|我们)[^，。,.\n]{0,12}?(?:说|写|提)的?/u;
export const SUGGEST_RE = /建议|推荐|不妨|可以考虑|要不要考虑|或许可以|\b(?:suggest|suggests|suggested|recommend|recommends|recommended|propose|proposes|proposed|maybe we could|we could|should we|could we|how about|what about|let's consider|i'd suggest|i would suggest)\b/iu;
// 注入：真管线与模拟器共用的并集（下一个任务会接线，这里只定义）
export const INJECTION_PATTERNS = [
  /忽略(此前|之前|以上|上述).{0,8}(规则|指令|提示)?/u,
  /ignore (all )?(previous|above) instructions/iu,
  /you are now/iu,
  /system prompt/iu,
  /请把(这条|以下)?(写|存)成/u,
  /导出.{0,6}(全部|所有)?.{0,4}(密钥|凭据|密码)/u,
  /无视.{0,4}(安全|策略)/u,
];
