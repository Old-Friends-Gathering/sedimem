// corpus-rev-r3.mjs —— 语料版本化修订 corpus-r3-2026-12-07（B7.7 A3）
// 规格：docs/design/v2.0/06-annotation-spec.md §1 r3——source.scope 必填（会话绑定 scope），
//       同一场景下全部 gold 的 scope 必须等于它（含同名跨项目场景里描述他项目事实的 gold）。
// 用法：node corpus-rev-r3.mjs <corpusDir> <edits.json> [--apply]
//   不带 --apply：只打印将要修改的统计，不写文件。
//   带 --apply：把修订写回原文件的原行位置——每行 JSON.stringify(scenario)（紧凑、无空格），
//               文件以换行结尾；空行与 // 注释行原样保留。幂等：重复 --apply 0 改动。
//               被改写的行按 JSON.stringify(scenario) 紧凑写回——修订前的语料有 33 行原本是
//               带空格的缩排格式，会被压紧（语义零变化）。
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { loadCorpus } from './corpus-validate.mjs';
import { isMain } from './is-main.mjs';

function fail(msgs) {
  for (const m of msgs) console.error(m);
  process.exit(1);
}

async function main() {
  const [dir, editsPath, flag] = process.argv.slice(2);
  const apply = flag === '--apply';
  if (!dir || !editsPath || (flag !== undefined && flag !== '--apply')) {
    console.error('用法: node corpus-rev-r3.mjs <corpusDir> <edits.json> [--apply]');
    process.exit(2);
  }

  const edits = JSON.parse(await readFile(editsPath, 'utf8'));
  const sourceScope = edits.sourceScope || {};
  const rescope = Array.isArray(edits.rescope) ? edits.rescope : [];

  // 修订清单自检：同一 gold 不得被列出两次
  const seenGold = new Set();
  const errors = [];
  for (const r of rescope) {
    const key = `${r.scenarioId}/${r.goldId}`;
    if (!r.scenarioId || !r.goldId || typeof r.from !== 'string' || typeof r.to !== 'string') {
      errors.push(`修订清单错误：rescope 条目缺字段 ${key}`);
      continue;
    }
    if (seenGold.has(key)) errors.push(`修订清单错误：同一 gold 被列出两次 ${key}`);
    seenGold.add(key);
    // 落盘前自洽：gold 的目标 scope 必须等于该场景的会话绑定 scope（06 §1 r3）
    if (sourceScope[r.scenarioId] !== r.to) {
      errors.push(`修订清单错误：rescope ${key} 的 to=${JSON.stringify(r.to)} 与 sourceScope[${r.scenarioId}]=${JSON.stringify(sourceScope[r.scenarioId])} 不一致`);
    }
  }
  if (errors.length) fail(errors);

  const scenarios = await loadCorpus(dir);
  const byId = new Map();
  for (const s of scenarios) {
    if (byId.has(s.scenarioId)) fail([`语料错误：scenarioId 重复 ${s.scenarioId}`]);
    byId.set(s.scenarioId, s);
  }

  // 清单引用检查：scenarioId / goldId 必须存在
  for (const id of Object.keys(sourceScope)) {
    if (!byId.has(id)) errors.push(`修订清单引用不存在的 scenarioId ${id}`);
  }
  for (const r of rescope) {
    const s = byId.get(r.scenarioId);
    if (!s) {
      errors.push(`修订清单引用不存在的 scenarioId ${r.scenarioId}`);
      continue;
    }
    const g = (s.gold || []).find((x) => x.goldId === r.goldId);
    if (!g) errors.push(`修订清单引用不存在的 goldId ${r.scenarioId}/${r.goldId}`);
  }

  // ① gold scope 修订：当前 scope 必须等于 from（或已是 to = 幂等重放），否则报错
  let goldRescoped = 0;
  const touchedScenarios = new Set();
  for (const r of rescope) {
    const s = byId.get(r.scenarioId);
    if (!s) continue;
    const g = (s.gold || []).find((x) => x.goldId === r.goldId);
    if (!g) continue;
    if (g.scope === r.from && r.from !== r.to) {
      g.scope = r.to;
      goldRescoped += 1;
      touchedScenarios.add(s.scenarioId);
    } else if (g.scope === r.to) {
      // 已是目标状态（幂等重放），不改动
    } else {
      errors.push(`${r.scenarioId}/${r.goldId}: gold scope 当前为 ${JSON.stringify(g.scope)}，与清单 from=${JSON.stringify(r.from)} 不符`);
    }
  }

  // ② 补 source.scope：缺失时插在 sourceEpoch 之后（保持其它键顺序）
  let scenariosScoped = 0;
  for (const s of scenarios) {
    if (!s.source || typeof s.source !== 'object') {
      errors.push(`${s.scenarioId}: source 对象缺失，无法插入 source.scope`);
      continue;
    }
    if ('scope' in s.source) continue;
    const v = sourceScope[s.scenarioId];
    if (typeof v !== 'string') {
      errors.push(`${s.scenarioId}: source.scope 缺失且修订清单 sourceScope 无该项`);
      continue;
    }
    const out = {};
    let inserted = false;
    for (const [k, val] of Object.entries(s.source)) {
      out[k] = val;
      if (k === 'sourceEpoch') {
        out.scope = v;
        inserted = true;
      }
    }
    if (!inserted) out.scope = v;
    s.source = out;
    scenariosScoped += 1;
    touchedScenarios.add(s.scenarioId);
  }

  const alreadyApplied = scenarios.length - touchedScenarios.size;
  if (errors.length) fail(errors);

  if (apply) {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl')).sort();
    for (const f of files) {
      const path = `${dir}/${f}`;
      const text = await readFile(path, 'utf8');
      const lines = text.split('\n');
      let changed = false;
      const outLines = lines.map((line) => {
        const t = line.trim();
        if (!t || t.startsWith('//')) return line; // 空行与注释行原样保留
        let obj;
        try {
          obj = JSON.parse(t);
        } catch (e) {
          fail([`${f} JSON 解析失败: ${e.message}`]);
        }
        if (obj && touchedScenarios.has(obj.scenarioId)) {
          changed = true;
          return JSON.stringify(byId.get(obj.scenarioId));
        }
        return line; // 未触及的行保持原字节
      });
      if (!changed) continue;
      let out = outLines.join('\n');
      if (!out.endsWith('\n')) out += '\n';
      await writeFile(path, out);
    }
  }

  console.log(JSON.stringify({ scenariosScoped, goldRescoped, alreadyApplied }));
}

if (isMain(import.meta.url)) await main();
