import { safeTaskText } from '../session/task-meta.js';

// 先检查原字段再缩短，否则可疑模式落在截断点后时会漏出前半句。
function taskField(value, max) {
  if (typeof value !== 'string') return '';
  if (safeTaskText(value) === '[suspicious withheld]') return '[suspicious withheld]';
  const text = value.replace(/\s+/g, ' ').trim();
  return max ? [...text].slice(0, max).join('') : text;
}

export function taskLine(task) {
  const hide = task.checkpointTaint?.includes('suspicious');
  const state = hide ? '[suspicious withheld]' : taskField(task.currentState, 50);
  const step = hide ? '[suspicious withheld]' : taskField(task.nextSteps?.[0], 40);
  const row = '· ' + taskField(task.scope) + ' ' + taskField(task.title)
    + (state ? '｜状态：' + state : '') + (step ? '｜下一步：' + step : '');
  return safeTaskText(row) === '[suspicious withheld]' ? '· [suspicious withheld]' : row;
}
