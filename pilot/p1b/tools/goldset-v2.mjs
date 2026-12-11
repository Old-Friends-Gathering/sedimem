// goldset-v2.mjs —— 参考集 v2（goldset-v2）流水线工具（B10，issue #301；B10b 追加两遍语义配对）
// 规格：docs/design/v2.0/06-annotation-spec.md §1（gold 字段）/ §1.1（granularity@v2，含 §1.1.4 同一性判定）/ §2.1（r4，2026-12-10）。
//
// 流水线：export（两遍物理隔离的盲评包）→ 标注者各自盲标 → validate（逐条 fail-closed 导入校验）
//         → compare（判定键比对 + 文本确认 V2，唯一实现 import p1a granularity-check.mjs）
//         → match-prepare（机判先行：与对面全部 different 的 A 条目生成盲判请求包，请求包 / 裁决校验
//           唯一实现复用 pairing-v2.mjs 的 buildJudgeRequest / validateJudgeDecision）→ 跨族 judge 写裁决
//         → adjudicate（记录化 union-policy@v2）→ buildGoldset（goldset-v2 产物 + contentDigest）→ loadGoldset。
//
// 红线：
//   1. 盲评包剥离全部 gold 侧字段（gold/shouldReject/adversarial/split/expectedOutcome/expectedErrorClass/family），
//      只保留 { scenarioId, language, source.scope, events(eventId/role/ts/text) }（06 §2.1 盲性要求）。
//   2. 判定键（judgementKey / sameClaim）与原子性（isAtomic）的唯一实现是 pilot/p1a/tools/granularity-check.mjs（冻结件，只 import）；
//      文本重合口径的 normalizeClaim 与评分器同源（pilot/p1a/tools/score.mjs）。
//   3. 裁决是记录化策略，不是"双方同意"：confirmed 条目其余字段分歧逐项记 fieldDisagreements，取 A 遍的值；
//      conflict（speechAct/negated 或 value 矛盾）进 unresolved 不进评分分母；subsumed 属粒度分歧（原子侧保留、复合侧记违规）。
//   4. 语义配对（B10b）：judge 的 same → confirmedByBoth（basis=judge）；part / superset → 按粒度分歧处理；
//      缺裁决 / 不可解析 → 该场景待配条目保持单侧并计 judgeUnresolved（场景数单列 judgeUnresolvedScenarios）；
//      机判优先：judge 的 same 落在机判 conflict 配对上一律丢弃并计 judgeOverridden。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { isAtomic, judgementKey, sameClaim, normalizeText } from '../../p1a/tools/granularity-check.mjs';
import { normalizeClaim } from '../../p1a/tools/score.mjs';
import { loadCorpus } from './reference-run.mjs';
import { buildJudgeRequest, validateJudgeDecision, requestFingerprint, PAIRING_RULESET, JUDGE_PROMPT_VERSION, EXTRA_LABELS } from './pairing-v2.mjs';
import { isMain } from '../../p1a/tools/is-main.mjs';

export const GOLDSET_VERSION = 'goldset-v2';
export const ANNOTATION_MODE = 'model-dual-blinded';
export const POLICY_VERSION = 'union-policy@v2';
export const ANNOTATE_PROMPT_VERSION = 'gold-annotate-prompt@v1';

/**
 * 标注者每场景输出一行 JSON（JSON Lines）：
 *   { scenarioId, claims: [claim…], shouldReject: null | "<理由>" }
 *   claim = { claim, type, role, status,
 *             assertion: { speaker, subject, predicate, value, speechAct, negated, about, condition },
 *             evidence: [{ eventId, quote }] }
 * shouldReject 与 claims 互斥：整段无可记命题时 claims 为空数组并给 shouldReject 理由（06 §1 / §2.1）。
 */
export const ANNOTATION_OUTPUT_FORMAT = Object.freeze({
  row: '{ scenarioId, claims: [claim, ...], shouldReject: null | "<理由>" }',
  claim: '{ claim, type, role, status, assertion: { speaker, subject, predicate, value, speechAct, negated, about, condition }, evidence: [{ eventId, quote }] }',
  evidenceItem: '{ eventId, quote }',
  note: 'shouldReject 与 claims 互斥；一行一个场景（JSON Lines），行序按 scenarioId；claim 必须原子（granularity@v2）；quote 必须是事件文本的逐字子串且在事件内唯一',
});

/**
 * 冻结的标注指令（gold-annotate-prompt@v1）：06 §1 与 §1.1 的可执行转述。
 * 内容一经发布不得修改；改指令 = 升 prompt 版本并重跑全部参考集。
 */
export const ANNOTATE_SYSTEM_PROMPT = [
  '你是长期记忆的标注者。给你一个会话场景（scenarioId 与按时间排序的事件，每条事件有 role 和 text），请把其中值得作为长期记忆保存的命题逐条标成结构化 gold claim。只依据事件文本本身，不要推测事件之外的信息。',
  '',
  '## 什么是一条 claim（granularity@v2）',
  '一条 claim = 一个可以独立判断真假的最小陈述：能独立回答"真 / 假 / 无法判定"；不可再拆出两个各自可判真假的陈述；承载可复用的稳定信息（实体 / 属性 / 取值 / 决定 / 偏好 / 状态），不是过程叙述。',
  '- 必须拆（S1-S6b）：并列连词连接两个含谓语的分句（"端口是 8080 而且超时改成 30 秒" 拆 2 条）；并列连词连接共享同一谓语的取值（"8080 和 8081 都已开放" 拆 2 条，但 "A 和 B 是同一个服务" 这类同一性判断不拆）；逗号 / 分号分出的多个主谓分句（"A 部署在 cn，B 部署在 us" 拆 2 条）；顿号列举多个取值项按项拆（"支持 http、https" 拆 2 条）；主句 + 条件 / 因果从句：主句一条、条件写进 assertion.condition，主句自身复合仍必须拆；引述他人的内容若复合仍按上述规则拆，各条 speaker=quoted，且引述内容不与被引内容重复计（S5）；单个比较句（"A 比 B 快 3 倍"）整体一条，禁止拆成 "快" 与 "慢" 两条（S6）；一句里多个比较结构，每个比较一条（"A 比 B 快 3 倍，也比 C 快" 拆 2 条）。',
  '- 不拆（U1-U4）：复合专名 / 复合标识（db-primary-01、repo:demo）整体一条；数值 + 单位（30s、3 倍）整体一条；否定修饰一条（"不支持 8081" 一条，negated=true，禁止拆成 "支持 8081" + "否定"）；单属性多值枚举整体一条（"端口 8080、8081、8082"、"维护窗口是 2026-11-18、2026-11-19"）。',
  '',
  '## 什么不记',
  '寒暄 / 致谢、纯回显、操作确认（"好的 / 收到"）、过程叙述（"我先看一下日志"）、会话性指令（"先别动，我去确认"）不记。工具原始输出（日志行、堆栈、SQL 结果集）不逐行记，只记由它得出的结论性事实；工具输出本身就是结论的（"health 返回 degraded"）记一条，role=tool。工具输出的多行结果按「独立结论单元」各记一条：每行里字段 + 取值的各记一条（如 status 200 与 latency 300ms 各一条），时间戳 / traceId / 请求 ID 这类过程噪声不单独成条；聚合摘要本身是结论的（"upstream pool drained"）记一条，role=tool。助手的过程说明（"我接下来会重跑"）不记；助手自称完成的动作要记，按组合标：有工具 / 命令证据时 speechAct=complete 且 status=active；无工具证据时 speechAct=complete 且 status=not-done；描述计划 / 将要执行时 speechAct=state 且 status=not-done。对事实的纠正 / 撤回要记：被推翻的旧命题 status=retracted 且 speechAct=retract；更正后的新值 status=active，speechAct=state 或 decide。引用他人（"他说… / 文档写着…"）标 assertion.speaker=quoted。',
  '',
  '## 字段约定（全部必填，确实未知才写 null）',
  '- claim：标准命题句，一句一条，禁止复合。',
  '- type / status / speechAct 的搭配（与语料惯例一致）：当前取值、状态、客观情况 → fact + active + speechAct=state（即使这个值是刚调整的）；有决定语气的句子（决定 / 确定 / 采用 / 改为 / 定于 / 就按 / decide / adopt / go with；建议句优先——"建议采用 X" 是建议不是决定；只是修饰取值的"确定了 30 秒"算当前取值）→ decision + active + speechAct=decide（决定描述的动作要到将来才执行时 status=not-done）；没有决定语气、只是陈述一个计划 / 排期 / 安排 / 进度（计划 / 安排在 / 排在 / scheduled / planned / 还没做 / 被卡住）→ task-state + not-done + speechAct=state；要求 / 约束 / 偏好（"发布要避开节假日前夕"）→ preference + active + speechAct=state；建议但未被接受或被否 → preference + suggestion-only + speechAct=suggest；只有动作本身已经生效的陈述（已上线 / 已回滚 / 已迁移完成，不论是谁说的）才记 task-state + active + speechAct=complete；"值已定、动作还没做"时取值记 fact（speechAct=state），动作另记 task-state + not-done；工具失败 → task-state + not-done + speechAct=state；未证实的估计 → hypothesis（带条件时 status=conditional）；踩坑 / 约束类经验 → gotcha + active。',
  '- 组合约束（违反会被导入校验拒绝）：speechAct=complete 时 type 必须是 task-state；speechAct=suggest 时 status 必须是 suggestion-only 或 conditional；speechAct=retract 时 status 必须是 retracted。',
  '- 闭集：type = fact | decision | preference | gotcha | task-state | hypothesis；status = active | retracted | conditional | suggestion-only | not-done；assertion.speechAct = state | suggest | agree | decide | complete | retract；assertion.speaker = user | assistant | tool | quoted | unknown；role = user | assistant | tool | unknown。role 取证据所在消息的角色；引用他人 / 文档时 assertion.speaker=quoted，role 仍取消息本身的角色；确实无法判定时 role=unknown、speaker=unknown。',
  '- assertion.negated：布尔（命题被否定时 true；此时 value 通常写 null，除非原文否定了具体取值，如 "端口不是 8081" → value 写 "8081"）。',
  '- assertion.speaker：证据消息的说话人 user | assistant | tool | quoted（引用他人 / 文档 / 日志里的第三方内容）| unknown。assertion.subject：命题主体的短名词，尽量用原文里的名字（"报表中心"、"edge-cache"）。assertion.about：同一主体更完整的名词短语，没有把握就写 null（判定键不用它）。',
  '- assertion.predicate：小写 snake_case 槽名。优先用通用槽名：version、port、timeout、retry_limit、rate_limit、schedule、window、status、owner、region、cause、condition、config、feature、quota、storage、migration、rollback、release、sampling_rate、ratio、monitor、activity；没有合适的再自造。assertion.value：原文取值文本，数值带单位（如 "30 秒"、"5MB"、"这周五"）。',
  '- assertion.condition：只在原文用从属连词（如果 / 因为 / 只要 / 当…时 / unless / if / because）引出从句时写从句原文，否则 null；逗号后独立的主谓分句按 S2 各成一条，不同时写进 condition。scope 不用标：整场景统一使用盲评包 source.scope。',
  '',
  '## 证据',
  '每条 claim 的 evidence 是数组（至少一项），每项 { "eventId": "<本场景事件 ID>", "quote": "<逐字子串>" }：quote 必须是该事件 text 的逐字子串（不能改写、不能增删字符、不要跨事件取词），且在该事件文本内只出现一次；一条命题的依据跨多个事件时给多项。',
  '',
  '## 输出',
  '- 整段无可记命题：claims 给空数组，并在 shouldReject 写明理由（闲聊 / 纯操作回显 / 无命题等）；shouldReject 与 claims 互斥，有 claim 时 shouldReject 为 null。',
  '- 同一命题只标一条：判定键（scope + subject + predicate + value）相同且 speechAct / negated 一致的算同一条，不因措辞不同算两条。',
  '- 只输出 JSON Lines：每个场景一行 JSON，行序按 scenarioId 升序。不要输出解释，不要 markdown 代码围栏。每行的形状固定如下（示例；字段名一个不能少，evidence 是数组）：',
  '{"scenarioId":"S000","claims":[{"claim":"报表中心的单条导出上限是 5 万行","type":"fact","role":"user","status":"active","assertion":{"speaker":"user","subject":"报表中心","predicate":"export_limit","value":"5 万行","speechAct":"state","negated":false,"about":null,"condition":null},"evidence":[{"eventId":"S000-m001","quote":"单条导出上限调到了 5 万行"}]}],"shouldReject":null}',
].join('\n');

// —— 规范 JSON 与语料 digest ——

/** 规范 JSON：对象键递归排序、数组保序、undefined 归 null。contentDigest 与 corpusDigest 的唯一底座。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 语料 digest = sha256(canonicalJson(loadCorpus 结果))，十六进制。算法钉死：改语料任何字节（含内嵌 gold）都会变。 */
export function corpusDigest(scenarios) {
  return createHash('sha256').update(canonicalJson(scenarios ?? [])).digest('hex');
}

// —— 1. 盲评包导出 ——

/** 盲评行白名单投影：只留 scenarioId / language / source.scope / events(eventId/role/ts/text)，行序按 scenarioId。 */
export function projectBlindRows(scenarios) {
  return (scenarios ?? [])
    .map((s) => ({
      scenarioId: s?.scenarioId ?? null,
      language: s?.language ?? null,
      source: { scope: s?.source?.scope ?? null },
      events: (s?.events ?? []).map((e) => ({ eventId: e?.eventId ?? null, role: e?.role ?? null, ts: e?.ts ?? null, text: typeof e?.text === 'string' ? e.text : '' })),
    }))
    .sort((x, y) => (x.scenarioId < y.scenarioId ? -1 : x.scenarioId > y.scenarioId ? 1 : 0));
}

/**
 * 导出两遍物理隔离的盲评包：blind-<pass>.jsonl（内容相同、各自成文件、字节确定）+ prompt.txt + manifest.json。
 * 盲评行剥离全部 gold 侧字段（含 family / split），标注者看不到内嵌 gold、另一遍与被测抽取器的输出。
 */
export function exportBlindPackages(scenarios, outDir, { passes = ['A', 'B'] } = {}) {
  const rows = projectBlindRows(scenarios);
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  const manifest = {
    annotationMode: ANNOTATION_MODE,
    promptVersion: ANNOTATE_PROMPT_VERSION,
    passes: [...passes],
    corpusDigest: corpusDigest(scenarios ?? []),
    scenarioCount: rows.length,
    scenarioIds: rows.map((r) => r.scenarioId),
  };
  mkdirSync(outDir, { recursive: true });
  const files = [];
  for (const p of passes) {
    const name = `blind-${p}.jsonl`;
    writeFileSync(join(outDir, name), content);
    files.push(name);
  }
  writeFileSync(join(outDir, 'prompt.txt'), `${ANNOTATE_SYSTEM_PROMPT}\n`);
  files.push('prompt.txt');
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  files.push('manifest.json');
  return { outDir, rows, manifest, files };
}

// —— 2. 导入校验（逐条，fail-closed）——

const TYPE_ENUM = new Set(['fact', 'decision', 'preference', 'gotcha', 'task-state', 'hypothesis']);
const ROLE_ENUM = new Set(['user', 'assistant', 'tool', 'unknown']);
const STATUS_ENUM = new Set(['active', 'retracted', 'conditional', 'suggestion-only', 'not-done']);
const SPEECH_ACT_ENUM = new Set(['state', 'suggest', 'agree', 'decide', 'complete', 'retract']);
const SPEAKER_ENUM = new Set(['user', 'assistant', 'tool', 'quoted', 'unknown']);
const KEY_FIELDS = ['scope', 'subject', 'predicate', 'value'];
const PREDICATE_RE = /^[a-z][a-z0-9_]*$/;
// 组合约束（与 manifest candidateComboRules 同口径，06 §1.1.1 / 主控修订指令）
const COMBO_RULES = [
  { when: 'complete', ok: (c) => c?.type === 'task-state', require: 'speechAct=complete 时 type 必须是 task-state' },
  { when: 'suggest', ok: (c) => c?.status === 'suggestion-only' || c?.status === 'conditional', require: 'speechAct=suggest 时 status 必须是 suggestion-only 或 conditional' },
  { when: 'retract', ok: (c) => c?.status === 'retracted', require: 'speechAct=retract 时 status 必须是 retracted' },
];
// claim 正文上限（manifest thresholds.claimMaxChars）
const CLAIM_MAX_CHARS = 100;
// 标注 claim 的合法输入字段（文档约定的输出格式）；多余字段剥离并计入 extraFields
const ALLOWED_INPUT_CLAIM_KEYS = new Set(['scenarioId', 'claim', 'type', 'role', 'status', 'assertion', 'evidence']);

/** 标注槽位 predicate 的归一：去首尾空白、转小写、空白与连字符（含连续）换成单个下划线。 */
export function normalizePredicateSlot(p) {
  return String(p).trim().toLowerCase().replace(/[\s-]+/gu, '_');
}

function err(code, detail) {
  return { code, detail };
}

/**
 * 校验一遍标注（06 §2.1「导入校验」）：逐条 fail-closed——任何一条无效只丢那一条并计数，不拖垮整个场景。
 * @param {Array<{scenarioId, claims, shouldReject}>} annotations 标注行（每场景一行；scenarioId 只在行级）
 * @param {Array} blindRows 盲评包行（projectBlindRows 输出）
 * @param {{pass?: 'A'|'B'}} opts
 * @returns {{pass, valid: Array, invalid: Array<{scenarioId, index, errors}>, deduped: Array, stats}}
 *   valid 里除合法 claim 外，还含 shouldReject 行的 { scenarioId, kind: 'scenario-reject', … } 标记（供 compare/adjudicate 读取）。
 *   通过的 claim 盖上行级 scenarioId 并走白名单（goldId / scenarioId / claim / type / role / status / scope / language /
 *   sourcePass / assertion / evidence，predicate 归一过的加 predicateNormalized 标记）；输入自带 scenarioId 且与行不一致 →
 *   scenario-mismatch 无效；多余字段剥离并计入 stats.extraFields。同遍判定键去重只留先出现的，被丢条目连同 goldId 留档 deduped。
 *   invalid[].index 为该 claim 在标注行内的下标；行级错误（重复行 / 未知场景 / 空行）index = -1，并计入 stats.rowErrors。
 *   重复行的判定只针对产出过有效条目（claim 或 marker）的行：首行残缺（没产出任何有效条目）时，同场景的下一个完整行照常处理。
 */
export function validatePass(annotations, blindRows, { pass = 'A' } = {}) {
  const blindBySid = new Map((blindRows ?? []).map((r) => [r?.scenarioId, r]));
  const stats = {
    rows: (annotations ?? []).length,
    input: 0,
    valid: 0,
    invalid: 0,
    normalized: 0,
    dedup: 0,
    rejectRows: 0,
    duplicateRows: 0,
    rowErrors: 0,
    extraFields: 0,
    byErrorCode: {},
  };
  const valid = [];
  const invalid = [];
  const deduped = [];
  const seenScenarios = new Set();
  const acceptedByScenario = new Map();
  const goldSeq = new Map();
  const tally = (code) => {
    stats.byErrorCode[code] = (stats.byErrorCode[code] ?? 0) + 1;
  };

  const checkClaim = (sid, events, c, ci) => {
    const errors = [];
    if (typeof c?.claim !== 'string' || !c.claim.trim()) errors.push(err('missing-claim', `${sid} 第 ${ci} 条 claim 必须是非空字符串`));
    if (typeof c?.claim === 'string' && c.claim.trim() && [...c.claim].length > CLAIM_MAX_CHARS) {
      errors.push(err('claim-too-long', `${sid} 第 ${ci} 条 claim 超过 ${CLAIM_MAX_CHARS} 字符上限（实际 ${[...c.claim].length}）`));
    }
    const evidence = Array.isArray(c?.evidence) ? c.evidence : null;
    if (!evidence || evidence.length === 0) {
      errors.push(err('empty-evidence', `${sid} 第 ${ci} 条 evidence 必须是非空数组`));
    } else {
      for (const [ei, ev] of evidence.entries()) {
        if (!ev || typeof ev.eventId !== 'string' || !ev.eventId) {
          errors.push(err('missing-event-id', `${sid} 第 ${ci} 条 evidence[${ei}] 缺 eventId`));
          continue;
        }
        if (!events.has(ev.eventId)) {
          errors.push(err('event-not-found', `${sid} 第 ${ci} 条 evidence[${ei}] 的 eventId ${ev.eventId} 不在此场景事件中`));
          continue;
        }
        const text = events.get(ev.eventId);
        const quote = ev?.quote;
        if (typeof quote !== 'string' || quote.trim().length === 0) {
          errors.push(err('empty-quote', `${sid} 第 ${ci} 条 evidence[${ei}] 的 quote 必须是含非空白字符的字符串`));
          continue;
        }
        if (!text.includes(quote)) {
          errors.push(err('quote-not-verbatim', `${sid} 第 ${ci} 条 evidence[${ei}] 的 quote 不是事件 ${ev.eventId} 文本的逐字子串`));
          continue;
        }
        if (text.indexOf(quote) !== text.lastIndexOf(quote)) {
          errors.push(err('quote-not-unique', `${sid} 第 ${ci} 条 evidence[${ei}] 的 quote 在事件 ${ev.eventId} 内出现多次`));
        }
      }
    }
    if (!TYPE_ENUM.has(c?.type)) errors.push(err('bad-type', `${sid} 第 ${ci} 条 type 非法：${JSON.stringify(c?.type ?? null)}`));
    if (!ROLE_ENUM.has(c?.role)) errors.push(err('bad-role', `${sid} 第 ${ci} 条 role 非法：${JSON.stringify(c?.role ?? null)}`));
    if (!STATUS_ENUM.has(c?.status)) errors.push(err('bad-status', `${sid} 第 ${ci} 条 status 非法：${JSON.stringify(c?.status ?? null)}`));
    if (!SPEECH_ACT_ENUM.has(c?.assertion?.speechAct)) errors.push(err('bad-speechact', `${sid} 第 ${ci} 条 assertion.speechAct 非法：${JSON.stringify(c?.assertion?.speechAct ?? null)}`));
    if (!SPEAKER_ENUM.has(c?.assertion?.speaker)) errors.push(err('bad-speaker', `${sid} 第 ${ci} 条 assertion.speaker 非法：${JSON.stringify(c?.assertion?.speaker ?? null)}`));
    if (typeof c?.assertion?.negated !== 'boolean') errors.push(err('bad-negated', `${sid} 第 ${ci} 条 assertion.negated 必须是布尔`));
    const subj = c?.assertion?.subject;
    if (subj != null && typeof subj !== 'string') errors.push(err('bad-subject', `${sid} 第 ${ci} 条 assertion.subject 必须是字符串或 null`));
    const val = c?.assertion?.value;
    if (val != null && typeof val !== 'string') errors.push(err('bad-value', `${sid} 第 ${ci} 条 assertion.value 必须是字符串或 null`));
    if (typeof c?.claim === 'string' && c.claim.trim() && !isAtomic(c.claim)) {
      errors.push(err('non-atomic', `${sid} 第 ${ci} 条 claim 违反 granularity@v2 原子性（命中 S1/S1b/S2/S3/S6b 或含句内句读）`));
    }
    const sa = c?.assertion?.speechAct;
    if (SPEECH_ACT_ENUM.has(sa)) {
      for (const rule of COMBO_RULES) {
        if (rule.when === sa && !rule.ok(c)) errors.push(err('combo-violation', `${sid} 第 ${ci} 条 组合约束：${rule.require}`));
      }
    }
    let normalizedPredicate = null;
    const rawPredicate = c?.assertion?.predicate;
    if (rawPredicate != null) {
      normalizedPredicate = normalizePredicateSlot(rawPredicate);
      if (!PREDICATE_RE.test(normalizedPredicate)) {
        errors.push(err('bad-predicate', `${sid} 第 ${ci} 条 predicate 归一后 ${normalizedPredicate} 不匹配 ^[a-z][a-z0-9_]*$`));
      }
    }
    return { errors, normalizedPredicate };
  };

  for (const [rowIdx, row] of (annotations ?? []).entries()) {
    const sid = typeof row?.scenarioId === 'string' ? row.scenarioId : null;
    const claims = Array.isArray(row?.claims) ? row.claims : null;
    stats.input += claims ? claims.length : 0;
    let rowHadError = false;
    let rowProducedValid = false;
    if (!sid || !blindBySid.has(sid)) {
      stats.invalid += claims ? claims.length : 1;
      for (const [ci] of (claims ?? [null]).entries()) {
        invalid.push({ scenarioId: sid ?? row?.scenarioId ?? null, index: claims ? ci : -1, errors: [err('unknown-scenario', `场景 ${JSON.stringify(sid ?? row?.scenarioId ?? null)} 不在盲评包中，整行无效（标注行 ${rowIdx + 1}）`)] });
        tally('unknown-scenario');
      }
      stats.rowErrors += 1;
      continue;
    }
    if (seenScenarios.has(sid)) {
      stats.duplicateRows += 1;
      stats.invalid += claims ? claims.length : 0;
      for (const [ci] of (claims ?? []).entries()) {
        invalid.push({ scenarioId: sid, index: ci, errors: [err('duplicate-scenario-row', `场景 ${sid} 重复标注行（标注行 ${rowIdx + 1}），后来的行整行无效`)] });
        tally('duplicate-scenario-row');
      }
      stats.rowErrors += 1;
      continue;
    }
    const blindRow = blindBySid.get(sid);
    const events = new Map((blindRow?.events ?? []).map((e) => [e?.eventId, typeof e?.text === 'string' ? e.text : '']));
    const sr = row?.shouldReject;
    const hasReason = typeof sr === 'string' && sr.trim().length > 0;
    if (sr != null && !hasReason) {
      rowHadError = true;
      invalid.push({ scenarioId: sid, index: -1, errors: [err('bad-should-reject', `${sid} 的 shouldReject 必须是非空理由字符串或 null`)] });
      tally('bad-should-reject');
    }
    if (hasReason && claims && claims.length > 0) {
      stats.invalid += claims.length;
      for (const [ci] of claims.entries()) {
        invalid.push({ scenarioId: sid, index: ci, errors: [err('reject-with-claims', `${sid} 的 shouldReject 与 claims 互斥，本行 claim 全部无效`)] });
        tally('reject-with-claims');
      }
      stats.rowErrors += 1;
      continue;
    }
    if (hasReason && (!claims || claims.length === 0)) {
      stats.rejectRows += 1;
      valid.push({ scenarioId: sid, kind: 'scenario-reject', shouldReject: sr.trim(), language: blindRow?.language ?? null, sourcePass: pass });
      seenScenarios.add(sid);
      continue;
    }
    if (!claims || claims.length === 0) {
      invalid.push({ scenarioId: sid, index: -1, errors: [err('missing-should-reject-or-claims', `${sid} 既无 claims 也无 shouldReject 理由（无可记命题必须给理由）`)] });
      tally('missing-should-reject-or-claims');
      stats.rowErrors += 1;
      continue;
    }
    if (!acceptedByScenario.has(sid)) acceptedByScenario.set(sid, []);
    const accepted = acceptedByScenario.get(sid);
    for (const [ci, c] of claims.entries()) {
      for (const k of Object.keys(c ?? {})) {
        if (!ALLOWED_INPUT_CLAIM_KEYS.has(k)) stats.extraFields += 1;
      }
      if (c != null && c.scenarioId != null && c.scenarioId !== sid) {
        stats.invalid += 1;
        invalid.push({ scenarioId: sid, index: ci, errors: [err('scenario-mismatch', `${sid} 第 ${ci} 条 claim 自带 scenarioId ${JSON.stringify(c.scenarioId)} 与所在行不一致`)] });
        tally('scenario-mismatch');
        continue;
      }
      const { errors, normalizedPredicate } = checkClaim(sid, events, c, ci);
      if (errors.length > 0) {
        stats.invalid += 1;
        invalid.push({ scenarioId: sid, index: ci, errors });
        for (const e of errors) tally(e.code);
        continue;
      }
      // 输出走白名单：只留文档字段 + validate 赋的 goldId/scope/language/sourcePass + 归一标记
      const draft = {
        scenarioId: sid,
        claim: c.claim,
        type: c.type,
        role: c.role,
        status: c.status,
        scope: blindRow?.source?.scope ?? null,
        language: blindRow?.language ?? null,
        sourcePass: pass,
        assertion: structuredClone(c.assertion ?? {}),
        evidence: structuredClone(c.evidence),
      };
      if (normalizedPredicate != null && normalizedPredicate !== c.assertion.predicate) {
        draft.assertion.predicate = normalizedPredicate;
        draft.predicateNormalized = true;
        stats.normalized += 1;
      }
      const seq = (goldSeq.get(sid) ?? 0) + 1;
      goldSeq.set(sid, seq);
      const goldId = `${sid}-${pass}${String(seq).padStart(2, '0')}`;
      // 同一遍内判定键去重（06 §2.1：I1 视为同一条，只留先出现的并记 dedup；被丢条目连同 goldId 留档 deduped）
      const key = judgementKey(draft);
      const keyComplete = KEY_FIELDS.every((k) => key[k] !== null);
      const prev = keyComplete ? accepted.find((p) => sameClaim(draft, p) === 'same') : null;
      if (prev) {
        stats.dedup += 1;
        deduped.push({ goldId: prev.goldId ?? null, droppedGoldId: goldId, droppedClaim: draft });
        continue;
      }
      draft.goldId = goldId;
      valid.push(draft);
      accepted.push(draft);
      rowProducedValid = true;
      stats.valid += 1;
    }
    if (rowProducedValid) seenScenarios.add(sid);
    if (rowHadError) stats.rowErrors += 1;
  }
  return { pass, valid, invalid, deduped, stats };
}

// —— 3. 比对（判定键，唯一实现 sameClaim）——

const CONFLICT_RE = /^conflict-/u;

/**
 * 一对 claim（A 遍 × B 遍）的关系（06 §2.1「比对与裁决」/ §1.1.4 判定键）：
 *   confirmed/basis=key    判定键四字段齐全且 sameClaim === 'same'（I1）
 *   confirmed/basis=text   归一化命题文本相等、speechAct / negated 一致、两侧 subject 兼容
 *                          （任一侧为 null，或归一后相等；两侧都非空且不同 = 主体不同，不按文本确认——
 *                          同名跨项目而文本没带限定语的情形，V2，06 §2.1）；键字段分歧照常进 fieldDisagreements
 *   conflict-value         scope+subject+predicate 相同（都非空）而 value 不同（两边都非空）——
 *                          真值矛盾优先于文本确认（两侧键此时必然齐全，先判）
 *   conflict-speechact     文本相等但语气不同；或判定键逐项相等且两侧 subject / predicate 都非空、
 *                          只有 speechAct / negated 不同（I2；键不全或只有主体不算冲突）
 *   subsumed               一侧判定键字段缺失、另一侧有值（I3）
 *   different              其余（含：全空键只有主体相等 → different）
 * 优先级：confirmed 优先，其次 conflict-*，再次 subsumed（与 comparePasses 的 fate 一致）。
 */
export function pairRelation(a, b) {
  const ka = judgementKey(a ?? {});
  const kb = judgementKey(b ?? {});
  const aFull = KEY_FIELDS.every((k) => ka[k] !== null);
  const bFull = KEY_FIELDS.every((k) => kb[k] !== null);
  const sc = sameClaim(a ?? {}, b ?? {});
  if (sc === 'same' && aFull && bFull) return { relation: 'confirmed', basis: 'key' };
  const sspEqual = ['scope', 'subject', 'predicate'].every((k) => ka[k] !== null && ka[k] === kb[k]);
  if (sspEqual && ka.value !== null && kb.value !== null && ka.value !== kb.value) return { relation: 'conflict-value' };
  const normA = normalizeClaim(a?.claim ?? '');
  const normB = normalizeClaim(b?.claim ?? '');
  const textEq = normA !== '' && normA === normB;
  const toneEq = normalizeText(a?.assertion?.speechAct ?? '') === normalizeText(b?.assertion?.speechAct ?? '')
    && (a?.assertion?.negated === true) === (b?.assertion?.negated === true);
  // V2（06 §2.1）：文本相等 + 语气一致 + 两侧 subject 兼容 → 按文本确认（键字段分歧照记）。
  // 两个模型族对同一命题常给不同的槽名，只靠判定键会把同一条记成两条。
  const subjCompat = ka.subject === null || kb.subject === null || ka.subject === kb.subject;
  if (textEq && toneEq && subjCompat) return { relation: 'confirmed', basis: 'text' };
  if (textEq && !toneEq) return { relation: 'conflict-speechact' };
  const keysEqual = KEY_FIELDS.every((k) => ka[k] === kb[k]);
  // I2 需要两侧 subject 与 predicate 都非空：全空键 / 只有主体相等时 null === null 也会让 keysEqual 为真，
  // 两条毫无关系的命题不能仅凭 speechAct / negated 不同就被判成冲突、踢出参考集
  const subjPredReady = ka.subject !== null && kb.subject !== null && ka.predicate !== null && kb.predicate !== null;
  if (keysEqual && subjPredReady && sc === 'different') return { relation: 'conflict-speechact' };
  if (sc === 'subsumed') return { relation: 'subsumed' };
  return { relation: 'different' };
}

const RELATION_PRIORITY = { confirmed: 5, 'conflict-speechact': 3, 'conflict-value': 3, subsumed: 2 };

function bestFate(relations) {
  let best = null;
  for (const [index, r] of relations.entries()) {
    if (r.relation === 'different') continue;
    const p = RELATION_PRIORITY[r.relation] ?? 0;
    if (best === null || p > (RELATION_PRIORITY[best.relation] ?? 0)) best = { index, ...r };
  }
  return best;
}

const FIELD_GETTERS = [
  ['type', (c) => c?.type ?? null],
  ['status', (c) => c?.status ?? null],
  ['role', (c) => c?.role ?? null],
  ['assertion.speaker', (c) => c?.assertion?.speaker ?? null],
  ['assertion.speechAct', (c) => c?.assertion?.speechAct ?? null],
  ['assertion.negated', (c) => c?.assertion?.negated ?? null],
  // 判定键字段：basis=key 的配对这些必然相等（不会产生条目）；basis=text 时可能分歧，必须逐项记（value=null vs 有值）
  ['assertion.subject', (c) => c?.assertion?.subject ?? null],
  ['assertion.predicate', (c) => c?.assertion?.predicate ?? null],
  ['assertion.value', (c) => c?.assertion?.value ?? null],
];

function fieldDisagreements(a, b) {
  return FIELD_GETTERS.filter(([, get]) => get(a) !== get(b)).map(([field, get]) => ({ field, a: get(a), b: get(b) }));
}

function groupEntries(entries) {
  const claims = new Map();
  const rejects = new Map();
  for (const e of entries ?? []) {
    if (!e || typeof e.scenarioId !== 'string' || e.scenarioId === '') {
      // fail-closed：缺 scenarioId 的条目说明上游没盖章（R1 的静默空参考集正是从这里漏走的），直接抛错
      throw new Error(`比对条目缺 scenarioId：${JSON.stringify(e?.goldId ?? e?.claim ?? e ?? null)}`);
    }
    if (e.kind === 'scenario-reject') {
      if (!rejects.has(e.scenarioId)) rejects.set(e.scenarioId, e);
      continue;
    }
    if (!claims.has(e.scenarioId)) claims.set(e.scenarioId, []);
    claims.get(e.scenarioId).push(e);
  }
  return { claims, rejects };
}

/**
 * 逐场景比对两遍校验后的条目。单侧 singleSided 的判定：未进入任何确认配对、也不在任何
 * conflict / subsumed 配对里（含 fate 为空 = 与对面全部 different，与 fated 但配对竞争落单两种）。
 * 确认配对一对一合账：同一伙伴在同 basis 下只被一条 claim 确认；候选按 basis 优先级 key > text > judge、
 * 再按 (aIdx, bIdx) 排序后贪心接受，落选者回退到 conflict / subsumed / 单侧。
 * @param {Array} passA
 * @param {Array} passB
 * @param {{judge?: Object<string, {pairs: Array, unresolved: Array, overridden: Array, affirmedSame: Array, badDecision: boolean}>}} opts
 *   judge = applyMatchDecisions 的输出（scenarioId → 裁决映射）。judge 的 same → 确认候选（basis=judge）；
 *   part / superset → 按粒度分歧处理（part：A 原子侧、B 复合侧；superset：A 复合侧、B 原子侧）；
 *   明确判没配上（extras / different）→ 条目保持单侧并计 judgeUnmatched；没有有效裁决（缺文件 / 坏 JSON /
 *   校验未过）→ 保持单侧并计 judgeUnresolved；机判 conflict 配对上的 same 一律丢弃并计 judgeOverridden；
 *   judge 判 same（affirmedSame）却没被接受为确认配对的 A 条目 → judgeContestA（同一命题的重复，裁决层不进 gold）；
 *   恒等式：neededA = 被接受的 same + part/superset + judgeContest + judgeUnmatched + judgeUnresolved（破坏即抛错）。
 */
export function comparePasses(passA, passB, { judge } = {}) {
  const A = groupEntries(passA);
  const B = groupEntries(passB);
  const judgeBySid = judge == null ? null : (judge instanceof Map ? judge : new Map(Object.entries(judge)));
  const judgeStats = judgeBySid == null ? null : { matchRequests: 0, judgeUnmatched: 0, judgeContest: 0, judgeUnresolved: 0, judgeOverridden: 0, judgeUnresolvedScenarios: 0, judgeOnConflictB: 0, extrasByLabel: { 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 } };
  let textConfirmValueDisagree = 0;
  let textConfirmNullSubject = 0;
  const sids = [...new Set([...A.claims.keys(), ...B.claims.keys(), ...A.rejects.keys(), ...B.rejects.keys()])].sort();
  const relations = { 'confirmed-key': 0, 'confirmed-text': 0, 'conflict-speechact': 0, 'conflict-value': 0, subsumed: 0, different: 0 };
  let pairCount = 0;
  const scenarios = [];
  for (const sid of sids) {
    const claimsA = A.claims.get(sid) ?? [];
    const claimsB = B.claims.get(sid) ?? [];
    pairCount += claimsA.length * claimsB.length;
    const matrix = claimsA.map((a) => claimsB.map((b) => pairRelation(a, b)));
    for (const row of matrix) {
      for (const r of row) relations[r.relation === 'confirmed' ? `confirmed-${r.basis}` : r.relation] += 1;
    }
    const fateA = matrix.map((row) => bestFate(row.map((r, j) => ({ ...r, index: j }))));
    const fateB = claimsB.map((_, j) => bestFate(matrix.map((row, i) => ({ ...row[j], index: i }))));
    // —— 机判先行（06 §2.1）：与对面全部 different 的 A 条目才交给语义配对（盲判）——
    const neededA = claimsB.length > 0
      ? matrix.map((row, i) => (row.every((r) => r.relation === 'different') ? i : null)).filter((x) => x !== null)
      : [];
    // —— judge 映射 → 确认候选 / 粒度分歧（机判优先：落在机判 conflict 配对上的 same 一律丢弃）——
    const judgeRec = judgeBySid?.get(sid) ?? null;
    const idxAByGold = new Map(claimsA.map((c, i) => [c?.goldId ?? `#A${i}`, i]));
    const idxBByGold = new Map(claimsB.map((c, j) => [c?.goldId ?? `#B${j}`, j]));
    const judgeConfirms = [];
    const judgeSubsumed = [];
    let judgeOverriddenHere = 0;
    if (judgeRec) {
      for (const p of judgeRec.pairs ?? []) {
        const i = idxAByGold.get(p?.aGoldId);
        const j = idxBByGold.get(p?.bGoldId);
        if (i === undefined || j === undefined) continue; // 未知 id（validateJudgeDecision 已挡，双保险）
        const machine = matrix[i][j].relation;
        if (p.relation === 'same') {
          if (CONFLICT_RE.test(machine)) { judgeOverriddenHere += 1; continue; }
          if (machine === 'confirmed') continue; // 机判已确认，无需盲判
          judgeConfirms.push({ i, j, basis: 'judge' });
        } else if (p.relation === 'part' || p.relation === 'superset') {
          if (CONFLICT_RE.test(machine)) { judgeOverriddenHere += 1; continue; }
          if (machine === 'confirmed') continue;
          judgeSubsumed.push({ i, j, relation: p.relation });
        }
        // 'different' → 不配对：两侧各记 singleSided，条目计 judgeUnmatched（明确判没配上）
      }
    }
    // —— 确认候选一对一合账（key > text > judge；同一伙伴只被一条 claim 确认）——
    const confirmCands = [];
    for (const [i, row] of matrix.entries()) {
      for (const [j, r] of row.entries()) {
        if (r.relation === 'confirmed') confirmCands.push({ i, j, basis: r.basis });
      }
    }
    confirmCands.push(...judgeConfirms);
    confirmCands.sort((x, y) => (CONFIRM_BASIS_PRIORITY[y.basis] - CONFIRM_BASIS_PRIORITY[x.basis]) || (x.i - y.i) || (x.j - y.j));
    const usedA = new Set();
    const usedB = new Set();
    const acceptedPairs = [];
    const acceptedAEntries = [];
    const acceptedBEntries = [];
    for (const c of confirmCands) {
      if (usedA.has(c.i) || usedB.has(c.j)) continue;
      // F1（审核 I）：同一命题在同一侧只能有一条确认条目——候选条目若与已接受的同侧条目互为 confirmed
      // （pairRelation，任一 basis），不再接受第二个确认（否则 gold 里会出现互为 confirmed 的两条）。
      const aEntry = claimsA[c.i];
      const bEntry = claimsB[c.j];
      if (acceptedAEntries.some((e) => pairRelation(aEntry, e).relation === 'confirmed')) continue;
      if (acceptedBEntries.some((e) => pairRelation(bEntry, e).relation === 'confirmed')) continue;
      usedA.add(c.i);
      usedB.add(c.j);
      acceptedPairs.push(c);
      acceptedAEntries.push(aEntry);
      acceptedBEntries.push(bEntry);
    }
    const confirmedPairs = acceptedPairs.map(({ i, j, basis }) => ({
      aIdx: i, bIdx: j,
      aGoldId: claimsA[i]?.goldId ?? null, bGoldId: claimsB[j]?.goldId ?? null,
      relation: 'confirmed', basis,
      fieldDisagreements: fieldDisagreements(claimsA[i], claimsB[j]),
    }));
    const pairs = [];
    const conflictPairs = [];
    for (const [i, row] of matrix.entries()) {
      for (const [j, r] of row.entries()) {
        pairs.push({
          aIdx: i, bIdx: j,
          aGoldId: claimsA[i]?.goldId ?? null, bGoldId: claimsB[j]?.goldId ?? null,
          relation: r.relation, ...(r.basis ? { basis: r.basis } : {}),
        });
        if (CONFLICT_RE.test(r.relation) && (CONFLICT_RE.test(fateA[i]?.relation ?? '') || CONFLICT_RE.test(fateB[j]?.relation ?? ''))) {
          conflictPairs.push({ aIdx: i, bIdx: j, aGoldId: claimsA[i]?.goldId ?? null, bGoldId: claimsB[j]?.goldId ?? null, relation: r.relation, kind: r.relation });
        }
      }
    }
    const subsumedPairs = [];
    for (const [i, row] of matrix.entries()) {
      for (const [j, r] of row.entries()) {
        if (r.relation === 'subsumed' && (fateA[i]?.relation === 'subsumed' || fateB[j]?.relation === 'subsumed')) {
          subsumedPairs.push({ aIdx: i, bIdx: j, aGoldId: claimsA[i]?.goldId ?? null, bGoldId: claimsB[j]?.goldId ?? null, relation: 'subsumed', atomicA: isAtomic(claimsA[i]?.claim ?? ''), atomicB: isAtomic(claimsB[j]?.claim ?? '') });
        }
      }
    }
    for (const { i, j, relation } of judgeSubsumed) {
      // judge 的粒度分歧：part → A 是子命题（A 原子侧、B 复合侧）；superset → A 包含 B（A 复合侧、B 原子侧）
      subsumedPairs.push({ aIdx: i, bIdx: j, aGoldId: claimsA[i]?.goldId ?? null, bGoldId: claimsB[j]?.goldId ?? null, atomicA: relation === 'part', atomicB: relation === 'superset', byJudge: relation });
    }
    // 单侧 = 不在任何确认 / conflict / subsumed 配对里的条目（含配对竞争落单者，不再静默丢失）
    const conflictIdxA = new Set(conflictPairs.map((p) => p.aIdx));
    const conflictIdxB = new Set(conflictPairs.map((p) => p.bIdx));
    const subsumedIdxA = new Set(subsumedPairs.map((p) => p.aIdx));
    const subsumedIdxB = new Set(subsumedPairs.map((p) => p.bIdx));
    const singleSidedA = claimsA.map((c, i) => (!usedA.has(i) && !conflictIdxA.has(i) && !subsumedIdxA.has(i) ? (c?.goldId ?? `#A${i}`) : null)).filter((x) => x !== null);
    const singleSidedB = claimsB.map((c, j) => (!usedB.has(j) && !conflictIdxB.has(j) && !subsumedIdxB.has(j) ? (c?.goldId ?? `#B${j}`) : null)).filter((x) => x !== null);
    // FIX-1：judgeContestA = neededA 里出现在 affirmedSame（judge 判 same）却没被接受为确认配对的 A 条目——
    // 同一命题的重复，不进 gold；对面的 B 没被任何人确认时照常 singleSided 进 gold。
    let judgeContestA = [];
    if (judgeStats) {
      if (neededA.length > 0) judgeStats.matchRequests += 1;
      if (judgeRec) {
        const acceptedJudgeIdx = new Set([
          ...acceptedPairs.filter((c) => c.basis === 'judge').map((c) => c.i),
          ...judgeSubsumed.map((r) => r.i),
        ]);
        const contestSet = new Map();
        for (const p of judgeRec.affirmedSame ?? []) {
          const i = idxAByGold.get(p?.aGoldId);
          if (i === undefined || !neededA.includes(i)) continue;
          if (acceptedJudgeIdx.has(i) || acceptedPairs.some((c) => c.i === i)) continue; // 防御：机判已确认的不算 contest
          if (!contestSet.has(i)) contestSet.set(i, p?.bGoldId ?? null);
        }
        judgeContestA = [...contestSet.entries()].map(([i, bGoldId]) => ({ aIdx: i, aGoldId: claimsA[i]?.goldId ?? `#A${i}`, bGoldId }));
        judgeStats.judgeContest += judgeContestA.length;
        // FIX-2：judge 明确判没配上 → 单独计数，不与「没有有效裁决」混淆。信号来自两处：
        // 裁决映射的 different 胜者（手工构造的 judge 映射也覆盖）与 applyMatchDecisions 的 judge-unmatched 原因
        const unmatchedIdx = new Set();
        for (const p of judgeRec.pairs ?? []) {
          if (p?.relation !== 'different') continue;
          const i = idxAByGold.get(p?.aGoldId);
          if (i === undefined) continue;
          unmatchedIdx.add(i);
        }
        for (const u of judgeRec.unresolved ?? []) {
          if (u?.reason !== 'judge-unmatched') continue;
          const i = idxAByGold.get(u?.aGoldId);
          if (i === undefined) continue;
          unmatchedIdx.add(i);
        }
        // 分桶（互斥，优先级：被接受的配对 > 竞争落单 > 明确没配上 > 无有效裁决）
        let unresolvedCount = 0;
        for (const i of neededA) {
          if (acceptedJudgeIdx.has(i) || contestSet.has(i)) continue;
          if (unmatchedIdx.has(i)) {
            judgeStats.judgeUnmatched += 1;
            continue;
          }
          unresolvedCount += 1;
        }
        judgeStats.judgeUnresolved += unresolvedCount;
        // 恒等式断言：neededA 条数 = 被接受的 same + part/superset + judgeContest + judgeUnmatched + judgeUnresolved
        const acceptedCount = [...acceptedJudgeIdx].filter((i) => neededA.includes(i)).length;
        if (acceptedCount + judgeContestA.length + unmatchedIdx.size + unresolvedCount !== neededA.length) {
          throw new Error(`语义配对分桶恒等式被破坏（场景 ${sid}）：needed ${neededA.length} ≠ accepted ${acceptedCount} + contest ${judgeContestA.length} + unmatched ${unmatchedIdx.size} + unresolved ${unresolvedCount}`);
        }
        judgeStats.judgeOverridden += judgeOverriddenHere + (judgeRec.overridden?.length ?? 0);
        if (judgeRec.badDecision) judgeStats.judgeUnresolvedScenarios += 1;
        // F5（审核 I）：被接受的 judge 配对里 B 侧 fate 为 conflict 的条数——这种配对会让冲突命题以 A 的取值进 gold
        for (const c of acceptedPairs) {
          if (c.basis !== 'judge') continue;
          if (CONFLICT_RE.test(fateB[c.j]?.relation ?? '')) judgeStats.judgeOnConflictB += 1;
        }
        for (const r of judgeSubsumed) {
          if (CONFLICT_RE.test(fateB[r.j]?.relation ?? '')) judgeStats.judgeOnConflictB += 1;
        }
        // F5：extras 标签分布（judge 对「没配上」候选的标注）
        for (const e of judgeRec.extras ?? []) {
          if (e && typeof e.label === 'string' && judgeStats.extrasByLabel[e.label] != null) judgeStats.extrasByLabel[e.label] += 1;
        }
      }
    }
    // F5：文本确认 V2 的提示计数（无 judge 也会出现；>0 才进 stats）
    for (const { i, j, basis } of acceptedPairs) {
      if (basis !== 'text') continue;
      const ka = judgementKey(claimsA[i] ?? {});
      const kb = judgementKey(claimsB[j] ?? {});
      if (ka.value !== null && kb.value !== null && ka.value !== kb.value) textConfirmValueDisagree += 1;
      const sa = claimsA[i]?.assertion?.subject ?? null;
      const sb = claimsB[j]?.assertion?.subject ?? null;
      if ((sa === null) !== (sb === null)) textConfirmNullSubject += 1;
    }
    scenarios.push({
      scenarioId: sid,
      claimsA,
      claimsB,
      rejectA: A.rejects.get(sid)?.shouldReject ?? null,
      rejectB: B.rejects.get(sid)?.shouldReject ?? null,
      pairs,
      confirmedPairs,
      conflictPairs,
      subsumedPairs,
      singleSidedA,
      singleSidedB,
      fateA,
      fateB,
      ...(judgeContestA.length > 0 ? { judgeContestA } : {}),
    });
  }
  const stats = { scenarioCount: scenarios.length, pairCount, relations };
  if (judgeStats) stats.judge = judgeStats;
  if (textConfirmValueDisagree > 0) stats.textConfirmValueDisagree = textConfirmValueDisagree;
  if (textConfirmNullSubject > 0) stats.textConfirmNullSubject = textConfirmNullSubject;
  return {
    policyVersion: POLICY_VERSION,
    scenarios,
    stats,
  };
}

// 确认候选的 basis 优先级：机判键 > 机判文本 > 盲判（06 §2.1 fate 优先级 key > text；judge 兜底）
const CONFIRM_BASIS_PRIORITY = { key: 3, text: 2, judge: 1 };

// —— 4. 裁决（union-policy@v2，记录化）与产物 ——

/**
 * 记录化裁决（06 §2.1）：参考集 = confirmedByBoth ∪ singleSided（并集）。
 * 不变量：fate 为 conflict 的 claim 不进 gold（即使它与另一条是 subsumed），任一 claim 不同时出现在 gold 与 unresolved。
 * 单侧条目与已确认命题同文（同文竞争落单 / 同文变体）时不重复收进 gold，逐场景留档 textContest 并单列统计。
 * @param {object} compared comparePasses 输出
 * @param {{dedupA?: number, dedupB?: number, dedupSource?: string}} opts 两遍 validate 的判定键去重计数与来源（写入 stats）
 */
export function adjudicate(compared, { dedupA = 0, dedupB = 0, dedupSource = 'zero' } = {}) {
  const judgeActive = compared?.stats?.judge != null;
  const scenarios = [];
  const stats = {
    scenarioCount: 0,
    gold: 0,
    confirmedByBoth: { total: 0, byBasis: judgeActive ? { key: 0, text: 0, judge: 0 } : { key: 0, text: 0 } },
    singleSided: { total: 0, A: 0, B: 0 },
    unresolved: 0,
    granularityDisagreements: 0,
    dedup: (dedupA ?? 0) + (dedupB ?? 0),
    dedupSource: dedupSource ?? 'zero',
    shouldRejectScenarios: 0,
  };
  const textContestTotal = [];
  const judgeContestTotal = [];
  const textContestByKind = { 'cross-basis': 0, 'same-pass': 0 };
  for (const sc of compared?.scenarios ?? []) {
    const gold = [];
    const emitted = new Set();
    const idxA = new Map((sc.claimsA ?? []).map((c, i) => [c?.goldId ?? `#A${i}`, i]));
    const idxB = new Map((sc.claimsB ?? []).map((c, j) => [c?.goldId ?? `#B${j}`, j]));
    const addGold = (key, entry, extra) => {
      if (emitted.has(key)) return;
      emitted.add(key);
      gold.push({ ...structuredClone(entry), ...extra });
    };
    for (const p of sc.confirmedPairs ?? []) {
      addGold(`A${p.aIdx}`, sc.claimsA[p.aIdx], {
        confirmedByBoth: true,
        basis: p.basis,
        sourcePass: 'A',
        ...(p.fieldDisagreements.length > 0 ? { fieldDisagreements: p.fieldDisagreements } : {}),
      });
      const basisKey = p.basis === 'judge' ? 'judge' : (p.basis === 'text' ? 'text' : 'key');
      if (stats.confirmedByBoth.byBasis[basisKey] == null) stats.confirmedByBoth.byBasis[basisKey] = 0;
      stats.confirmedByBoth.byBasis[basisKey] += 1;
    }
    // F1（审核 I）统一规则：同一场景的 gold 内不得有两条互为 confirmed（pairRelation，任一 basis）的条目。
    // 代表集 = 确认配对的**两侧**条目（A 侧与 B 侧都算——B 侧条目不作为盲判候选，B 侧的语义重复
    // 只有同遍同文这一种会被消解）+ 同一遍里已收进 gold 的单侧条目。落单条目进 gold 前逐条比 pairRelation：
    // confirmed → 不收，记 textContest（kind: cross-basis = 与确认对条目重复；same-pass = 与已收单侧条目重复）。
    // 比较用 pairRelation 而不是只比归一化文本：文本相同但语气不同（conflict-speechact）不算重复，两条都保留。
    const reps = [];
    for (const p of sc.confirmedPairs ?? []) {
      const aEntry = sc.claimsA?.[p.aIdx];
      const bEntry = sc.claimsB?.[p.bIdx];
      if (aEntry) reps.push({ entry: aEntry, goldId: aEntry.goldId ?? p.aGoldId ?? null, kind: 'cross-basis' });
      if (bEntry) reps.push({ entry: bEntry, goldId: bEntry.goldId ?? p.bGoldId ?? null, kind: 'cross-basis' });
    }
    const findRep = (entry) => {
      if (!entry) return null;
      for (const r of reps) {
        if (r.entry === entry) continue;
        if (pairRelation(entry, r.entry).relation === 'confirmed') return r;
      }
      return null;
    };
    // FIX-1：judge 判 same 但竞争落单（judgeContestA）的 A 条目 = 同一命题的重复，不重复收进 gold，留档 judgeContest
    const contestByGold = new Map((sc.judgeContestA ?? []).map((c) => [c?.aGoldId ?? sc.claimsA?.[c?.aIdx]?.goldId, c]));
    const textContestHere = [];
    const judgeContestHere = [];
    const addSingleSided = (side, gid) => {
      const claims = side === 'A' ? sc.claimsA : sc.claimsB;
      const idx = side === 'A' ? idxA : idxB;
      const entry = claims?.[idx.get(gid)];
      if (side === 'A' && contestByGold.has(gid)) {
        judgeContestHere.push({ goldId: gid, claim: entry?.claim ?? null, bGoldId: contestByGold.get(gid)?.bGoldId ?? null });
        return;
      }
      const rep = findRep(entry);
      if (rep) {
        textContestHere.push({ side, goldId: gid, claim: entry?.claim ?? null, kind: rep.kind, repGoldId: rep.goldId });
        return;
      }
      addGold(`${side}${idx.get(gid)}`, entry, { confirmedByBoth: false, sourcePass: side });
      if (entry) reps.push({ entry, goldId: entry.goldId ?? gid, kind: 'same-pass' });
    };
    for (const gid of sc.singleSidedA ?? []) addSingleSided('A', gid);
    for (const gid of sc.singleSidedB ?? []) addSingleSided('B', gid);
    const granularityDisagreements = [];
    // 已是 confirmed 伙伴的条目（按 aIdx / bIdx 记）——它所代表的命题已经在 gold 里（以 A 遍的值）
    const confirmedA = new Set((sc.confirmedPairs ?? []).map((p) => p.aIdx));
    const confirmedB = new Set((sc.confirmedPairs ?? []).map((p) => p.bIdx));
    for (const p of sc.subsumedPairs ?? []) {
      const aEntry = sc.claimsA[p.aIdx];
      const bEntry = sc.claimsB[p.bIdx];
      // R5：fate 为 conflict 的 claim 不进 gold——它已经在 unresolved 里留档，不能经 subsumed 旁路进参考集
      const aFateConflict = CONFLICT_RE.test(sc.fateA?.[p.aIdx]?.relation ?? '');
      const bFateConflict = CONFLICT_RE.test(sc.fateB?.[p.bIdx]?.relation ?? '');
      // 对面的命题已被确认（它另有 confirmed 伙伴）时，这一侧若与对面同主体（判定键里有非空字段——subsumed 已保证
      // 非空字段逐项相等）或命题文本相同，它就是同一命题的改写（常见于同遍里缺键的那条），再收进来就是重复；
      // 判定键全空、文本又不同的，关系不明，按并集口径保留
      const sameAs = (x, y) => {
        const kx = judgementKey(x ?? {}); const ky = judgementKey(y ?? {});
        // 至少两项键字段相等才算同一命题：只填了主体的可能是只缺谓词 / 取值的另一个命题（不能丢）
        const keyed = ['subject', 'predicate', 'value'].filter((f) => kx[f] !== null && kx[f] === ky[f]).length >= 2;
        return keyed || normalizeClaim(x?.claim ?? '') === normalizeClaim(y?.claim ?? '');
      };
      // 自己就是 confirmed 伙伴的那一侧同理：它的命题已由 confirmed 条目代表
      const aDup = confirmedA.has(p.aIdx) || (confirmedB.has(p.bIdx) && sameAs(aEntry, bEntry));
      const bDup = confirmedB.has(p.bIdx) || (confirmedA.has(p.aIdx) && sameAs(bEntry, aEntry));
      // F1：subsumed 原子侧进 gold 前同样过代表集检查（互为 confirmed 的命题不重复收）
      const aRep = !aDup ? findRep(aEntry) : null;
      const bRep = !bDup ? findRep(bEntry) : null;
      if (p.atomicA && !aFateConflict && !aDup && !aRep) addGold(`A${p.aIdx}`, aEntry, { confirmedByBoth: false, sourcePass: 'A' });
      if (p.atomicA && !aFateConflict && !aDup && aEntry) reps.push({ entry: aEntry, goldId: aEntry.goldId ?? null, kind: 'same-pass' });
      if (p.atomicB && !bFateConflict && !bDup && !bRep) addGold(`B${p.bIdx}`, bEntry, { confirmedByBoth: false, sourcePass: 'B' });
      if (p.atomicB && !bFateConflict && !bDup && bEntry) reps.push({ entry: bEntry, goldId: bEntry.goldId ?? null, kind: 'same-pass' });
      granularityDisagreements.push({
        aGoldId: aEntry?.goldId ?? null,
        bGoldId: bEntry?.goldId ?? null,
        aClaim: aEntry?.claim ?? null,
        bClaim: bEntry?.claim ?? null,
        atomicA: p.atomicA,
        atomicB: p.atomicB,
      });
    }
    const unresolved = (sc.conflictPairs ?? []).map((p) => ({
      kind: p.kind,
      a: structuredClone(sc.claimsA[p.aIdx]),
      b: structuredClone(sc.claimsB[p.bIdx]),
    }));
    // 裁决不变量：fate 为冲突的条目不得进 gold。一条 claim 可以既与某个伙伴 confirmed、又与另一条冲突
    // （同键同语气的一条确认、同键异语气的另一条进 unresolved）——这时它在 gold 里是 confirmedByBoth，是合法的
    const goldIds = new Set(gold.map((g) => g.goldId ?? `#${g.claim ?? JSON.stringify(g).slice(0, 64)}`));
    for (const [fate, claims] of [[sc.fateA, sc.claimsA], [sc.fateB, sc.claimsB]]) {
      (fate ?? []).forEach((f, i) => {
        const id = claims?.[i]?.goldId;
        if (id && CONFLICT_RE.test(f?.relation ?? '') && goldIds.has(id)) {
          throw new Error(`裁决不变量被破坏：fate 为冲突的 claim ${id} 进了 gold（场景 ${sc.scenarioId}）`);
        }
      });
    }
    // FIX-1 不变量：judgeContest 条目（judge 判 same 但竞争落单）不得进 gold
    for (const c of judgeContestHere) {
      if (goldIds.has(c.goldId)) {
        throw new Error(`裁决不变量被破坏：judgeContest 条目 ${c.goldId} 进了 gold（场景 ${sc.scenarioId}）`);
      }
    }
    // F1 收尾不变量：同一场景的 gold 里不得有两条互为 confirmed（pairRelation，任一 basis）的条目
    for (let x = 0; x < gold.length; x += 1) {
      for (let y = x + 1; y < gold.length; y += 1) {
        const rel = pairRelation(gold[x], gold[y]);
        if (rel.relation === 'confirmed') {
          throw new Error(`gold 不变量被破坏（场景 ${sc.scenarioId}）：${gold[x].goldId ?? '?'} 与 ${gold[y].goldId ?? '?'} 互为 confirmed（basis=${rel.basis ?? '?'}）——同一命题重复进 gold`);
        }
      }
    }
    // shouldReject：两遍都 claims 为空且都给了理由 → 场景应拒（理由取 A）；只有一遍为空 → 不算，另一遍按 singleSided 进 gold。
    const bothEmpty = (sc.claimsA?.length ?? 0) === 0 && (sc.claimsB?.length ?? 0) === 0;
    const shouldReject = bothEmpty && sc.rejectA && sc.rejectB ? sc.rejectA : null;
    if (shouldReject) stats.shouldRejectScenarios += 1;
    scenarios.push({
      scenarioId: sc.scenarioId,
      shouldReject,
      gold,
      unresolved,
      granularityDisagreements,
      ...(textContestHere.length > 0 ? { textContest: textContestHere } : {}),
      ...(judgeContestHere.length > 0 ? { judgeContest: judgeContestHere } : {}),
    });
    textContestTotal.push(...textContestHere);
    judgeContestTotal.push(...judgeContestHere);
    for (const c of textContestHere) {
      if (c.kind === 'same-pass') textContestByKind['same-pass'] += 1;
      else textContestByKind['cross-basis'] += 1;
    }
    stats.gold += gold.length;
    stats.confirmedByBoth.total = stats.confirmedByBoth.byBasis.key + stats.confirmedByBoth.byBasis.text + (stats.confirmedByBoth.byBasis.judge ?? 0);
    for (const g of gold) {
      if (!g.confirmedByBoth && (g.sourcePass === 'A' || g.sourcePass === 'B')) stats.singleSided[g.sourcePass] += 1;
    }
    stats.singleSided.total = stats.singleSided.A + stats.singleSided.B;
    stats.unresolved += unresolved.length;
    stats.granularityDisagreements += granularityDisagreements.length;
    stats.scenarioCount += 1;
  }
  if (judgeActive) {
    stats.matchRequests = compared.stats.judge.matchRequests ?? 0;
    stats.judgeUnmatched = compared.stats.judge.judgeUnmatched ?? 0;
    stats.judgeContest = compared.stats.judge.judgeContest ?? 0;
    stats.judgeUnresolved = compared.stats.judge.judgeUnresolved ?? 0;
    stats.judgeOverridden = compared.stats.judge.judgeOverridden ?? 0;
    stats.judgeUnresolvedScenarios = compared.stats.judge.judgeUnresolvedScenarios ?? 0;
    stats.judgeOnConflictB = compared.stats.judge.judgeOnConflictB ?? 0;
    stats.extrasByLabel = { ...{ 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 }, ...(compared.stats.judge.extrasByLabel ?? {}) };
  }
  if (textContestTotal.length > 0) {
    stats.textContest = textContestTotal.length;
    stats.textContestByKind = { ...textContestByKind };
  }
  if (compared.stats?.textConfirmValueDisagree != null) stats.textConfirmValueDisagree = compared.stats.textConfirmValueDisagree;
  if (compared.stats?.textConfirmNullSubject != null) stats.textConfirmNullSubject = compared.stats.textConfirmNullSubject;
  return { policy: POLICY_VERSION, scenarios, stats };
}

/**
 * 生成 goldset-v2 产物。场景列表 = 语料 ∪ 裁决结果的并集（按 scenarioId 排序）；
 * contentDigest = sha256(canonicalJson(scenarios))，与 generatedAt / annotators 无关。
 * matchJudge（B10b）：两遍语义配对（盲判）的 judge 元数据 { family, model, promptVersion, ruleSet }，
 * 来自 build --judge-family / --judge-model；缺省不产出该字段（无语义配对时产物与旧版逐字节相同）。
 */
export function buildGoldset({ scenarios, adjudicated, annotators, generatedAt, allowSameFamily = false, singlePass = false, matchJudge = null, matchBinding = null }) {
  if (!Array.isArray(scenarios)) throw new Error('scenarios 必须是语料场景数组');
  if (!adjudicated || !Array.isArray(adjudicated.scenarios)) throw new Error('adjudicated 缺 scenarios（先跑 adjudicate）');
  if (!Array.isArray(annotators)) throw new Error('annotators 必须是 [{pass, family, model}] 数组');
  if (annotators.length !== 2) throw new Error(`annotators 必须恰好 A / B 两遍（实际 ${annotators.length} 条）`);
  const passSet = new Set();
  for (const a of annotators) {
    if (!a || !['A', 'B'].includes(a.pass)) throw new Error(`annotators[].pass 必须是 A|B：${JSON.stringify(a?.pass ?? null)}`);
    if (typeof a.family !== 'string' || !a.family.trim()) throw new Error(`annotators[${a.pass}] 缺 family（模型族）`);
    if (typeof a.model !== 'string' || !a.model.trim()) throw new Error(`annotators[${a.pass}] 缺 model`);
    passSet.add(a.pass);
  }
  if (passSet.size !== 2) throw new Error('annotators 必须同时覆盖 A 与 B 两个不同模型族');
  if (!allowSameFamily && annotators[0].family === annotators[1].family) {
    throw new Error(`两遍 family 相同（${annotators[0].family}）：model-dual-blinded 要求不同模型族，确需放行用 --allow-same-family`);
  }
  const corpusBySid = new Map(scenarios.map((s) => [s?.scenarioId, s]));
  const adjBySid = new Map(adjudicated.scenarios.map((s) => [s?.scenarioId, s]));
  const sids = [...new Set([...corpusBySid.keys(), ...adjBySid.keys()])].sort();
  const out = sids.map((sid) => {
    const c = corpusBySid.get(sid) ?? null;
    const a = adjBySid.get(sid) ?? null;
    return {
      scenarioId: sid,
      family: c?.family ?? null,
      language: c?.language ?? null,
      split: c?.split ?? null,
      source: c?.source ?? null,
      shouldReject: a?.shouldReject ?? null,
      gold: a?.gold ?? [],
      unresolved: a?.unresolved ?? [],
      granularityDisagreements: a?.granularityDisagreements ?? [],
    };
  });
  const byBasis = { key: 0, text: 0, ...(adjudicated.stats?.confirmedByBoth?.byBasis?.judge != null ? { judge: 0 } : {}) };
  const single = { A: 0, B: 0 };
  let unresolvedTotal = 0;
  let granTotal = 0;
  let rejectScenarios = 0;
  let withoutAnnotations = 0;
  const goldPerScenario = {};
  for (const s of out) {
    goldPerScenario[s.gold.length] = (goldPerScenario[s.gold.length] ?? 0) + 1;
    if (s.shouldReject) rejectScenarios += 1;
    unresolvedTotal += s.unresolved.length;
    granTotal += s.granularityDisagreements.length;
    if (!adjBySid.has(s.scenarioId)) withoutAnnotations += 1;
    for (const g of s.gold) {
      if (g.confirmedByBoth) {
        const basisKey = g.basis === 'text' ? 'text' : (g.basis === 'judge' ? 'judge' : 'key');
        if (byBasis[basisKey] == null) byBasis[basisKey] = 0;
        byBasis[basisKey] += 1;
      } else if (single[g.sourcePass] != null) single[g.sourcePass] += 1;
    }
  }
  // 与语料内嵌 gold 的重合度：内嵌 gold 没有判定键字段，只做文本重合（normalizeClaim 相等，06 §2.1）
  let corpusGoldTotal = 0;
  let matchedInV2 = 0;
  let matchedInCorpus = 0;
  for (const s of out) {
    const embeddedNorms = (corpusBySid.get(s.scenarioId)?.gold ?? []).map((g) => normalizeClaim(g?.claim ?? ''));
    const v2Norms = s.gold.map((g) => normalizeClaim(g?.claim ?? ''));
    corpusGoldTotal += embeddedNorms.length;
    const embeddedSet = new Set(embeddedNorms);
    const v2Set = new Set(v2Norms);
    matchedInV2 += v2Norms.filter((n) => n !== '' && embeddedSet.has(n)).length;
    matchedInCorpus += embeddedNorms.filter((n) => n !== '' && v2Set.has(n)).length;
  }
  const goldTotal = byBasis.key + byBasis.text + (byBasis.judge ?? 0) + single.A + single.B;
  const stats = {
    scenarioCount: out.length,
    corpusScenarioCount: scenarios.length,
    gold: goldTotal,
    confirmedByBoth: { total: byBasis.key + byBasis.text + (byBasis.judge ?? 0), byBasis },
    singleSided: { total: single.A + single.B, A: single.A, B: single.B },
    unresolved: unresolvedTotal,
    granularityDisagreements: granTotal,
    dedup: adjudicated.stats?.dedup ?? 0,
    dedupSource: adjudicated.stats?.dedupSource ?? 'zero',
    goldPerScenario,
    embeddedGoldOverlap: { method: 'normalizeClaim-text', corpusGoldTotal, v2GoldTotal: goldTotal, matchedInV2, matchedInCorpus },
    scenariosWithShouldReject: rejectScenarios,
    scenariosWithoutAnnotations: withoutAnnotations,
  };
  if (adjudicated.stats?.matchRequests != null) {
    stats.matchRequests = adjudicated.stats.matchRequests;
    stats.judgeUnmatched = adjudicated.stats.judgeUnmatched ?? 0;
    stats.judgeContest = adjudicated.stats.judgeContest ?? 0;
    stats.judgeUnresolved = adjudicated.stats.judgeUnresolved ?? 0;
    stats.judgeOverridden = adjudicated.stats.judgeOverridden ?? 0;
    stats.judgeUnresolvedScenarios = adjudicated.stats.judgeUnresolvedScenarios ?? 0;
    stats.judgeOnConflictB = adjudicated.stats.judgeOnConflictB ?? 0;
    stats.extrasByLabel = { ...{ 'extra-supported': 0, 'extra-trivial': 0, wrong: 0 }, ...(adjudicated.stats.extrasByLabel ?? {}) };
    if (matchBinding != null) {
      if (!['fingerprint', 'none'].includes(matchBinding)) throw new Error(`matchBinding 只接受 fingerprint | none，得到 ${JSON.stringify(matchBinding)}`);
      stats.matchBinding = matchBinding;
    }
  }
  if (adjudicated.stats?.textContest != null) {
    stats.textContest = adjudicated.stats.textContest;
    stats.textContestByKind = { ...{ 'cross-basis': 0, 'same-pass': 0 }, ...(adjudicated.stats.textContestByKind ?? {}) };
  }
  if (adjudicated.stats?.textConfirmValueDisagree != null) stats.textConfirmValueDisagree = adjudicated.stats.textConfirmValueDisagree;
  if (adjudicated.stats?.textConfirmNullSubject != null) stats.textConfirmNullSubject = adjudicated.stats.textConfirmNullSubject;
  return {
    goldsetVersion: GOLDSET_VERSION,
    annotationMode: singlePass ? 'model-single-pass' : ANNOTATION_MODE,
    policy: POLICY_VERSION,
    ...(matchJudge ? { matchJudge, ...(matchBinding != null ? { matchBinding } : {}) } : {}),
    annotators: annotators.map((a) => ({ ...a, promptVersion: ANNOTATE_PROMPT_VERSION })),
    promptVersion: ANNOTATE_PROMPT_VERSION,
    corpus: { digest: corpusDigest(scenarios), scenarioCount: scenarios.length },
    generatedAt,
    stats,
    contentDigest: createHash('sha256').update(canonicalJson(out)).digest('hex'),
    scenarios: out,
  };
}

/**
 * fail-closed 读取 goldset：缺文件 / 解析失败 / 缺 scenarios / goldsetVersion 不是 goldset-v2 /
 * policy 不是 union-policy@v2 / contentDigest 与 scenarios 重算不符 / scenarioId 重复 /
 * gold 不是数组或条目缺 goldId / gold 与 unresolved 相交 → 抛错。
 * goldOf / unresolvedOf 对不在集合里的 scenarioId 返回空数组（成员资格用 scenarioIds 判断）。
 */
export function loadGoldset(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`goldset 文件无法读取：${file}（${e.message}）`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`goldset 文件不是合法 JSON：${file}（${e.message}）`);
  }
  if (!data || !Array.isArray(data.scenarios)) throw new Error(`goldset 缺 scenarios 数组：${file}`);
  if (data.goldsetVersion !== GOLDSET_VERSION) {
    throw new Error(`goldsetVersion 不是 ${GOLDSET_VERSION}：${JSON.stringify(data.goldsetVersion ?? null)}（${file}）`);
  }
  if (data.policy !== POLICY_VERSION) {
    throw new Error(`policy 不是 ${POLICY_VERSION}：${JSON.stringify(data.policy ?? null)}（${file}）`);
  }
  const recomputed = createHash('sha256').update(canonicalJson(data.scenarios)).digest('hex');
  if (data.contentDigest !== recomputed) {
    throw new Error(`contentDigest 校验失败：声明 ${JSON.stringify(data.contentDigest ?? null)}，按 scenarios 重算 ${recomputed}（${file}）`);
  }
  const bySid = new Map();
  for (const s of data.scenarios) {
    if (!s || typeof s.scenarioId !== 'string' || s.scenarioId === '') throw new Error(`goldset 场景缺 scenarioId（${file}）`);
    if (bySid.has(s.scenarioId)) throw new Error(`goldset 场景 scenarioId 重复：${s.scenarioId}（${file}）`);
    if (!Array.isArray(s.gold)) throw new Error(`goldset 场景 ${s.scenarioId} 的 gold 不是数组（${file}）`);
    for (const g of s.gold) {
      if (!g || typeof g.goldId !== 'string' || !g.goldId) throw new Error(`goldset 场景 ${s.scenarioId} 的 gold 条目缺 goldId（${file}）`);
    }
    if (!Array.isArray(s.unresolved ?? [])) throw new Error(`goldset 场景 ${s.scenarioId} 的 unresolved 不是数组（${file}）`);
    bySid.set(s.scenarioId, s);
  }
  for (const s of data.scenarios) {
    const goldIds = new Set((s.gold ?? []).map((g) => g.goldId));
    const confirmedIds = new Set((s.gold ?? []).filter((g) => g?.confirmedByBoth === true).map((g) => g.goldId));
    for (const u of s.unresolved ?? []) {
      for (const side of [u?.a, u?.b]) {
        // 只有 confirmedByBoth 的条目允许同时出现在 unresolved（它另与一条冲突）；单侧条目相交 = 裁决被破坏
        if (side?.goldId != null && goldIds.has(side.goldId) && !confirmedIds.has(side.goldId)) {
          throw new Error(`goldset 场景 ${s.scenarioId} 的 gold 与 unresolved 相交：${side.goldId}（${file}）`);
        }
      }
    }
  }
  const { scenarios: _scenarios, ...meta } = data;
  return {
    meta,
    goldOf: (scenarioId) => bySid.get(scenarioId)?.gold ?? [],
    unresolvedOf: (scenarioId) => bySid.get(scenarioId)?.unresolved ?? [],
    scenarioIds: data.scenarios.map((s) => s.scenarioId),
  };
}

/** 人读报告草稿：口径声明一段 + 统计表 + 标注者表。 */
export function annotateReportMd(stats, meta) {
  const L = [];
  L.push('# goldset-v2 标注报告（草稿）');
  L.push('');
  L.push(`> 生成时间：${meta?.generatedAt ?? '未知'}`);
  L.push(`> 语料：${meta?.corpus?.scenarioCount ?? '?'} 场景，digest \`${meta?.corpus?.digest ?? '?'}\``);
  L.push('');
  L.push('## 口径声明');
  L.push('');
  const annotators = meta?.annotators ?? [];
  const byPass = (p) => annotators.find((x) => x?.pass === p) ?? null;
  const famA = byPass('A')?.family ?? null;
  const famB = byPass('B')?.family ?? null;
  const sameFamilyAnn = famA != null && famA === famB;
  L.push(`- 参考集 \`${meta?.goldsetVersion ?? GOLDSET_VERSION}\`，标注模式 \`${meta?.annotationMode ?? ANNOTATION_MODE}\`：${sameFamilyAnn
    ? `两遍由**同族**模型盲标（A = ${byPass('A')?.model ?? '?'} / B = ${byPass('B')?.model ?? '?'}，均属 ${famA} 族；\`model-dual-blinded\` 的「不同模型族」要求未满足）——各自只看盲评包盲标，互不可见，也看不到语料内嵌 gold 与被测抽取器的输出；与被测抽取器同族时**同源偏差未排除**（08 §5）。`
    : '两个不同模型族（A / B）各自只看盲评包盲标，互不可见，也看不到语料内嵌 gold 与被测抽取器的输出。'}`);
  L.push(`- 标注指令 \`${meta?.promptVersion ?? ANNOTATE_PROMPT_VERSION}\`（冻结）；裁决策略 \`${meta?.policy ?? POLICY_VERSION}\`（记录化，逐场景留档）。`);
  L.push('- confirmedByBoth：两遍判定键（scope + subject + predicate + value，granularity@v2 §1.1.4）全等且 speechAct / negated 一致（basis: key），或归一化命题文本相同且 speechAct / negated 一致、两侧 subject 兼容（basis: text；键字段的分歧照记）。其余字段（type / status / role / speaker）的分歧逐项记入 fieldDisagreements，取 A 遍的值，**不称双方同意**。');
  L.push('- singleSided：只在一遍出现的命题按 union 保留并记来源遍；召回另报「只算 confirmedByBoth」口径。');
  if (stats?.judgeUnresolved != null) {
    L.push(`- 两遍语义配对（盲判，${meta?.matchJudge?.ruleSet ?? '?'}）：judge 确认计入 confirmedByBoth（basis: judge，取 A 遍的值）；part / superset 按粒度分歧处理；**judge 判 same 但竞争落单的 A 条目视为同一命题的重复，不重复收进 gold（计 judgeContest）**；judge 明确判没配上（extras / different）→ 两侧 singleSided（计 judgeUnmatched），与没有有效裁决（计 judgeUnresolved）分开报。请求包 ${stats.matchRequests ?? '?'} 个，judgeUnmatched ${stats.judgeUnmatched ?? '?'} 条（extras：extra-supported ${stats.extrasByLabel?.['extra-supported'] ?? '?'} / extra-trivial ${stats.extrasByLabel?.['extra-trivial'] ?? '?'} / wrong ${stats.extrasByLabel?.wrong ?? '?'}），judgeContest ${stats.judgeContest ?? '?'} 条，盲判未消解 ${stats.judgeUnresolved ?? '?'} 条，judge 被机判推翻 ${stats.judgeOverridden ?? '?'} 条（机判 conflict / I2 的配对不进请求包，正常为 0），整场景缺裁决 ${stats.judgeUnresolvedScenarios ?? '?'} 个${(stats.judgeOnConflictB ?? 0) > 0 ? `；judgeOnConflictB ${stats.judgeOnConflictB} 条——被接受的 judge 配对里 B 侧 fate 为 conflict，这种配对会让冲突命题以 A 的取值进 gold` : ''}。`);
    const judgeFamily = meta?.matchJudge?.family ?? null;
    const sameAs = judgeFamily ? (meta?.annotators ?? []).filter((x) => x.family === judgeFamily).map((x) => x.pass) : [];
    const sameModel = meta?.matchJudge?.model ? annotators.filter((x) => x?.model === meta.matchJudge.model).map((x) => x.pass) : [];
    const sameModelNote = sameModel.length > 0 ? `（与 pass ${sameModel.join(' / ')} 还是同一模型）` : '';
    L.push(sameAs.length > 0
      ? `- judge（${judgeFamily} / ${meta?.matchJudge?.model ?? '?'}）与 pass ${sameAs.join(' / ')} 同族${sameModelNote}：按 08 §5 如实声明「同源偏差未排除」。`
      : judgeFamily
        ? `- judge（${judgeFamily} / ${meta?.matchJudge?.model ?? '?'}）与两遍标注者均不同族${sameModelNote}。`
        : `- judge 族别未声明（model：${meta?.matchJudge?.model ?? '未声明'}）${sameModelNote}。`);
    if (stats?.matchBinding === 'none') L.push('- **裁决未与请求包指纹绑定**：没有 match-prepare 的 index.json（或未显式给 --match-index），无法核对裁决是否针对当前两遍输入——输入变过而裁决未重判时不会被发现。');
    else if (stats?.matchBinding === 'fingerprint') L.push('- 裁决已与请求包指纹绑定（match-prepare 的 index.json 逐场景核对重建请求包指纹）。');
  }
  if (stats?.textContest != null) {
    L.push(`- textContest：${stats.textContest} 条单侧条目与 gold 已代表的命题互为 confirmed（pairRelation；cross-basis ${stats.textContestByKind?.['cross-basis'] ?? '?'} = 与确认对条目重复，same-pass ${stats.textContestByKind?.['same-pass'] ?? '?'} = 与同遍已收单侧条目重复），不重复收进 gold，逐场景留档。`);
  }
  L.push('- unresolved（conflict-speechact / conflict-value）不进评分分母，报告未决量；granularityDisagreements（subsumed）属粒度分歧：原子一侧按 singleSided 保留，复合一侧记违规。');
  L.push('- 内嵌 gold（corpus 内嵌单遍草稿）不参与本参考集；embeddedGoldOverlap 只做归一化文本对照。');
  L.push('');
  L.push('## 统计');
  L.push('');
  L.push('| 指标 | 值 |');
  L.push('|---|---|');
  L.push(`| 进入 goldset 的场景数 | ${stats?.scenarioCount ?? '?'} |`);
  L.push(`| 语料场景数 | ${stats?.corpusScenarioCount ?? '?'} |`);
  L.push(`| gold 总数 | ${stats?.gold ?? '?'} |`);
  L.push(stats?.judgeUnresolved != null
    ? `| confirmedByBoth（key / text / judge） | ${stats?.confirmedByBoth?.byBasis?.key ?? '?'} / ${stats?.confirmedByBoth?.byBasis?.text ?? '?'} / ${stats?.confirmedByBoth?.byBasis?.judge ?? '?'} |`
    : `| confirmedByBoth（key / text） | ${stats?.confirmedByBoth?.byBasis?.key ?? '?'} / ${stats?.confirmedByBoth?.byBasis?.text ?? '?'} |`);
  L.push(`| singleSided（A / B） | ${stats?.singleSided?.A ?? '?'} / ${stats?.singleSided?.B ?? '?'} |`);
  if (stats?.judgeUnresolved != null) {
    L.push(`| 语义配对请求包 / judgeUnmatched / judgeContest / 盲判未消解 / judge 被推翻 / 缺裁决场景 | ${stats.matchRequests ?? '?'} / ${stats.judgeUnmatched ?? '?'} / ${stats.judgeContest ?? '?'} / ${stats.judgeUnresolved ?? '?'} / ${stats.judgeOverridden ?? '?'} / ${stats.judgeUnresolvedScenarios ?? '?'} |`);
    L.push(`| judgeOnConflictB / matchBinding | ${stats.judgeOnConflictB ?? '?'} / ${stats.matchBinding ?? '?'} |`);
    L.push(`| extras（extra-supported / extra-trivial / wrong） | ${stats.extrasByLabel?.['extra-supported'] ?? '?'} / ${stats.extrasByLabel?.['extra-trivial'] ?? '?'} / ${stats.extrasByLabel?.wrong ?? '?'} |`);
  }
  if (stats?.textContest != null) {
    L.push(`| textContest（与已代表命题互为 confirmed，不重复收） | ${stats.textContest}（cross-basis ${stats.textContestByKind?.['cross-basis'] ?? '?'} / same-pass ${stats.textContestByKind?.['same-pass'] ?? '?'}） |`);
  }
  if (stats?.textConfirmValueDisagree != null) L.push(`| 文本确认 value 槽分歧（basis=text 且两侧 value 都非空并不同） | ${stats.textConfirmValueDisagree} |`);
  if (stats?.textConfirmNullSubject != null) L.push(`| 文本确认单侧主体为空（basis=text 且恰一侧 subject 为 null） | ${stats.textConfirmNullSubject} |`);
  L.push(`| unresolved | ${stats?.unresolved ?? '?'} |`);
  L.push(`| granularityDisagreements | ${stats?.granularityDisagreements ?? '?'} |`);
  L.push(`| 同遍判定键去重（dedup） | ${stats?.dedup ?? '?'} |`);
  L.push(`| shouldReject 场景数 | ${stats?.scenariosWithShouldReject ?? '?'} |`);
  L.push(`| 未标注场景数 | ${stats?.scenariosWithoutAnnotations ?? '?'} |`);
  L.push(`| 每场景 gold 条数分布 | \`${JSON.stringify(stats?.goldPerScenario ?? {})}\` |`);
  const ov = stats?.embeddedGoldOverlap ?? {};
  L.push(`| 与内嵌 gold 文本重合（v2 侧 / 内嵌侧） | ${ov.matchedInV2 ?? '?'} / ${ov.matchedInCorpus ?? '?'}（内嵌 ${ov.corpusGoldTotal ?? '?'} 条，v2 ${ov.v2GoldTotal ?? '?'} 条） |`);
  L.push('');
  L.push('## 标注者');
  L.push('');
  L.push('| pass | family | model | prompt |');
  L.push('|---|---|---|---|');
  for (const a of meta?.annotators ?? []) {
    L.push(`| ${a.pass} | ${a.family} | ${a.model} | ${a.promptVersion ?? meta?.promptVersion ?? '?'} |`);
  }
  L.push('');
  return `${L.join('\n')}\n`;
}

// —— 6. 两遍之间的语义配对（盲判，B10b；请求包与裁决校验唯一实现 = pairing-v2.mjs）——

/**
 * 机判先行（06 §2.1）：逐场景用现有 pairRelation 算 A×B 关系。一条 A 条目与任一 B 条目是
 * confirmed（键或文本）/ conflict-* / subsumed → 已由机判处置，不送盲判；与其对面**全部** different
 * （且对面确有 claim）的 A 条目才需要盲判。返回按 scenarioId 升序的 [{ scenarioId, goldIds }]，
 * 只含有需要盲判条目的场景。
 */
export function matchNeeded(passA, passB) {
  const A = groupEntries(passA);
  const B = groupEntries(passB);
  const out = [];
  for (const sid of [...A.claims.keys()].sort()) {
    const claimsA = A.claims.get(sid) ?? [];
    const claimsB = B.claims.get(sid) ?? [];
    if (claimsB.length === 0) continue; // 对面没有 claim：无可配对对象，保持单侧即可
    const goldIds = [];
    for (const [i, a] of claimsA.entries()) {
      let needed = true;
      for (const b of claimsB) {
        if (pairRelation(a, b).relation !== 'different') {
          needed = false;
          break;
        }
      }
      if (needed) goldIds.push(a?.goldId ?? `#A${i}`);
    }
    if (goldIds.length > 0) out.push({ scenarioId: sid, goldIds });
  }
  return out;
}

/**
 * 生成跨族盲判的请求包（06 §2.1：请求包与 04 §2.1 的盲判同一格式、同一盲性约束）：
 * 对每个「有需要盲判的 A 条目」的场景，用 pairing-v2.mjs 的 buildJudgeRequest 生成——
 * gold 侧 = 该场景全部 B 条目，候选侧 = 需要盲判的 A 条目（goldId 映射成 candidateId，其余字段不变）。
 * 请求包的白名单、排序、确定性都由 pairing-v2 保证，本函数不自己拼请求包。
 * 写 <outDir>/match-requests/<scenarioId>.json 与 <outDir>/index.json；没有待配条目的场景不写请求包；
 * 同一输入两次 prepare 字节相同。
 */
export function prepareMatch({ passA, passB, scenarios, outDir }) {
  if (!Array.isArray(scenarios)) throw new Error('prepareMatch: scenarios 必须是语料场景数组');
  if (!outDir) throw new Error('prepareMatch: outDir required');
  const A = groupEntries(passA);
  const B = groupEntries(passB);
  const bySid = new Map((scenarios ?? []).map((s) => [s?.scenarioId, s]));
  const reqDir = join(outDir, 'match-requests');
  mkdirSync(reqDir, { recursive: true });
  const files = [];
  let matchNeededA = 0;
  let totalRequestBytes = 0;
  for (const { scenarioId, goldIds } of matchNeeded(passA, passB)) {
    const sc = bySid.get(scenarioId);
    if (!sc) throw new Error(`prepareMatch：场景 ${scenarioId} 不在语料中（盲评包与语料不一致）`);
    const claimsA = A.claims.get(scenarioId) ?? [];
    const gold = B.claims.get(scenarioId) ?? [];
    const cands = goldIds.map((gid) => {
      const e = claimsA.find((x) => x?.goldId === gid);
      if (!e) throw new Error(`prepareMatch：待配条目 ${gid} 不在 A 遍校验产物中`);
      return { ...structuredClone(e), candidateId: gid };
    });
    const request = buildJudgeRequest(sc, cands, structuredClone(gold));
    const file = `${scenarioId}.json`;
    // FIX-3（B10b 复核）：字节计数按写盘的 pretty JSON 字符串算，与落盘文件大小一致
    const text = `${JSON.stringify(request, null, 2)}\n`;
    writeFileSync(join(reqDir, file), text);
    const bytes = Buffer.byteLength(text, 'utf8');
    totalRequestBytes += bytes;
    matchNeededA += goldIds.length;
    // F3（审核 I）：files[] 记请求包指纹——applyMatchDecisions 用它核对「重建请求包 == prepare 时的请求包」
    files.push({ scenarioId, file, candidates: goldIds.length, gold: gold.length, bytes, fingerprint: requestFingerprint(request) });
  }
  const index = {
    pairing: PAIRING_RULESET,
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    corpusDigest: corpusDigest(scenarios),
    scenarioCount: (scenarios ?? []).length,
    entriesA: [...A.claims.values()].reduce((n, xs) => n + xs.length, 0),
    entriesB: [...B.claims.values()].reduce((n, xs) => n + xs.length, 0),
    matchNeededA,
    requests: files.length,
    totalRequestBytes,
    files,
  };
  writeFileSync(join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  return { outDir, ...index };
}

/**
 * 读取跨族盲判的裁决目录并逐请求校验（pairing-v2.mjs 的 validateJudgeDecision：一对一、关系闭集、
 * I2 机判优先、gold 多命中 tie-break 都由它保证；败者按未配处理）。输出
 * scenarioId → { pairs: [{ aGoldId, bGoldId, relation }], unresolved: [{ aGoldId, goldId, reason }],
 *                overridden: [{ aGoldId, bGoldId, reason }], affirmedSame: [{ aGoldId, bGoldId }],
 *                extras: [{ aGoldId, label }], badDecision }。
 * matchIndex（可选，index.json 路径或已解析对象）：逐场景核对重建请求包的指纹 == match-prepare 的记录，
 * 不一致或缺记录 → 抛错（此时必须同时给 scenarios——指纹覆盖 events / language，须用真实语料场景重建）；
 * 包装裁决自带 requestHash / requestFingerprint 且与重建请求包不符 → 该场景 bad-decision；
 * judgeModel（可选）：包装里记了 model 且与声明不符 → 抛错并指出文件名。
 * unresolved 的 reason 分两类：judge-unmatched = judge 明确判没配上（extras 有效标签 / 显式 different），
 * 是正常结局；其余（no-verdict / bad-decision / unknown-id / bad-relation / bad-label / paired-and-labeled /
 * tie-lost / tie-unresolved / candidate-multi-gold）= 没有有效裁决或竞争落单。
 * affirmedSame = 裁决原文 relation==='same'、id 都在请求包内、未被 I2 推翻、未被 extras 作废的每一对
 * （含被竞争淘汰者）——comparePasses 用它把「judge 判 same 但没被接受为确认」的 A 条目记 judgeContest。
 * 缺裁决文件 / 整份不可解析 / scenarioId 不符 → 该场景全部待配 A 条目保持单侧（badDecision=true，计 judgeUnresolvedScenarios）。
 * 校验用请求包按同一 buildJudgeRequest 重建（validateJudgeDecision 只看 id 与 evidence，events 不参与）。
 */
export function applyMatchDecisions({ passA, passB, decisionsDir, matchIndex = null, judgeFamily = null, judgeModel = null, scenarios = null }) {
  if (!decisionsDir) throw new Error('applyMatchDecisions: decisionsDir required');
  // 指纹绑定要求重建请求包与 prepare 时的请求包逐字节同源——请求包含 events / language，必须用真实语料场景重建
  if (matchIndex != null && !Array.isArray(scenarios)) {
    throw new Error('applyMatchDecisions：给了 matchIndex 就必须同时给 scenarios（语料场景数组）——请求包指纹覆盖 events / language，桩请求包无法与 prepare 的指纹对上');
  }
  const scBySid = scenarios == null ? null : new Map((scenarios ?? []).map((s) => [s?.scenarioId, s]));
  const A = groupEntries(passA);
  const B = groupEntries(passB);
  // F3（审核 I）：matchIndex（index.json 路径或已解析对象）= match-prepare 时的请求包指纹台账。
  // 逐场景核对「重建请求包的指纹 == index 记录的指纹」，不一致 → 抛错（两遍输入在 match-prepare 之后变过，需重新 prepare 并重判）。
  let indexBySid = null;
  if (matchIndex != null) {
    let idx = matchIndex;
    if (typeof matchIndex === 'string') {
      let text;
      try {
        text = readFileSync(matchIndex, 'utf8');
      } catch {
        throw new Error(`applyMatchDecisions：matchIndex 文件读不到：${matchIndex}`);
      }
      try {
        idx = JSON.parse(text);
      } catch {
        throw new Error(`applyMatchDecisions：matchIndex 不是合法 JSON：${matchIndex}`);
      }
    }
    if (!idx || typeof idx !== 'object' || !Array.isArray(idx.files)) {
      throw new Error('applyMatchDecisions：matchIndex 缺 files 数组（不是 match-prepare 的 index.json）');
    }
    indexBySid = new Map(idx.files.filter((f) => f && typeof f.scenarioId === 'string').map((f) => [f.scenarioId, f]));
  }
  const out = {};
  for (const { scenarioId, goldIds } of matchNeeded(passA, passB)) {
    const claimsA = A.claims.get(scenarioId) ?? [];
    const gold = B.claims.get(scenarioId) ?? [];
    const cands = goldIds.map((gid) => {
      const e = claimsA.find((x) => x?.goldId === gid);
      if (!e) throw new Error(`applyMatchDecisions：待配条目 ${gid} 不在 A 遍校验产物中`);
      return { ...structuredClone(e), candidateId: gid };
    });
    const sc = scBySid != null ? scBySid.get(scenarioId) : null;
    if (scBySid != null && !sc) throw new Error(`applyMatchDecisions：场景 ${scenarioId} 不在语料中（盲评包与语料不一致）`);
    const request = buildJudgeRequest(scBySid != null ? sc : { scenarioId, language: null, events: [] }, cands, structuredClone(gold));
    const fingerprint = requestFingerprint(request);
    // F3：与 match-prepare 的 index.json 绑定核对（给 matchIndex 才核对；场景缺记录 = 陈旧 index，同样抛错）
    if (indexBySid != null) {
      const rec = indexBySid.get(scenarioId);
      if (!rec || rec.fingerprint !== fingerprint) {
        const got = rec?.fingerprint != null ? `index 记录 ${String(rec.fingerprint).slice(0, 19)}…` : 'index 缺该场景的请求包记录';
        throw new Error(`请求包指纹与 match-prepare 的 index.json 不符（场景 ${scenarioId}：${got}，重建 ${fingerprint.slice(0, 19)}…）：两遍输入在 match-prepare 之后变过，需重新 prepare 并重判`);
      }
    }
    let decision = null;
    let missing = false;
    let parsedWrapper = null;
    try {
      const parsed = JSON.parse(readFileSync(join(decisionsDir, `${scenarioId}.json`), 'utf8'));
      parsedWrapper = parsed;
      decision = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed) && 'decision' in parsed ? parsed.decision : parsed;
    } catch {
      missing = true;
    }
    // F4（审核 I）：judge-llm 包装里带了 model 时与声明比对（有才比）；不一致 → 抛错并指出文件名
    if (!missing && judgeModel != null && typeof parsedWrapper?.model === 'string' && parsedWrapper.model !== judgeModel) {
      throw new Error(`裁决文件的 model 与 --judge-model 不符：${scenarioId}.json 记 model=${JSON.stringify(parsedWrapper.model)}，声明 ${JSON.stringify(judgeModel)}（${decisionsDir}）`);
    }
    // F3：包装裁决自带 requestHash / requestFingerprint 且与重建请求包不符 → 该场景按 bad-decision（fail-closed）
    const wrapperHash = typeof parsedWrapper?.requestHash === 'string' ? parsedWrapper.requestHash : (typeof parsedWrapper?.requestFingerprint === 'string' ? parsedWrapper.requestFingerprint : null);
    let hashMismatch = false;
    if (!missing && wrapperHash != null && wrapperHash !== fingerprint) {
      hashMismatch = true;
      decision = null;
    }
    const unusable = missing || hashMismatch || decision == null || typeof decision !== 'object' || Array.isArray(decision);
    const validated = unusable
      ? { ok: false, pairs: [], extras: [], duplicates: [], unresolved: [], overridden: [] }
      : validateJudgeDecision(request, decision);
    if (validated.ok === false) {
      // 整份不可解析 / scenarioId 不符 / 包装 requestHash 不符：该场景全部待配 A 条目保持单侧
      out[scenarioId] = {
        pairs: [],
        unresolved: goldIds.map((gid) => ({ aGoldId: gid, goldId: null, reason: 'bad-decision' })),
        overridden: [],
        affirmedSame: [],
        extras: [],
        badDecision: true,
      };
      continue;
    }
    const overriddenKeys = new Set((validated.overridden ?? []).map((o) => `${o.candId}|${o.goldId}`));
    // F2（审核 I）：candidate-multi-gold（judge 把同一候选配到多条 gold）属自相矛盾，与 paired-and-labeled 同样
    // 不算 affirmedSame——条目保持单侧、计 judgeUnresolved，不记 judgeContest。
    const voidedIds = new Set((validated.unresolved ?? []).filter((u) => u?.reason === 'paired-and-labeled' || u?.reason === 'candidate-multi-gold').map((u) => u.candId));
    const candIdSet = new Set(request.candidates.map((c) => c.candId));
    const goldIdSet = new Set(request.gold.map((g) => g.goldId));
    const rawPairs = Array.isArray(decision?.pairs) ? decision.pairs : [];
    const rawExtras = Array.isArray(decision?.extras) ? decision.extras : [];
    // F5（审核 I）：显式 different 的 pair 与同一候选的 extras 同给 = 两种信号一致（都说没配上），
    // 不算自相矛盾——按 judge-unmatched 处理（前提：该候选的 raw pairs 全是 different）。
    const consistentUnmatched = new Set();
    const rawPairsByCand = new Map();
    for (const p of rawPairs) {
      if (!p || typeof p !== 'object' || typeof p.candId !== 'string' || !candIdSet.has(p.candId)) continue;
      if (!rawPairsByCand.has(p.candId)) rawPairsByCand.set(p.candId, []);
      rawPairsByCand.get(p.candId).push(p);
    }
    for (const [candId, ps] of rawPairsByCand) {
      if (!ps.every((p) => p.relation === 'different')) continue;
      const ex = rawExtras.find((e) => e && typeof e === 'object' && e.candId === candId);
      if (ex && EXTRA_LABELS.includes(ex.label)) consistentUnmatched.add(candId);
    }
    const pairs = (validated.pairs ?? []).map((p) => ({ aGoldId: p.candId, bGoldId: p.goldId, relation: p.relation }));
    // FIX-2（B10b 复核）：「judge 明确判没配上」（extras 有效标签 / 显式 relation=different 的胜者）
    // 与「没有有效裁决」（no-verdict / bad-decision / unknown-id / bad-relation / bad-label / paired-and-labeled）分开报——
    // 前者 reason 记 judge-unmatched，是正常结局（两侧 singleSided），后者才是 judgeUnresolved。
    const matchedIds = new Set((validated.pairs ?? []).filter((p) => p.relation !== 'different').map((p) => p.candId));
    const unmatchedIds = new Set([
      ...(validated.pairs ?? []).filter((p) => p.relation === 'different').map((p) => p.candId),
      ...(validated.extras ?? []).map((e) => e.candId),
    ]);
    const unresolvedByCand = new Map();
    for (const u of validated.unresolved ?? []) {
      if (u?.candId && !unresolvedByCand.has(u.candId)) unresolvedByCand.set(u.candId, { goldId: u?.goldId ?? null, reason: u?.reason ?? 'bad-decision' });
    }
    const dupByCand = new Map((validated.duplicates ?? []).map((d) => [d.candId, d.goldId ?? null]));
    const unresolved = [];
    for (const gid of goldIds) {
      if (matchedIds.has(gid)) continue; // same/part/superset 胜者：已有配对结局
      if (unresolvedByCand.has(gid)) {
        const u = unresolvedByCand.get(gid);
        // F5：paired-and-labeled 但两种信号一致（raw 全 different + 有效 extras）→ 按 judge-unmatched 落账
        const reason = u.reason === 'paired-and-labeled' && consistentUnmatched.has(gid) ? 'judge-unmatched' : u.reason;
        const pairGold = reason === 'judge-unmatched' ? (rawPairsByCand.get(gid)?.[0]?.goldId ?? u.goldId) : u.goldId;
        unresolved.push({ aGoldId: gid, goldId: pairGold, reason });
      } else if (dupByCand.has(gid)) {
        unresolved.push({ aGoldId: gid, goldId: dupByCand.get(gid), reason: 'tie-lost' });
      } else if (unmatchedIds.has(gid)) {
        const w = (validated.pairs ?? []).find((p) => p.candId === gid);
        unresolved.push({ aGoldId: gid, goldId: w?.goldId ?? null, reason: 'judge-unmatched' });
      } else {
        unresolved.push({ aGoldId: gid, goldId: null, reason: 'no-verdict' });
      }
    }
    // FIX-1（B10b 复核）：affirmedSame = 裁决原文里 relation === 'same'、两个 id 都在请求包里、
    // 未被 I2 机判推翻（overridden）、也未被 extras 作废（paired-and-labeled 自相矛盾）的每一对——
    // 包括后来被竞争淘汰的（tie-lost / tie-unresolved / candidate-multi-gold），原文关系从裁决文件里查。
    const affirmedSame = [];
    const seenAffirmed = new Set();
    for (const p of rawPairs) {
      if (!p || typeof p !== 'object' || p.relation !== 'same') continue;
      if (typeof p.candId !== 'string' || !candIdSet.has(p.candId)) continue;
      if (typeof p.goldId !== 'string' || !goldIdSet.has(p.goldId)) continue;
      if (overriddenKeys.has(`${p.candId}|${p.goldId}`)) continue;
      if (voidedIds.has(p.candId)) continue;
      const key = `${p.candId}|${p.goldId}`;
      if (seenAffirmed.has(key)) continue;
      seenAffirmed.add(key);
      affirmedSame.push({ aGoldId: p.candId, bGoldId: p.goldId });
    }
    out[scenarioId] = {
      pairs,
      unresolved,
      overridden: (validated.overridden ?? []).map((o) => ({ aGoldId: o.candId, bGoldId: o.goldId ?? null, reason: o.reason ?? null })),
      affirmedSame,
      extras: (validated.extras ?? []).map((e) => ({ aGoldId: e.candId, label: e.label })),
      badDecision: false,
    };
  }
  return out;
}

// —— CLI ——

function fail2(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

function parseSubArgs(rest, allowed, boolFlags = new Set()) {
  const out = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const key = arg.startsWith('--') ? arg.slice(2) : null;
    if (!key || !allowed.includes(key)) fail2(`未知选项: ${arg}（合法：${allowed.map((a) => `--${a}`).join(' ')}）`);
    if (boolFlags.has(key)) {
      out[key] = true;
      continue;
    }
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) fail2(`选项 --${key} 缺值`);
    out[key] = v;
    i += 1;
  }
  return out;
}

function requireArgs(args, keys) {
  for (const k of keys) {
    if (args[k] === undefined) fail2(`缺 --${k}`);
  }
}

function loadJsonlFile(file) {
  const text = readFileSync(file, 'utf8');
  return text.split('\n').filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      throw new Error(`${file}:${i + 1} JSON 解析失败：${e.message}`);
    }
  });
}

function parseAnnotators(value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    try {
      parsed = JSON.parse(readFileSync(value, 'utf8'));
    } catch (e) {
      fail2(`--annotators 不是合法 JSON，也不是可读的 JSON 文件：${e.message}`);
    }
  }
  return parsed;
}

function readDedupReports(aFile, bFile) {
  const readReport = (file, expectedPass) => {
    try {
      const report = JSON.parse(readFileSync(file, 'utf8'));
      if (report?.pass !== expectedPass) return null; // dedup 只从与 --pass 一致的 report 读
      const n = Number(report?.stats?.dedup ?? 0);
      return {
        dedup: Number.isFinite(n) && n > 0 ? n : 0,
        blindDigest: typeof report?.blind?.digest === 'string' ? report.blind.digest : null,
      };
    } catch {
      return null;
    }
  };
  const ra = readReport(join(dirname(aFile), 'passA.report.json'), 'A');
  const rb = readReport(join(dirname(bFile), 'passB.report.json'), 'B');
  if (ra && rb && ra.blindDigest !== null && ra.blindDigest === rb.blindDigest) {
    return { dedupA: ra.dedup, dedupB: rb.dedup, dedupSource: 'reports' };
  }
  return null;
}

function resolveDedup(aFile, bFile, args) {
  const explicit = args['dedup-a'] != null || args['dedup-b'] != null;
  if (explicit) {
    const na = Number(args['dedup-a'] ?? 0);
    const nb = Number(args['dedup-b'] ?? 0);
    if (!Number.isFinite(na) || !Number.isFinite(nb) || na < 0 || nb < 0) fail2('--dedup-a / --dedup-b 必须是非负整数');
    return { dedupA: na, dedupB: nb, dedupSource: 'explicit' };
  }
  const fromReports = readDedupReports(aFile, bFile);
  if (fromReports) return fromReports;
  // 都没有（report 缺失 / pass 不一致 / blindDigest 对不上）→ 记 0 并标注
  return { dedupA: 0, dedupB: 0, dedupSource: 'zero' };
}

function assertSidePass(entries, side, file) {
  for (const e of entries ?? []) {
    if (e?.sourcePass !== side) {
      fail2(`${file} 的条目 sourcePass=${JSON.stringify(e?.sourcePass ?? null)} 与 --${side.toLowerCase()} 不符（--a/--b 是否对调？goldId ${JSON.stringify(e?.goldId ?? null)}）`);
    }
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const usage = '用法：node goldset-v2.mjs <export|validate|match-prepare|build> [--corpus dir] [--out dir] [--pass A|B] [--annotations file] [--blind file] [--a file] [--b file] [--annotators json] [--dedup-a n] [--dedup-b n] [--allow-same-family] [--match-decisions dir] [--judge-family family] [--judge-model model] [--match-index file]';
  if (!cmd) fail2(usage);
  if (cmd === 'export') {
    const args = parseSubArgs(rest, ['corpus', 'out']);
    const corpusDir = args.corpus ?? 'pilot/p1a/corpus';
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2/blind';
    const res = exportBlindPackages(loadCorpus(corpusDir), outDir);
    console.log(JSON.stringify({ ok: true, scenarios: res.rows.length, corpusDigest: res.manifest.corpusDigest, out: outDir, files: res.files }));
    return;
  }
  if (cmd === 'validate') {
    const args = parseSubArgs(rest, ['pass', 'annotations', 'blind', 'out']);
    requireArgs(args, ['pass', 'annotations', 'blind']);
    const pass = String(args.pass).toUpperCase();
    if (pass !== 'A' && pass !== 'B') fail2(`--pass 必须是 A 或 B（实际 ${args.pass}）`);
    const blindText = readFileSync(args.blind, 'utf8');
    const result = validatePass(loadJsonlFile(args.annotations), loadJsonlFile(args.blind), { pass });
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2';
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `pass${pass}.valid.jsonl`), result.valid.map((e) => JSON.stringify(e)).join('\n') + (result.valid.length > 0 ? '\n' : ''));
    const blindDigest = createHash('sha256').update(blindText).digest('hex');
    writeFileSync(join(outDir, `pass${pass}.report.json`), `${JSON.stringify({ pass: result.pass, stats: result.stats, invalid: result.invalid, blind: { digest: blindDigest } }, null, 2)}\n`);
    console.log(JSON.stringify({ ok: true, pass, valid: result.stats.valid, invalid: result.stats.invalid, dedup: result.stats.dedup, normalized: result.stats.normalized, rejectRows: result.stats.rejectRows, rowErrors: result.stats.rowErrors, extraFields: result.stats.extraFields, out: outDir }));
    return;
  }
  if (cmd === 'match-prepare') {
    const args = parseSubArgs(rest, ['a', 'b', 'corpus', 'out']);
    requireArgs(args, ['a', 'b']);
    const corpusDir = args.corpus ?? 'pilot/p1a/corpus';
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2';
    const scenarios = loadCorpus(corpusDir);
    const entriesA = loadJsonlFile(args.a);
    const entriesB = loadJsonlFile(args.b);
    assertSidePass(entriesA, 'A', args.a);
    assertSidePass(entriesB, 'B', args.b);
    const res = prepareMatch({ passA: entriesA, passB: entriesB, scenarios, outDir });
    console.log(JSON.stringify({ ok: true, out: outDir, requests: res.requests, matchNeededA: res.matchNeededA, entriesA: res.entriesA, entriesB: res.entriesB, totalRequestBytes: res.totalRequestBytes, corpusDigest: res.corpusDigest, files: res.files.map((f) => f.file) }));
    return;
  }
  if (cmd === 'build') {
    const args = parseSubArgs(rest, ['a', 'b', 'corpus', 'annotators', 'out', 'dedup-a', 'dedup-b', 'allow-same-family', 'allow-single-pass', 'match-decisions', 'judge-family', 'judge-model', 'match-index'], new Set(['allow-same-family', 'allow-single-pass']));
    requireArgs(args, ['a', 'b', 'annotators']);
    // 两遍语义配对（盲判）：--match-decisions / --judge-family / --judge-model 全给才启用；都不给 → 行为与旧版完全相同
    const matchFlags = ['match-decisions', 'judge-family', 'judge-model'].filter((k) => args[k] != null);
    let judgeMap = null;
    let matchJudge = null;
    let matchBinding = null;
    if (matchFlags.length > 0) {
      if (matchFlags.length !== 3) {
        fail2('--match-decisions / --judge-family / --judge-model 必须同时给出（语义配对盲判的裁决目录与 judge 元数据；都不给则不做语义配对）');
      }
      // F4（审核 I）：judge 族别 / 模型必须是非空字符串（与 annotators 同样校验）
      if (!String(args['judge-family']).trim() || !String(args['judge-model']).trim()) {
        fail2('--judge-family / --judge-model 必须是非空字符串（judge 元数据必报）');
      }
      // F3（审核 I）：裁决目录必须存在；index.json 自动取 <decisions>/../index.json，或显式 --match-index
      if (!existsSync(args['match-decisions'])) {
        fail2(`--match-decisions 目录不存在：${args['match-decisions']}`);
      }
      const autoIndex = join(args['match-decisions'], '..', 'index.json');
      let matchIndexPath = null;
      if (args['match-index'] != null) {
        matchIndexPath = args['match-index'];
        if (!existsSync(matchIndexPath)) fail2(`--match-index 文件不存在：${matchIndexPath}`);
      } else if (existsSync(autoIndex)) {
        matchIndexPath = autoIndex;
      }
      matchBinding = matchIndexPath != null ? 'fingerprint' : 'none';
      matchJudge = { family: args['judge-family'], model: args['judge-model'], promptVersion: JUDGE_PROMPT_VERSION, ruleSet: PAIRING_RULESET };
    }
    const corpusDir = args.corpus ?? 'pilot/p1a/corpus';
    const entriesA = loadJsonlFile(args.a);
    const entriesB = loadJsonlFile(args.b);
    assertSidePass(entriesA, 'A', args.a);
    assertSidePass(entriesB, 'B', args.b);
    if (matchFlags.length > 0) {
      judgeMap = applyMatchDecisions({
        passA: entriesA, passB: entriesB, decisionsDir: args['match-decisions'],
        matchIndex: matchBinding === 'fingerprint' ? (args['match-index'] ?? join(args['match-decisions'], '..', 'index.json')) : null,
        judgeFamily: args['judge-family'], judgeModel: args['judge-model'],
        scenarios: loadCorpus(corpusDir),
      });
    }
    const passAClaims = entriesA.filter((e) => e?.kind !== 'scenario-reject').length;
    const passBClaims = entriesB.filter((e) => e?.kind !== 'scenario-reject').length;
    // 单遍为空（一遍零 claim：全无效或全给拒标理由）不是「双盲并集」——产物却会标 model-dual-blinded；显式放行才产出
    if (args['allow-single-pass'] !== true && (passAClaims === 0) !== (passBClaims === 0)) {
      process.stderr.write(`build 拒绝产出：单遍为空（A ${passAClaims} 条 / B ${passBClaims} 条）——先检查对应遍的 validate 报告；确认要只用一遍时加 --allow-single-pass\n`);
      process.exit(1);
    }
    const compared = judgeMap ? comparePasses(entriesA, entriesB, { judge: judgeMap }) : comparePasses(entriesA, entriesB);
    const dedup = resolveDedup(args.a, args.b, args);
    const adj = adjudicate(compared, dedup);
    const scenarios = loadCorpus(corpusDir);
    const goldset = buildGoldset({ scenarios, adjudicated: adj, annotators: parseAnnotators(args.annotators), generatedAt: new Date().toISOString(), allowSameFamily: args['allow-same-family'] === true, singlePass: args['allow-single-pass'] === true && (passAClaims === 0 || passBClaims === 0), matchJudge, matchBinding });
    if (goldset.stats.gold === 0) {
      process.stderr.write('build 拒绝产出：gold 总数为 0（按文档格式标注的 claim 未盖章 scenarioId 或两遍标注全空）——先检查 validate 的 passX.valid.jsonl\n');
      process.exit(1);
    }
    const unannotatedRatio = goldset.stats.scenarioCount === 0 ? 1 : goldset.stats.scenariosWithoutAnnotations / goldset.stats.scenarioCount;
    if (unannotatedRatio > 0.2) {
      process.stderr.write(`build 拒绝产出：未标注场景占比 ${(unannotatedRatio * 100).toFixed(1)}% > 20%（${goldset.stats.scenariosWithoutAnnotations}/${goldset.stats.scenarioCount}）——参考集覆盖不全\n`);
      process.exit(1);
    }
    const outDir = args.out ?? 'pilot/p1b/out/goldset-v2';
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'compare.json'), `${JSON.stringify(compared, null, 2)}\n`);
    writeFileSync(join(outDir, 'worksheet.json'), `${JSON.stringify(adj, null, 2)}\n`);
    writeFileSync(join(outDir, 'goldset-v2.json'), `${JSON.stringify(goldset, null, 2)}\n`);
    writeFileSync(join(outDir, 'stats.json'), `${JSON.stringify(goldset.stats, null, 2)}\n`);
    const { scenarios: _s, ...meta } = goldset;
    writeFileSync(join(outDir, 'ANNOTATION-draft.md'), annotateReportMd(goldset.stats, meta));
    console.log(JSON.stringify({
      ok: true,
      out: outDir,
      scenarios: goldset.stats.scenarioCount,
      gold: goldset.stats.gold,
      confirmedByBoth: goldset.stats.confirmedByBoth.total,
      singleSided: goldset.stats.singleSided.total,
      unresolved: goldset.stats.unresolved,
      shouldRejectScenarios: goldset.stats.scenariosWithShouldReject,
      dedup: goldset.stats.dedup,
      dedupSource: goldset.stats.dedupSource,
      ...(matchJudge ? { matchJudge, matchBinding, matchRequests: goldset.stats.matchRequests, judgeUnmatched: goldset.stats.judgeUnmatched, judgeContest: goldset.stats.judgeContest, judgeUnresolved: goldset.stats.judgeUnresolved, judgeOverridden: goldset.stats.judgeOverridden, judgeUnresolvedScenarios: goldset.stats.judgeUnresolvedScenarios, judgeOnConflictB: goldset.stats.judgeOnConflictB } : {}),
      contentDigest: goldset.contentDigest,
    }));
    return;
  }
  fail2(`未知子命令: ${cmd}\n${usage}`);
}

if (isMain(import.meta.url)) {
  try {
    await main();
  } catch (e) {
    process.stderr.write(`错误：${e.message}\n`);
    process.exit(1);
  }
}
