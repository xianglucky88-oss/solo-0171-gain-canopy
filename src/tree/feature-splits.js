import { moments, pushMoment, addMoment, mergeMoments, removeMoments } from './moments.js';
import { sortColumn } from './sort-column.js';
import { splitGain } from './split-gain.js';

// 共享的分裂扫描：输入为按取值升序的 [取值, 精确矩] 条目与缺失矩，
// 候选顺序、缺失方向与严格大于规则对集中训练与协同训练完全一致。
export function scanSplits(present, missing, parentValue, options) {
  const total = moments();
  for (const [, moment] of present) addMoment(total, moment);
  const left = moments();
  let winner = null;
  function consider(threshold, missingLeft, low, high) {
    const gain = splitGain(low, high, parentValue, options);
    if (gain > options.minGain && (winner === null || gain > winner.gain)) winner = { threshold, missingLeft, gain };
  }
  for (const [value, moment] of present) {
    addMoment(left, moment);
    const right = removeMoments(total, left);
    if (right.n > 0) consider(value, true, mergeMoments(left, missing), right);
    consider(value, false, left, mergeMoments(right, missing));
  }
  return winner;
}

export function featureSplits(rows, feature, parentValue, options) {
  const { present, missing } = sortColumn(rows, feature);
  // 精确累加满足结合律：先按取值压缩再扫描，与逐行扫描得到相同的候选与增益。
  // -0 规范化为 0：与 0 在排序和路由中本就等价，规范化保证阈值表示唯一。
  const entries = [];
  for (const row of present) {
    const raw = row.features[feature];
    const value = raw === 0 ? 0 : raw;
    const last = entries[entries.length - 1];
    if (last && last[0] === value) {
      pushMoment(last[1], row);
    } else {
      const moment = moments();
      pushMoment(moment, row);
      entries.push([value, moment]);
    }
  }
  const winner = scanSplits(entries, missing, parentValue, options);
  return winner && { feature, ...winner };
}
