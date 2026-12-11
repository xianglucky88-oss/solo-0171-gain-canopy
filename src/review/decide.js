// 门槛定案、见证生成与单项补证探针。
//
// 定案规则（调用方门槛 threshold，按整批新旧差 Δ = 各有效查询 (NDCG_new-NDCG_old)
// 的既有平均口径）：
//   Δ >= threshold 的合法补全判 pass（达到门槛等同达标）；
//   Δ < threshold 判 fail；补全后整批无有效指标判 invalid，
//   invalid 既不能支持达标也不能支持不达标。
// 只有全部合法补全同属一个决定性类别（全 pass 或全 fail）才定案；
// 否则未决，并给出可核对的相反判定见证 / 无有效指标见证，
// 以及“单独查哪一项标签或计数、哪种回报值可能定案”的探针。

import {
  analyzeCompletions,
  buildConstraintProblem,
  witnessToJSON,
} from './labels.js';
import { candidateKey } from './protocol.js';

/** 由分析结果生成门槛裁决（纯数据，可 JSON 序列化）。 */
export function decideAnalysis(analysis, threshold = analysis.threshold) {
  if (!analysis.ready) {
    return { mode: 'features-pending', finalized: false, verdict: 'waiting-features', reason: '部分查询双榜尚未确定' };
  }
  if (threshold === undefined || threshold === null) {
    return {
      mode: 'range',
      finalized: false,
      verdict: 'range',
      threshold: null,
      reason: '未提供调用方门槛，交付整批新旧差可达范围',
      deltaRange: analysis.deltaMin === null ? null : { min: analysis.deltaMin, max: analysis.deltaMax },
    };
  }

  const { classCounts } = analysis;
  const total = analysis.completionCount;
  if (total === 0) {
    return { mode: 'threshold', finalized: false, verdict: 'inconsistent-evidence', threshold, reason: '当前证据下没有合法补全（冲突应已隔离）' };
  }

  const passWitness = witnessToJSON(analysis.witnesses.pass);
  const failWitness = witnessToJSON(analysis.witnesses.fail);
  const invalidWitness = witnessToJSON(analysis.witnesses.invalid);
  const minWitness = witnessToJSON(analysis.witnesses.min);
  const maxWitness = witnessToJSON(analysis.witnesses.max);

  const base = {
    mode: 'threshold',
    threshold,
    completionCount: total,
    classCounts: { ...classCounts },
    deltaRange: { min: analysis.deltaMin, max: analysis.deltaMax },
    extremeWitnesses: { min: minWitness, max: maxWitness },
    classWitnesses: { pass: passWitness, fail: failWitness, invalid: invalidWitness },
  };

  if (classCounts.pass === total) {
    return { ...base, finalized: true, verdict: 'pass', finalClass: 'pass', reason: '全部合法补全均达到门槛' };
  }
  if (classCounts.fail === total) {
    return { ...base, finalized: true, verdict: 'fail', finalClass: 'fail', reason: '全部合法补全均低于门槛' };
  }

  // 未决：组装可核对见证。
  const witnesses = {};
  if (classCounts.pass > 0 && classCounts.fail > 0) {
    // 两端极值补全即互为相反判定；再显式给出失败类见证作为“相反判定见证”。
    witnesses.oppositeDecision = {
      kind: 'opposite-decision',
      demonstrates: 'fail',
      witness: failWitness,
      check: '将 witness.labels 代入同一 cutoff 与两套已确定榜单，重算 Δ 必得 witness.delta 且 Δ < threshold',
    };
    witnesses.sameDirectionCounterpart = { kind: 'pass', witness: passWitness };
  }
  if (classCounts.invalid > 0) {
    witnesses.noValidMetric = {
      kind: 'no-valid-metric',
      witness: invalidWitness,
      check: '该合法补全下所有查询理想增益为零，按既有跳过语义整批 NDCG 为空，不能支持达标或不达标',
    };
  }
  const reasons = [];
  if (classCounts.pass > 0 && classCounts.fail > 0) reasons.push('合法补全同时包含达标与不达标');
  if (classCounts.invalid > 0) reasons.push('存在整批无有效指标的合法补全');
  return { ...base, finalized: false, verdict: 'undecided', reasons, witnesses };
}

/** 在追加一条临时一元/计数约束后，快速统计类别分布与 Δ 区间。 */
function classifyWithExtra(request, evidence, rankings, scopeQueryIds, threshold, extra) {
  const evidence2 = {
    feature: evidence.feature,
    labels: new Map(evidence.labels),
    counts: [...evidence.counts],
  };
  if (extra.kind === 'label') {
    evidence2.labels.set(extra.key, { label: extra.label, source: 'probe', receiptId: extra.receiptId });
  } else {
    evidence2.counts.push(extra.constraint);
  }
  const analysis = analyzeCompletions(request, evidence2, rankings, {
    scopeQueryIds,
    cutoff: request.cutoff,
    threshold,
    maxCompletions: 200000,
  });
  if (!analysis.ready || analysis.completionCount === 0) {
    return { feasible: false, analysis: null };
  }
  const d = decideAnalysis(analysis, threshold);
  return {
    feasible: true,
    analysis,
    verdict: d.verdict,
    finalized: d.finalized,
    finalClass: d.finalClass ?? null,
    deltaMin: analysis.deltaMin,
    deltaMax: analysis.deltaMax,
    classCounts: analysis.classCounts,
  };
}

/**
 * 搜索“单独补一项证据即可使全部合法补全同属一类”的探针。
 * 覆盖：每个未固定候选的两种二值回报；每个未应答的声明计数项的各可行 k；
 * 以及（无声明计数计划时）每个查询的候选正标数自动计数项。
 */
export function findDecisiveProbes({
  request,
  evidence,
  rankings,
  scopeQueryIds = null,
  threshold = request.threshold,
}) {
  if (threshold === undefined || threshold === null) {
    return { labelProbes: [], countProbes: [], decisive: [], note: '未设门槛时不产生定案探针' };
  }
  const scope = scopeQueryIds ? new Set(scopeQueryIds) : null;
  const scopedQueries = request.queries.filter((q) => !scope || scope.has(q.id));
  const problem = buildConstraintProblem(
    { ...request, queries: scopedQueries },
    evidence,
    scopeQueryIds,
  );

  const labelProbes = [];
  for (const { key, queryId, candidateId } of problem.keys) {
    if (problem.fixed.has(key)) continue;
    for (const value of [0, 1]) {
      const receiptId = `probe-label:${key}:${value}`;
      const r = classifyWithExtra(
        request, evidence, rankings, scopeQueryIds, threshold,
        { kind: 'label', key, label: value, receiptId },
      );
      if (r.feasible && r.finalized && (r.finalClass === 'pass' || r.finalClass === 'fail')) {
        labelProbes.push({
          kind: 'label',
          queryId,
          candidateId,
          returnValue: value,
          receipt: { type: 'label', receiptId: `label:${queryId}:${candidateId}:probe-${value}`, source: 'label-station', queryId, candidateId, label: value },
          wouldFinalize: r.finalClass,
          deltaRange: { min: r.deltaMin, max: r.deltaMax },
          completionCount: r.analysis.completionCount,
        });
      }
    }
  }

  const countProbes = [];
  const answeredRequestIds = new Set(
    (evidence.counts ?? []).map((c) => c.requestId).filter(Boolean),
  );
  const slots = [];
  for (const slot of request.countRequests ?? []) {
    if (answeredRequestIds.has(slot.id)) continue;
    if (scope && !slot.coverage.some((ref) => scope.has(ref.queryId))) continue;
    slots.push({ origin: 'declared', ...slot });
  }
  if ((request.countRequests ?? []).length === 0) {
    for (const q of scopedQueries) {
      slots.push({
        origin: 'auto-query',
        id: `count:query:${q.id}`,
        source: 'count-station',
        coverage: q.items.map((item) => ({ queryId: q.id, candidateId: item.id })),
      });
    }
  }

  for (const slot of slots) {
    const coverageKeys = slot.coverage.map((ref) => candidateKey(ref));
    for (let k = 0; k <= slot.coverage.length; k += 1) {
      const receiptId = `probe-count:${slot.id}:${k}`;
      const constraint = {
        receiptId,
        source: slot.source,
        requestId: slot.origin === 'declared' ? slot.id : null,
        coverage: slot.coverage,
        coverageKeys,
        count: k,
      };
      const r = classifyWithExtra(
        request, evidence, rankings, scopeQueryIds, threshold,
        { kind: 'count', constraint },
      );
      if (r.feasible && r.finalized && (r.finalClass === 'pass' || r.finalClass === 'fail')) {
        countProbes.push({
          kind: 'count',
          origin: slot.origin,
          requestId: slot.origin === 'declared' ? slot.id : null,
          countQueryId: slot.id,
          source: slot.source,
          coverage: slot.coverage,
          returnValue: k,
          receipt: { type: 'count', receiptId: `count:${slot.id}:k${k}`, source: slot.source, count: k, coverage: slot.coverage, requestId: slot.origin === 'declared' ? slot.id : undefined },
          wouldFinalize: r.finalClass,
          deltaRange: { min: r.deltaMin, max: r.deltaMax },
          completionCount: r.analysis.completionCount,
        });
      }
    }
  }

  const decisive = [
    ...labelProbes.map((p) => ({ ...p, probeType: 'single-label' })),
    ...countProbes.map((p) => ({ ...p, probeType: 'single-count' })),
  ];
  return { labelProbes, countProbes, decisive, noSingleItemProbe: decisive.length === 0 };
}

/** 生成给评审方看的中文行动建议（与结构化探针同源）。 */
export function buildAdvice(decision, probes) {
  const advice = [];
  if (decision.verdict === 'pass') {
    advice.push(`全部 ${decision.completionCount} 个合法补全的整批新旧差均 ≥ 门槛 ${decision.threshold}，定案达标。`);
    return advice;
  }
  if (decision.verdict === 'fail') {
    advice.push(`全部 ${decision.completionCount} 个合法补全的整批新旧差均 < 门槛 ${decision.threshold}，定案不达标。`);
    return advice;
  }
  if (decision.verdict === 'range') {
    advice.push(`当前证据下整批新旧差可达范围为 [${decision.deltaRange.min}, ${decision.deltaRange.max}]；设置调用方门槛后可按全部合法补全同属一类的规则定案。`);
  }
  const ow = decision.witnesses?.oppositeDecision;
  if (ow) {
    advice.push(`存在可核对的相反判定见证：按见证补全重算 Δ=${ow.witness.delta}，与门槛 ${decision.threshold} 比较可得 ${ow.demonstrates}；见证标签见 witnesses.oppositeDecision.witness.labels。`);
  }
  const nv = decision.witnesses?.noValidMetric;
  if (nv) {
    advice.push('存在完整补标后整批无有效指标的合法见证（所有查询理想增益为零，NDCG 为空）；该可能性单列，不能支持达标或不达标。');
  }
  const top = probes?.decisive?.[0];
  if (top) {
    if (top.kind === 'label') {
      advice.push(`单项补证可定案：向标注站单独查询候选 ${top.queryId}/${top.candidateId} 的二值标签，回报 ${top.returnValue} 后全部合法补全同属“${top.wouldFinalize === 'pass' ? '达标' : '不达标'}”（Δ 范围 [${top.deltaRange.min}, ${top.deltaRange.max}]）。`);
    } else {
      const cover = top.coverage.map((r) => `${r.queryId}/${r.candidateId}`).join(', ');
      advice.push(`单项计数回单可定案：向 ${top.source} 单独查询计数项 ${top.countQueryId}（覆盖 {${cover}}），回报 count=${top.returnValue} 后全部合法补全同属“${top.wouldFinalize === 'pass' ? '达标' : '不达标'}”（Δ 范围 [${top.deltaRange.min}, ${top.deltaRange.max}]）。`);
    }
  } else if (decision.verdict === 'undecided') {
    advice.push('当前没有任何单项标签或计数回报能使全部合法补全同属一类；需要补充多项证据或缩小评审组。');
  }
  return advice;
}
