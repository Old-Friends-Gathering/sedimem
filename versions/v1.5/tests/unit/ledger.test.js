// tests/unit/ledger.test.js — B1 段存储（versions/v1.2/src/session/ledger.js）
// 覆盖：append×2 后 index 正确 / 重叠抛 E_ALREADY_CAPTURED / 坏行容错 /
//       rebuildIndex 逐字节确定 / archive 整目录移动。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  anchorStillValid, appendSegment, archiveTask, coveredSeqs, readIndex, readSegments, rebuildIndex, segmentsFile, staleSegmentIds,
} from '../../src/session/ledger.js';
import { turnsWithSeq } from '../../src/session/capture.js';
import { newId } from '../../src/core/ids.js';

/** 固定时钟：index 的 builtAt 可预测，验证「内容不写 Date.now」 */
const FIXED_MS = Date.UTC(2026, 2, 1, 0, 0, 0);
const FIXED_ISO = new Date(FIXED_MS).toISOString();

function fixedClock(ms = FIXED_MS) {
  return { nowMs: () => ms, now: () => new Date(ms).toISOString() };
}

const at = (ms) => ({ nowMs: () => ms, now: () => new Date(ms).toISOString() });

let home;
let anchorPath;
let seqCounter = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'memo-ledger-'));
  anchorPath = join(home, 'anchor.jsonl');
  writeFileSync(anchorPath, '{"seq":1}\n');
  seqCounter = 0;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** 合法段 fixture（anchor 指向真实文件；区间由调用方指定） */
function makeSegment(fromSeq, toSeq, over = {}) {
  seqCounter += 1;
  return {
    id: newId(FIXED_MS + seqCounter),
    taskId: 'task-1',
    fromSeq,
    toSeq,
    createdAt: FIXED_ISO,
    source: { kind: 'dsh', path: anchorPath, sessionId: 'sess-1', frames: 1 },
    anchor: { path: anchorPath, fromSeq, toSeq },
    summary: `段 [${fromSeq}, ${toSeq}) 摘要`,
    facts: [],
    decisions: [],
    gotchas: [],
    pendingJobs: [],
    files: [],
    nextSteps: [],
    tokens: 7,
    trust: 'T1',
    taint: [],
    quarantined: false,
    mode: 'rules',
    ...over,
  };
}

async function append(fromSeq, toSeq, over = {}) {
  return appendSegment({
    allowCreate: true,
    memoHome: home, taskId: 'task-1', segment: makeSegment(fromSeq, toSeq, over), clock: fixedClock(),
  });
}

const indexPath = () => join(home, 'sessions', 'task-1', 'index.json');

describe('ledger: appendSegment + index', () => {
  test('append ×2 后 segments.jsonl 两行、index 结构与 coveredSeqs 正确', async () => {
    await append(1, 3);
    await append(3, 5, { mode: 'llm', quarantined: true, taint: ['suspicious'] });

    const file = segmentsFile(home, 'task-1');
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 2, 'append-only：每次追加恰好一行');

    const { segments, badLines } = readSegments({ memoHome: home, taskId: 'task-1' });
    assert.equal(badLines, 0);
    assert.equal(segments.length, 2);
    assert.deepEqual(segments.map((s) => [s.fromSeq, s.toSeq]), [[1, 3], [3, 5]]);

    const index = readIndex({ memoHome: home, taskId: 'task-1' });
    assert.ok(index, 'append 后 index.json 必须存在');
    assert.equal(index.version, 1);
    assert.equal(index.builtAt, FIXED_ISO, 'builtAt 来自注入的 clock，不是 Date.now');
    assert.equal(index.segments.length, 2);
    assert.deepEqual(Object.keys(index.segments[0]).sort(),
      ['createdAt', 'fromSeq', 'id', 'mode', 'quarantined', 'toSeq']);
    assert.equal(index.segments[1].mode, 'llm');
    assert.equal(index.segments[1].quarantined, true);
    // 相邻区间合并：[[1,3),[3,5)] → [[1,5)]
    assert.deepEqual(index.coveredSeqs, [[1, 5]]);
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [[1, 5]]);
  });

  test('重叠区间抛 E_ALREADY_CAPTURED，message 带两个区间，且零写入', async () => {
    await append(1, 3);
    const before = readFileSync(segmentsFile(home, 'task-1'), 'utf8');

    await assert.rejects(
      () => append(2, 5),
      (err) => {
        assert.equal(err.code, 'E_ALREADY_CAPTURED');
        assert.match(err.message, /\[1, 3\)/);
        assert.match(err.message, /\[2, 5\)/);
        return true;
      },
    );

    assert.equal(readFileSync(segmentsFile(home, 'task-1'), 'utf8'), before, '拒绝时不得写盘');
    const index = readIndex({ memoHome: home, taskId: 'task-1' });
    assert.equal(index.segments.length, 1);
  });

  test('adjacent 区间允许（半开 [1,3) 与 [3,5) 不相交）', async () => {
    await append(1, 3);
    await append(3, 5);
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [[1, 5]]);
  });

  test('coveredSeqs 多段乱序追加也合并排序', async () => {
    await append(10, 12);
    await append(1, 3);
    await append(5, 6);
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [[1, 3], [5, 6], [10, 12]]);
    assert.deepEqual(readIndex({ memoHome: home, taskId: 'task-1' }).coveredSeqs,
      [[1, 3], [5, 6], [10, 12]]);
  });

  test('readSegments 缺文件 / readIndex 缺文件 → 空账本 / null', () => {
    assert.deepEqual(readSegments({ memoHome: home, taskId: 'nope' }), { segments: [], badLines: 0 });
    assert.equal(readIndex({ memoHome: home, taskId: 'nope' }), null);
  });

  test('appendSegment 结构性校验：区间倒置 / anchor 缺失 → E_INVALID_ARG', async () => {
    await assert.rejects(
      () => appendSegment({
        allowCreate: true,
        memoHome: home, taskId: 'task-1', segment: makeSegment(5, 5), clock: fixedClock(),
      }),
      { code: 'E_INVALID_ARG' },
    );
    const noAnchor = makeSegment(1, 2);
    delete noAnchor.anchor;
    await assert.rejects(
      () => appendSegment({ allowCreate: true, memoHome: home, taskId: 'task-1', segment: noAnchor, clock: fixedClock() }),
      { code: 'E_INVALID_ARG' },
    );
  });
});

describe('ledger: 坏行容错', () => {
  test('坏行计入 badLines 并跳过，好段照常返回；index 只含好段', async () => {
    await append(1, 3);
    await append(3, 5);

    // 手工注入：非 JSON 行 + JSON 但形状不合法（fromSeq>=toSeq）行
    const file = segmentsFile(home, 'task-1');
    appendFileSync(file, '这不是 JSON\n');
    appendFileSync(file, '{"fromSeq":9,"toSeq":9}\n');

    const { segments, badLines } = readSegments({ memoHome: home, taskId: 'task-1' });
    assert.equal(badLines, 2, '两类坏行各计一行');
    assert.equal(segments.length, 2, '好段不受坏行影响');

    const index = rebuildIndex({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    assert.equal(index.segments.length, 2);
    assert.deepEqual(index.coveredSeqs, [[1, 5]]);
  });

  test('index.json 损坏 → readIndex 返回 null，rebuildIndex 可恢复', async () => {
    await append(1, 3);
    writeFileSync(indexPath(), '{ 这不是合法 json');
    assert.equal(readIndex({ memoHome: home, taskId: 'task-1' }), null);
    const index = rebuildIndex({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    assert.equal(index.segments.length, 1);
    assert.deepEqual(readIndex({ memoHome: home, taskId: 'task-1' }), index);
  });
});

describe('ledger: rebuildIndex 确定性', () => {
  test('两次 rebuild 逐字节相同（同段集合 + 同 clock）', async () => {
    await append(1, 3);
    await append(3, 4);
    await append(7, 9);

    rebuildIndex({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    const first = readFileSync(indexPath());

    rebuildIndex({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    const second = readFileSync(indexPath());

    assert.equal(Buffer.compare(first, second), 0, 'index.json 必须逐字节可重建');
    // 删掉再从段文件重建，仍逐字节相同
    rmSync(indexPath());
    rebuildIndex({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    assert.equal(Buffer.compare(first, readFileSync(indexPath())), 0);
    assert.equal(existsSync(indexPath()), true);
  });

  test('不同 clock → 仅 builtAt 变化', async () => {
    await append(1, 2);
    rebuildIndex({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    const a = JSON.parse(readFileSync(indexPath(), 'utf8'));
    rebuildIndex({ memoHome: home, taskId: 'task-1', clock: at(FIXED_MS + 86_400_000) });
    const b = JSON.parse(readFileSync(indexPath(), 'utf8'));
    assert.equal(a.builtAt, FIXED_ISO);
    assert.notEqual(a.builtAt, b.builtAt);
    assert.deepEqual(a.segments, b.segments);
    assert.deepEqual(a.coveredSeqs, b.coveredSeqs);
  });
});

describe('ledger: archiveTask', () => {
  test('整目录移到 archive/<taskId>-<yyyymmdd-HHMMSS>/，原目录消失，归档内有 meta+segments', async () => {
    await append(1, 3);
    await append(3, 6);
    const metaFile = join(home, 'sessions', 'task-1.json');
    writeFileSync(metaFile, JSON.stringify({ taskId: 'task-1', createdAt: FIXED_ISO }) + '\n');
    const taskDir = join(home, 'sessions', 'task-1');

    const res = await archiveTask({ memoHome: home, taskId: 'task-1', clock: fixedClock() });

    assert.equal(existsSync(taskDir), false, '归档后原任务目录必须消失');
    assert.equal(existsSync(metaFile), false, 'meta 也要移走（不留悬空记录）');
    assert.match(res.name, /^task-1-\d{8}-\d{6}$/, '归档目录名 = <taskId>-<yyyymmdd-HHMMSS>');
    assert.equal(res.movedTo, join(home, 'archive', res.name));

    for (const f of ['meta.json', 'segments.jsonl', 'index.json']) {
      assert.equal(existsSync(join(res.movedTo, f)), true, `归档内应有 ${f}`);
    }
    const { segments } = readSegments({ memoHome: home, taskId: 'task-1' });
    // 原 taskId 路径已无段文件；归档目录里的段内容原样保留
    assert.equal(segments.length, 0);
    const archived = readFileSync(join(res.movedTo, 'segments.jsonl'), 'utf8')
      .split('\n').filter((l) => l.trim() !== '');
    assert.equal(archived.length, 2, '归档保留全部段（不删除历史）');
    assert.deepEqual(JSON.parse(readFileSync(join(res.movedTo, 'meta.json'), 'utf8')).taskId, 'task-1');
  });

  test('任务不存在 → E_NOT_FOUND；二次归档 → E_NOT_FOUND', async () => {
    await assert.rejects(
      () => archiveTask({ memoHome: home, taskId: 'ghost', clock: fixedClock() }),
      { code: 'E_NOT_FOUND' },
    );
    await append(1, 2);
    await archiveTask({ memoHome: home, taskId: 'task-1', clock: fixedClock() });
    await assert.rejects(
      () => archiveTask({ memoHome: home, taskId: 'task-1', clock: fixedClock() }),
      { code: 'E_NOT_FOUND' },
    );
  });

  test('只有 meta 没有目录也能归档', async () => {
    mkdirSync(join(home, 'sessions'), { recursive: true });
    writeFileSync(join(home, 'sessions', 'meta-only.json'), '{"taskId":"meta-only"}\n');
    const res = await archiveTask({ memoHome: home, taskId: 'meta-only', clock: fixedClock() });
    assert.equal(existsSync(join(res.movedTo, 'meta.json')), true);
  });
});

describe('ledger: 段文件是覆盖区间的唯一真相', () => {
  test('段文件被删但 index 还在 → coveredSeqs 归零（不得静默跳过重新捕获）', async () => {
    await append(1, 10);
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [[1, 10]]);
    // 手动删掉段文件（保留 index.json）
    rmSync(segmentsFile(home, 'task-1'));
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [], '段文件没了就必须回到「未覆盖」');
  });

  test('coveredSeqs(anchorPath)：只合并锚在该转录上的段（换转录不继承旧覆盖）', async () => {
    await append(1, 3); // anchor.path = anchorPath（A 转录）
    const otherPath = join(home, 'other.jsonl');
    writeFileSync(otherPath, '{"seq":1}\n');
    await append(1, 4, {
      anchor: { path: otherPath, fromSeq: 1, toSeq: 4 },
      source: { kind: 'dsh', path: otherPath, sessionId: 'sess-2', frames: 1 },
    });

    // 不带 anchorPath → 任务级合并（旧行为不变）
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [[1, 4]]);
    // 带 anchorPath → 只看锚在该转录上的段
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath }),
      [[1, 3]], 'A 转录只被 [1,3) 覆盖');
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath: otherPath }),
      [[1, 4]], 'B 转录只被自己的段覆盖');
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath: join(home, 'never.jsonl') }),
      [], '没锚过的转录 = 未覆盖');
  });
});

describe('ledger: B9 转录改写后的锚有效性（generation / fromUuid / toUuid）', () => {
  /** 当前转录的 turns（turnsWithSeq 形状）：seq 1 = u-1、seq 2 = u-2 */
  const seqd = turnsWithSeq([
    { role: 'user', text: '第一问', uuid: 'u-1' },
    { role: 'assistant', text: '答一', uuid: 'u-2' },
  ]);

  test('coveredSeqs 不传新参数 → 行为完全一致（带 generation 的旧段也纳入覆盖）', async () => {
    await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' },
    });
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath }), [[1, 3]]);
    assert.deepEqual(coveredSeqs({ memoHome: home, taskId: 'task-1' }), [[1, 3]]);
  });

  test('传 anchorGeneration 且不同代际 → 段不纳入覆盖；staleSegmentIds 含该段 id', async () => {
    await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' },
    });
    const segId = readSegments({ memoHome: home, taskId: 'task-1' }).segments[0].id;
    assert.deepEqual(
      coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g2', anchorTurns: seqd }),
      [], '不同代际 = 文件开头被改写，覆盖区间作废',
    );
    assert.deepEqual(
      staleSegmentIds({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g2', anchorTurns: seqd }),
      [segId],
    );
  });

  test('同代际但 toUuid 对不上（或 toSeq-1 越界）→ 不纳入；staleSegmentIds 含它', async () => {
    // toUuid 对不上：转录当前 seq 2 的 uuid 已不是 u-2（rewind 换了新发言）
    await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-old' },
    });
    const segId = readSegments({ memoHome: home, taskId: 'task-1' }).segments[0].id;
    assert.deepEqual(
      coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [],
    );
    assert.deepEqual(
      staleSegmentIds({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [segId],
    );
    // toSeq-1 越界：锚声称覆盖到 seq 9，但当前转录只有 2 条 turn
    await append(3, 10, {
      anchor: { path: anchorPath, fromSeq: 3, toSeq: 10, generation: 'g1', fromUuid: 'u-2', toUuid: 'u-9' },
    });
    assert.deepEqual(
      coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [],
    );
    assert.deepEqual(
      staleSegmentIds({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }).length,
      2,
    );
  });

  test('同代际且首、末 uuid 都对得上 → 纳入覆盖；staleSegmentIds 不含它', async () => {
    await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' },
    });
    assert.deepEqual(
      coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [[1, 3]],
    );
    assert.deepEqual(
      staleSegmentIds({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [],
    );
    assert.equal(anchorStillValid(
      { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' },
      { generation: 'g1', turns: seqd },
    ), true);
  });

  test('appendSegment 传 staleSegmentIds → 与失效旧段重叠的区间可追加；不传 / 传非数组照旧抛 E_ALREADY_CAPTURED', async () => {
    const appended = await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-old' },
    });
    const staleId = appended.segment.id;
    // 不传 → 照旧抛
    await assert.rejects(() => append(2, 5), (e) => e.code === 'E_ALREADY_CAPTURED');
    // 传了但不合法（非数组）→ 照旧抛
    await assert.rejects(
      () => appendSegment({
        allowCreate: true,
        memoHome: home, taskId: 'task-1',
        segment: makeSegment(2, 5, { anchor: { path: anchorPath, fromSeq: 2, toSeq: 5, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' } }),
        clock: fixedClock(),
        staleSegmentIds: 'not-an-array',
      }),
      (e) => e.code === 'E_ALREADY_CAPTURED',
    );
    // 传失效段 id → 放行（转录被改写后新区间必然与旧段重叠）
    const again = await appendSegment({
      allowCreate: true,
      memoHome: home, taskId: 'task-1',
      segment: makeSegment(1, 5, { anchor: { path: anchorPath, fromSeq: 1, toSeq: 5, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-2' } }),
      clock: fixedClock(),
      staleSegmentIds: [staleId],
    });
    assert.notEqual(again.segment.id, staleId, '旧段不删不改，新区间是新的一条段');
    const all = readSegments({ memoHome: home, taskId: 'task-1' }).segments;
    assert.equal(all.length, 2, '旧段保留在账本里');
  });

  test('B10·M3 同代际、toUuid 对得上、fromUuid 对不上 → 无效；不纳入覆盖；staleSegmentIds 含它（删 fromUuid 比对此用例必红）', async () => {
    await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-OLD', toUuid: 'u-2' },
    });
    const segId = readSegments({ memoHome: home, taskId: 'task-1' }).segments[0].id;
    // 当前转录 seq1 的 uuid 已变（u-NEW），seq2 的 uuid 未变（u-2），代际未变（rewind 只动了中间段首）
    assert.equal(anchorStillValid(
      { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g1', fromUuid: 'u-OLD', toUuid: 'u-2' },
      { generation: 'g1', turns: seqd },
    ), false, '段首 uuid 对不上 → 无效');
    assert.deepEqual(
      coveredSeqs({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [], '无效段不纳入覆盖区间',
    );
    assert.deepEqual(
      staleSegmentIds({ memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g1', anchorTurns: seqd }),
      [segId], 'staleSegmentIds 必须含它',
    );
  });

  test('B10·M7 staleSegmentIds 只回「锚在该 path 上」的段：两条转录各一条失效段，查 A 只回 A 的（过滤改成只判 !s 此用例必红）', async () => {
    const otherPath = join(home, 'other-b10.jsonl');
    writeFileSync(otherPath, '{"seq":1}\n');
    await append(1, 3, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 3, generation: 'g-OLD', fromUuid: 'o1', toUuid: 'o2' },
    });
    await append(1, 4, {
      anchor: { path: otherPath, fromSeq: 1, toSeq: 4, generation: 'g-OLD', fromUuid: 'o1', toUuid: 'o2' },
    });
    const out = staleSegmentIds({
      memoHome: home, taskId: 'task-1', anchorPath, anchorGeneration: 'g-NEW', anchorTurns: [],
    });
    assert.equal(out.length, 1, `只回 A 转录的失效段：${JSON.stringify(out)}`);
    assert.equal(out[0], readSegments({ memoHome: home, taskId: 'task-1' }).segments.find((x) => x.anchor.path === anchorPath).id);
    const outB = staleSegmentIds({
      memoHome: home, taskId: 'task-1', anchorPath: otherPath, anchorGeneration: 'g-NEW', anchorTurns: [],
    });
    assert.equal(outB.length, 1);
    assert.equal(outB[0], readSegments({ memoHome: home, taskId: 'task-1' }).segments.find((x) => x.anchor.path === otherPath).id);
  });

  test('段锚带 generation / fromUuid / toUuid 通过结构校验；不带也通过（老段形态不变）', async () => {
    await append(1, 2, {
      anchor: { path: anchorPath, fromSeq: 1, toSeq: 2, generation: 'g1', fromUuid: 'u-1', toUuid: 'u-1' },
    });
    await append(2, 3);
    const all = readSegments({ memoHome: home, taskId: 'task-1' }).segments;
    assert.equal(all.length, 2, '两种锚形态都通过 appendSegment 的结构校验');
    assert.equal(all[0].anchor.generation, 'g1');
    assert.equal('generation' in all[1].anchor, false);
  });
});
