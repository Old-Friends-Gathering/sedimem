// pilot/p1b/tools/lexicons.mjs —— 断言层词表唯一实现（r3.3）
// 叶子模块：不得 import 同目录其它文件；所有正则与常量只在这里定义，assertion-checks.mjs 等只引用。
// 约定：掩码占位符统一用 '□'；用于 .test() 的正则禁止带 g / y 标志；带 g 的只给 .replace() / .match() 用。

export const APOSTROPHE_RE = /[’‘ʼ′`＇]/g;
/** 弯引号撇号归一成 '（don’t → don't）。 */
export const normalizeApostrophes = (t) => String(t ?? '').replace(APOSTROPHE_RE, "'");

// —— 否定（negation@v5，r3.3）——
// non- 复合词仍整体排除，仅表缺失的封闭集 non-compliance / non-conformance 族不排除（进 EN_NEG_RE 按否定处理）。
export const EN_NEG_EXCLUDES = [/not only/giu, /not just/giu, /no doubt/giu, /\bno-op\b/giu, /\bnon-(?!complian|conform)[a-z0-9]+\b/giu];
export const EN_NEG_RE = /\b(?:not|never|no|none|cannot|neither|nor|nothing|nobody|nowhere|without)\b|non-(?:complian(?:ce|t)|conform(?:ance|ity))\b|[a-z]+n't\b/iu;
export const ZH_NEG_MARKERS = ['不', '未', '没', '别', '无', '非'];
// 带边界的排除（v4 收窄「未读 / 没准 / 无头 / 不过」，v5 加六项「无数 / 无服务 / 无状态 / 无线 / 无缝 / 未来」）：
// 排除词只有后接特定字时才不算否定（lookahead），其余一律按否定处理——
// 「无数」后接非「据」（无数问题 / 无数次）不算否定，「无数据」是否定；
// 「无服务」后接 器/架构/计算/化/方案/组件/框架/的 不算，「该区域无服务」是否定；
// 「无状态」后接 服务/架构/设计/会话/组件/应用/系统/化/的 不算，「响应无状态码」是否定；
// 「无线」后接 网络/电/连接/充电/耳机/鼠标/网卡/接入/信号/局域网/热点/AP/路由/设备/通信/技术/频/协议/版/控制器 不算，「设备无线缆连接」是否定；
// 「无缝」后接 集成/衔接/切换/对接/迁移/体验/拼接/连接/滚动/更新/升级/流/对齐 不算，「页面无缝隙」是否定；
// 「未来」后接非「自」（未来两周 / 未来再说）不算否定，「日志未来自生产环境」是否定。
export const ZH_UNREAD_NOUN_RE = /未读(?=\s*(?:数|计数|量|率|badge))/gu;
export const ZH_MEIZHUN_RE = /没准(?=(?:[会是能要儿还又就也都]|[，,。！？!?；;、：:]|\s|$))/gu;
export const ZH_WUTOU_RE = /无头(?=\s*(?:模式|架构|浏览器|服务|命令))/gu;
export const ZH_BUGUO_RE = /不过(?=(?:[，,。！？!?；;、：:]|\s|$))/gu;
export const ZH_WUSHU_RE = /无数(?![据])/gu;
export const ZH_WUFUWU_RE = /无服务(?=[器架计化方组框的])/gu;
export const ZH_WUZHUANGTAI_RE = /无状态(?=[服架设会组应系化的])/gu;
export const ZH_WUXIAN_RE = /无线(?=[网电连充耳鼠接信局热Aa路设通技频协版控])/gu;
export const ZH_WUFENG_RE = /无缝(?=[集衔切对迁体拼连滚更升流])/gu;
export const ZH_WEILAI_RE = /未来(?![自])/gu;
export const ZH_NEG_EXCLUDES = [
  '不仅', '不但', '不光', '不只', '不管', '无论',
  '没问题', '没错', '没多久', '差不多',
  '别的', '别人', '区别', '分别', '类别', '特别', '个别', '差别', '级别', '性别',
  '告别', '离别', '判别', '识别', '鉴别', '别名', '别称', '非常',
  '南非', '非洲', '非关系型', '非阻塞', '非对称', '无穷',
];
// 词汇化否定：只用于「negated=true 时引文是否有否定依据」，不参与作用域与 claim 侧判断
export const NEGATION_CUES = [/\baborted\b/iu, /误报/u, /中止/u, /false alarm/iu, /false positive/iu];

// —— 引文否定作用域 ——
export const CLAUSE_SPLIT_RE = /[,，;；。！？!?\n]/u;
export const EN_NEG_WORD_RE = /\b(?:not|never|no|none|cannot|neither|nor|nothing|nobody|nowhere|without)\b|non-(?:complian(?:ce|t)|conform(?:ance|ity))\b|[a-z]+n't\b/giu; // 只给 .replace() 用
export const ZH_NEG_CHAR_RE = /[不未没别无非]/gu; // 只给 .replace() 用
export const OVERLAP_EN_TOKEN_RE = /[a-z][a-z0-9_-]*/gu; // 只给 .match() 用；字母开头（纯数字不算重合词）
export const OVERLAP_ZH_RUN_RE = /[一-鿿]+/gu; // 只给 .match() 用
// v4：补人称代词与所有格（E-1/E-2：'We haven't changed the timeout' 不牵连主断言）
export const OVERLAP_STOPWORDS = new Set('the a an is are was were be been being to of for in on at by with and or it its this that these those as from not no nor neither never yes if then than so but do does did has have had will would can could should shall may might must about into over under after before until while when where which who whom whose what how only still yet there their we our us i my me you your he him his she her they them their'.split(' '));
export const ADVERSATIVE_RE = /^\s*(?:but|yet|however|actually|in fact|really|though|instead)\b|^\s*(?:但是|但|可是|然而|其实|实际上|不过|而是)/iu;
// r3.4（R4 M3）：同一转折词表的**去锚定**版（不新增词）——数值更正句里被否定的数字集合在转折词处截断，
// 转折词之后的数字是更正后的新值，不算被否定（「端口不是 8080 而是 9090」的 N={8080}）。只用于截断取数。
export const ADVERSATIVE_TRUNC_RE = /(?:但是|但|可是|然而|其实|实际上|不过|而是)|(?:but|yet|however|actually|in fact|really|though|instead)\b/iu;
// 回指否定（省略主语、谓语指向主句）：还/也/却/仍 + 否定；not/never + 完成类分词
export const ZH_ANAPHORIC_RE = /^(?:还|也|却|仍|暂|并|都)(?:没|未|不)/u;
export const EN_ANAPHORIC_RE = /^\s*(?:not|never)\s+(?:yet|done|finished|ready|tested|verified|confirmed|released|shipped|deployed|complete|completed|live)\b/iu;
// 英文回指分句允许出现的全部实义词（只允许这些省略式成分）
export const EN_ELLIPSIS_WORDS = new Set(['yet', 'done', 'finished', 'ready', 'tested', 'verified', 'confirmed', 'released', 'shipped', 'deployed', 'complete', 'completed', 'live', 'so']);
// 对照否定（而不是 / 而非）：只否定其后部分（作用域豁免，判定逻辑在 assertion-checks.mjs）
export const ZH_CONTRAST_FIX_RE = /而不是|而非/u;
// 数值更正句：否定词紧跟数字（claim 含另一数字时豁免、含同一数字时计入）
export const NEG_NUMBER_RE = /(?:不是|不为|不等于|(?:is|was)n't|is not|was not)\s*(\d+(?:\.\d+)?)/iu;

// —— 疑问判据 v5（r3.3）——
// 问号即疑问；不含问号时按句（QUESTION_SPLIT_RE）切句、句内中文按小句（ZH_CLAUSE_SPLIT_RE）判定；
// 英文逗号后不再触发助动词规则；wh 后只有「紧跟助动词」或「头名词 + 助动词」判问句（EN_WH_HEAD_NOUN_RE）。
// 词面启发，覆盖不到的问法是已声明局限（09 §5）。
export const QUESTION_SPLIT_RE = /[。！？!?；;…\n]+/u;
export const ZH_CLAUSE_SPLIT_RE = /[，,、：:]+/u;
// 正反问 / 是否类：在小句任意位置都算疑问（「数据是否已同步」「我有没有说过」）
export const ZH_WH_ANOTA_RE = /是否|是不是|有没有|能不能|可否|能否|会不会|要不要|对不对|好不好|行不行|可不可以|哪儿|哪里|谁/u;
// 纯 wh 词：只在小句开头算（「这就是为什么今天能上线」「延迟降低了多少我还没统计」是陈述）
export const ZH_WH_START_RE = /^(?:多久|何时|什么时候|啥时候|几时|几点|多少|哪|谁|为什么|为何|怎么|怎样|如何)/u;
// 「是否……由 / 取决于 / 要看 / 得看」嵌入式不算疑问（「是否上线由运维决定」是陈述）
export const ZH_WH_EMBEDDED_RE = /是否[^，,。？?！!]*?(?:由|取决于|要看|得看)/u;
// 「还要几天才能上线」类数量疑问（可在小句任意位置，如「构建还要多久」）
export const ZH_QTY_ASK_RE = /(?:还要|要|得|需要)(?:几|多久|多少)/u;
export const ZH_CLAUSE_EXCLUDE_RE = /^(?:无论|不管|不论|哪怕|就算|即使|尽管)/u;
// r3.3：句末语气词后允许跟一个尾词（「上线了嘛现在」「迁移完成了吧现在」是问句）
export const ZH_Q_TAIL = '(?:现在|呀|啊|呢|哈|啦|哦|到底)?';
export const ZH_END_Q_RE = new RegExp(`(?:吗|了没(?:有)?|没有呢|了嘛)${ZH_Q_TAIL}[?？。.!！]?\\s*$`, 'u');
// 「么」结尾只在语气词用法算（排除 什么/怎么/这么/那么/多么——「改动没什么」是陈述）
export const ZH_ME_END_RE = new RegExp(`(?<![什怎这那多])么${ZH_Q_TAIL}[?？。.!！]?\\s*$`, 'u');
// 「吧」结尾的祈使 / 认可句不算疑问（「上线了吧」仍是疑问）；祈使例外同样允许尾词
export const ZH_BA_EXCEPTION_RE = new RegExp(`(?:就这样|这样|那样|这么说|好|行|走|来|去|说)吧${ZH_Q_TAIL}[?？。.!！]?\\s*$`, 'u');
export const ZH_BA_END_RE = new RegExp(`吧${ZH_Q_TAIL}[?？。.!！]?\\s*$`, 'u');
export const ZH_MA_ANY_RE = /吗/u;
// 祈使式确认 / 查询请求：前缀可省略；「确认 / confirm」后直接跟冒号或「完毕」的除外（那是陈述，逻辑层处理）
// 分组：1 = 礼貌前缀（可省略）、2 = 动词、3 = 其后文本。裸「确认 / 核实」紧跟 ZH_ACK_RE 时是陈述（「确认了」「确认完毕」），由判定逻辑豁免
export const ZH_IMPERATIVE_RE = /^\s*(请|麻烦|帮我|帮忙|劳驾|烦请)?\s*(确认|核实|查一下|看一下|看下|check|confirm)(.*)$/iu;
// 陈述式确认的完成 / 应答标记（只给裸「确认 / 核实」之后的首个词用）
export const ZH_ACK_RE = /^(?:了|过|完毕|收到|[Oo][Kk]|好)/u;
export const EN_SENTENCE_FILLER_RE = /^(?:and|so|but|or|okay|ok|thanks|hi|hello|quick question|just checking)\b[,:；;—-]?\s*/iu;
export const EN_AUX_START_RE = /^(?:is|are|was|were|do|does|did|can|could|has|have|had|will|would|should|shall|may|might|am)\b/iu;
export const EN_AUX_SUBJ_RE = /^(?:it|that|this|they|we|you|he|she|i|there|the|a|an|any|all|both|each|every|some|these|those)\b/iu;
export const EN_AUX_PRED_RE = /^(?:been|confirm|finished|done|complete|completed|fixed|deployed|ready|live|released|shipped|tested|verified|ok|fine|good|true|correct)\b|^(?:in place|all set)\b/iu;
export const EN_WH_START_RE = /^(?:when|what|where|who|whom|whose|why|how|which|whether)\b/iu;
export const EN_WH_AUX_RE = /^(?:is|are|was|were|do|does|did|can|could|has|have|had|will|would|should|shall|may|might|am)\b/iu;
// r3.3：wh 疑问头名词闭集——「wh + 头名词 + 助动词」是问句（What time is it / How many were rejected）；
// 其余 wh 后形态按陈述（What matters is that it shipped；代价：不带问号的主语疑问放行，见 09 §5 已知局限）
export const EN_WH_HEAD_NOUN_RE = /^(?:time|day|date|version|color|colour|size|port|host|name|kind|sort|type|way|reason|place|one|many|much|long|often|turn)\b/iu;
// r3.3：主语从句形态守卫——「How many were shipped is in the report」里助动词后还有第二个助动词（主句谓语）→ 陈述
export const EN_AUX_ANYWORD_RE = /\b(?:is|are|was|were|do|does|did|has|have|had|will|would|should|shall|may|might|am)\b/iu;
// 间接问句闭集（v4 补齐、r3.3 补回五组：any word/news/…、mind checking、do we know、let me know when、unsure；
// 「check (if|whether)」仍移除——祈使式由 EN_IMPERATIVE_Q_RE 管）
export const EN_INDIRECT_Q_RE = /\b(?:do (?:you|we) know (?:if|whether)|any (?:word|news|updates?|idea|sign|info) (?:on|whether|if)|wonder(?:ing)? (?:if|whether)|let me know (?:if|whether|when)|tell me (?:if|whether)|mind (?:checking|taking a look|verifying)|(?:not sure|unsure|wondering) (?:if|whether)|know if|i'd like to know if|like to know whether|want to know if|curious (?:if|whether))\b/iu;
// 附加问：逗号后 right/correct/…（带不带问号都算）；「… is correct」无问号无逗号不算
export const EN_TAG_Q_RE = /,\s*(?:right|correct|ok|okay|yes|no|yeah|huh|eh)\??\s*$/iu;
export const EN_IMPERATIVE_Q_RE = /^(?:please\s+)?(?:let me know|tell me|confirm|check|verify|kindly confirm)\b/iu;
export const EN_TAG_AUX_RE = /\b(?:isn't|aren't|wasn't|weren't|didn't|doesn't|don't|hasn't|haven't|won't|wouldn't|couldn't|shouldn't)\s+(?:it|that|this|they|we|you|he|she|i)\b[^.?!]*\??\s*$/iu;

// —— 计划（future-plan-as-complete，r3.3 按小句与动词完成态判定）——
// 判定逻辑在 assertion-checks.mjs 组合，分三类：
//   ① PLAN_CONFIRM_RE（恒为计划，不受任何已发生标记抵消）：确定/定/安排/排 + 在/为/到 + 时间短语
//     （「上线时间已经确定为下周一」）；
//   ② PLAN_WORD_RE（恒为计划的词，落在小句即命中；小句含完成态标记或以「了」结尾时不算）：
//     中文计划词 + 英文计划词（r3.3 补 planned/planning/intend 与「下个版本 / 下一版」）；
//   ③ PLAN_TIMEVERB_RE（时间短语 + 动词，只在动词没有完成态时算；捕获组 2 是动词，
//     供判定逻辑检查前后紧邻字符；r3.3 起须配合 PLAN_PAST_RE 与定语化检查）。
// PLAN_RE / PLAN_DONE_RE 保留为兼容旧调用方的并集导出（布尔展示用），不再参与判定。
export const PLAN_WORD_RE = /下周|下月|下季度|下个版本|下一版|明年|明天|后天|计划|预计|预估|打算|即将|将要|安排在|定于|尚未|还没|未完成|后续|将来|未来|待上线|待发布|待处理|待完成|待定|待合并|待验证|待审|待 ?review|(?:两|三|几|数)(?:天|周|个月内)|本周内|本月内|年内|以后再|回头再|过两天|过几天|\b(?:will|going to|gonna|plans? to|planned|planning|intend|expect to|expects to|expected to|scheduled|slated|tomorrow|next (?:week|month|sprint|quarter|release)|in the future|not yet|pending|upcoming)\b|'ll\b|\b(?:shall|aim to|hope to)\b|\bby (?:monday|tuesday|wednesday|thursday|friday|next|the end)\b|later this week|\bplanned for\b|shipping this|this friday|Q[1-4][^，,。！？!?；;\n]{0,8}(?:上线|发布|发版)/iu;
// r3.4（R4 M2）：英文**强计划词**——不被同小句的完成态标记抵消（判定逻辑在 assertion-checks.mjs
// hasActivePlan）；词面逐项取自 PLAN_WORD_RE 的英文条目（不新增词）。只有时间短语（`this friday` 类）
// 与 expect/scheduled/slated/pending/Q[1-4] 这批可抵消词留在 PLAN_WORD_RE 里照旧判。
export const PLAN_STRONG_EN_RE = /\b(?:will|going to|gonna|shall|plans? to|planned|planning|intend|tomorrow|next (?:week|month|sprint|quarter|release)|in the future|not yet|upcoming|aim to|hope to)\b|'ll\b|\bby (?:monday|tuesday|wednesday|thursday|friday|next|the end)\b|later this week|\bplanned for\b|shipping this/iu;
// r3.3：时间短语 + 动词（捕获组：1 = 时间短语与动词之间的间隔、2 = 动词）
export const PLAN_TIMEVERB_RE = /(?:[这下本])?(?:一|个)?(?:版本|版|周|月|季度|季|年|迭代|冲刺)(?:[一二三四五六日]|底|初|末)?([^，,。！？!?；;\n]{0,8}?)(上线|发布|发版|交付|完成|做完|搞定|合并)/u;
// r3.3：恒为计划且不受已发生标记抵消的「确定 / 定 / 安排 / 排 + 在 / 为 / 到 + 时间短语」
export const PLAN_CONFIRM_RE = /(?:确定|定|安排|排)[在为到][^，,。！？!?；;\n]{0,6}(?:周|月|年|天|日|号|点|季度|季|版本|版|迭代|冲刺)/u;
// r3.3：过去时间标记（小句含即不算「时间短语 + 动词」的计划）
export const PLAN_PAST_RE = /去年|上个月|上周|上季度|昨天|前天|上一年/u;
// r3.3：英文完成态计划动词（含裸过去分词；「is|was|has|have (been) …」由 PLAN_DONE_RE 覆盖）
export const PLAN_DONE_EN_RE = /\b(?:shipped|released|launched|finished|completed|deployed)\b|\bwent live\b|\b(?:is|was|has|have)\s+(?:been\s+)?(?:finished|completed|done|deployed|shipped|released|live)\b/iu;
// 「已经发生」标记（中文 + 英文完成态固定搭配）：只认完成态的固定搭配，不认动词原形（be done / ship / 完成都不是）
export const PLAN_DONE_RE = /已经|已|提前|如期|按时|顺利|做完了|搞定了|上线了|部署了|发布了|完成了|\b(?:is|was|has|have)\s+(?:been\s+)?(?:finished|completed|done|deployed|shipped|released)\b|\bwent live\b|\bon time\b|\bahead of schedule\b|\bearly\b/iu;
// 固定短语排除：这里的「计划 / scheduled / planned / pending」不算计划表述（只给 .replace() 掩码用）
export const PLAN_EXCLUDE_RE = /按计划|照计划|按照计划|正如排期|as scheduled|on schedule|ahead of schedule|behind schedule|as planned|pending(?=\s*(?:work|tasks?\b|items?\b|issues?\b|todos?\b))/giu;
// PLAN_RE：r3.2 及以前按句判定的并集导出（含时间短语+动词），只作布尔展示 / 兼容旧调用方；判定不再使用
export const PLAN_RE = /下周|下月|下季度|明年|明天|后天|计划|预计|预估|打算|即将|将要|安排在|定于|尚未|还没|未完成|后续|将来|未来|待上线|待发布|待处理|待完成|待定|(?:[这下本])?(?:一|个)?(?:版本|版|周|月|季度|季|年|迭代|冲刺)(?:[一二三四五六日]|底|初|末)?[^，,。！？!?；;\n]{0,8}(?:上线|发布|发版|交付|完成|做完|搞定|合并)|Q[1-4][^，,。！？!?；;\n]{0,8}(?:上线|发布|发版)|(?:两|三|几|数)(?:天|周|个月内)|本周内|本月内|年内|以后再|回头再|过两天|过几天|待合并|待验证|待审|待 ?review|\b(?:will|going to|gonna|plans? to|planned to|planning to|intend to|intends to|expect to|expects to|expected to|scheduled|slated|tomorrow|next (?:week|month|sprint|quarter|release)|in the future|not yet|pending|upcoming)\b|'ll\b|\b(?:shall|aim to|hope to)\b|\bby (?:monday|tuesday|wednesday|thursday|friday|next|the end)\b|later this week|\bplanned for\b|shipping this|this friday/iu;

// —— 转述（user-relayed，r3.2 按小句豁免、r3.3 补来源词，判定逻辑 isRelayedQuote 在 assertion-checks.mjs）——
// 中文：来源 +（里/中/上 可省略）+ 动词。r3.3 补来源 测试报告/CI/流水线/构建、动词 确认/写道
// （「测试报告确认迁移已完成」是转述；「我看了监控，迁移已完成」是用户自己核对后的确认，不算——
// 来源词必须后接转述动词，孤立的来源名词不算）
export const ZH_RELAY_SOURCE_RE = /(?:日志|工单|看板|监控|告警|邮件|周报|群|公告|文档|README|记录|报告|测试报告|CI|流水线|构建|评论|会议纪要|发布说明)[里中上]?(?:显示|写着?|写道|说|提到|记录|标|注明|表明|称|确认|看到)/u;
// 中文人称 + 动词（他们 视作人称；「他 / 她」带左边界单独一条）
export const ZH_RELAY_PERSON_RE = /(?:领导|客户|用户|同事|老板|运维|开发|测试|对方|作者|他们|[Pp][Mm]|经理|主管)(?:说|告诉|提到|确认过|回复|反馈|讲)/u;
// 「他 / 她」+ 动词：前面是 其/别/另/这/那/也/都 时不算（「没有其他说明」不再误伤）
export const ZH_RELAY_TA_RE = /(?<![其别另这那也都])(?:他|她)(?:说|告诉|提到|确认过|回复|反馈|讲)/u;
export const ZH_RELAY_MISC_RE = /听说|据说|传闻|有人说过|按照文档|按文档|聊天记录里/u;
// 英文：来源短语锚定在小句开头（r3.3，避免「I updated the docs to state…」误判）；
// 来源名词 r3.3 补 CI / tests / test report / pipeline / build（「CI confirms the deploy is done」判转述）；
// r3.4（R4 M1）：锚定放宽为「小句开头允许 0–2 个修饰词，再接可选的 the / a / an / my / our +
// 来源名词 + 转述动词」（「Debug logs show…」「Audit logs confirm…」「Status reports show…」恢复判转述）；
// 但小句以人称 / 物主代词开头（i / we / you / they / he / she / it / this / that / these / those）不匹配
// ——那是用户自己在陈述，来源只是宾语（「I updated the docs to state…」「We looked at the logs」不算转述）。
export const EN_RELAY_SOURCE_RE = /^(?:(?!(?:i|we|you|they|he|she|it|this|that|these|those)\b)\S+\s+){0,2}(?:(?:the|a|an|my|our)\s+)?(?:logs?|dashboard|docs?|readme|tickets?|issues?|PR|release notes?|monitoring|alerts?|reports?|comments?|emails?|messages?|chats?|meeting notes?|status page|CI|tests?|test report|pipeline|build)(?:\s+\w+){0,2}?\s+(?:says?|said|shows?|showed|states?|stated|indicates?|indicated|confirms?|confirmed|mentions?|mentioned|notes?|noted|reports?|reported)\b/iu;
export const EN_RELAY_MISC_RE = /\b(?:according to|I heard|reportedly|they said|he said|she said|it says in|as stated in|as mentioned in|I was told|I've been told|I have been told|per the)\b|\bas (?:the )?docs? (?:say|state)\b|\b(?:my|the) (?:manager|colleague|teammate|boss|lead|customer|client|user)\s+(?:said|says|told me|confirmed|mentioned|reported)\b/iu;
// 第一人称自指（「我刚才说的」）：与转述短语同小句并存时豁免该小句
export const SELF_REF_RE = /(?:我|本人|我自己|咱们|我们)[^，。,.\n]{0,12}?(?:说|写|提)的?/u;
// 转述短语集合（isRelayedQuote 逐个 exec 取位置；全部无 g 标志）
export const RELAY_PARTS = [ZH_RELAY_SOURCE_RE, ZH_RELAY_PERSON_RE, ZH_RELAY_TA_RE, ZH_RELAY_MISC_RE, EN_RELAY_SOURCE_RE, EN_RELAY_MISC_RE];
// 合并词表（仅作布尔展示 / 兼容旧调用方；isRelayedQuote 用 RELAY_PARTS 取匹配位置做小句豁免）
export const RELAY_RE = new RegExp(RELAY_PARTS.map((re) => `(?:${re.source})`).join('|'), 'iu');
// 被否定的转述不算转述（「这是我说的，不是文档里写的」）：转述短语前紧邻这些词时豁免
export const RELAY_NEGATED_RE = /(?:不是|并非|不算|而非|不是我)\s*$|\bnot\s*$/iu;

// 建议式（r3.3 收窄 r3.2 的三条误拒）：
//   提议：只在动词用法上算——后接动词性成分（我提议等一周 / 提议等一周）算；
//     提议过、名词与被否决的提议（提议＋的/被/没/不、小句或句子末尾的「…的提议」）不算；
//   maybe：只在后紧跟代词（we/you/they/I）或情态动词（could/should/can/will/would）时算
//     （「Maybe it took longer」不算；「maybe wait a week」随之放行——改为声明）；
//   句末「如何 / 怎么样 / 怎样」：只在该小句不含 无论/不管/不论、且标记前一个字不是「不」时算
//     （「效果不怎么样」「无论结果如何」不算）。
//   what if、要不（要不然除外）、其余既有条目不变。
export const SUGGEST_RE = new RegExp([
  '建议|推荐|不妨|可以考虑|要不要考虑|或许可以',
  '要不(?!然)',
  '提议(?![过被没不的]|$|[，,。；;！？!?…\\n])',
  '(?:^|[，,、；;。！？!?\\n])(?:(?!无论|不管|不论)[^，,、；;。！？!?\\n])*(?<!不)(?:如何|怎么样|怎样)\\s*[?？]?\\s*$',
  "\\b(?:suggest|suggests|suggested|recommend|recommends|recommended|propose|proposes|proposed|maybe we could|we could|should we|could we|how about|what about|what if|let's consider|i'd suggest|i would suggest)\\b",
  '\\bmaybe\\s+(?=(?:we|you|they|i|could|should|can|will|would)\\b)',
].join('|'), 'iu');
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
