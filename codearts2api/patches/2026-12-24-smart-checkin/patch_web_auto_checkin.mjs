// 给 codearts2api 前端 bundle（jet-hub-*.js）打「3 时段」补丁：让面板能显示/编辑 3 个执行时刻
import fs from 'node:fs';
const [, , inFile, outFile] = process.argv;
let s = fs.readFileSync(inFile, 'utf8');
function repAll(oldStr, newStr, expectCount, label) {
  const n = s.split(oldStr).length - 1;
  if (n !== expectCount) throw new Error(`[${label}] 期望 ${expectCount} 次，实际 ${n} 次`);
  s = s.split(oldStr).join(newStr);
  console.log('ok:', label, n);
}
repAll(
  'if (Array.isArray(next?.times) && next.times.length === 2) setTimeDraft([...next.times]);',
  'if (Array.isArray(next?.times) && next.times.length >= 1 && next.times.length <= 3) setTimeDraft([...next.times]);',
  4, 'setTimeDraft');
repAll(
  'if (!Array.isArray(hostTimes) || hostTimes.length !== 2) return null;',
  'if (!Array.isArray(hostTimes) || hostTimes.length < 1 || hostTimes.length > 3) return null;',
  1, 'commitPlan hostTimes');
repAll(
  'if (!Array.isArray(draftTimes) || draftTimes.length !== 2) return null;',
  'if (!Array.isArray(draftTimes) || draftTimes.length < 1 || draftTimes.length > 3) return null;',
  1, 'commitPlan draftTimes');
repAll(
  'const slots = Array.isArray(auto?.times) && auto.times.length === 2 ? auto.times.join(" / ") : "设定时刻";',
  'const slots = Array.isArray(auto?.times) && auto.times.length >= 1 && auto.times.length <= 3 ? auto.times.join(" / ") : "设定时刻";',
  1, 'autoTitle');
repAll('"每天自动签到（两次）"', '"每天自动签到（最多三次）"', 1, 'label');
fs.writeFileSync(outFile, s, 'utf8');
console.log('written', outFile, s.length);