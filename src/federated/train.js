import { trainingOptions } from '../data/options.js';
import { digest, pathKey } from './canonical.js';
import { stationContribution, mergeContributionMaps, emptyColumns, rowTreeContributions } from './aggregate.js';
import { decideNode, assembleTree } from './decide.js';
import { buildRecord } from './record.js';
import { resetScores, advanceScores, exchangeLambdas, collectMetrics, collectRanks } from './state.js';

// 协同训练主流程。协调端只接触：各站回传的聚合矩记录、查询级指标与榜位、以及最终生成的树。
// 原始特征行留在分站；同查询跨站候选的导数由分站集体内部交换分数与标注算出。
export function trainFederated(deployment, config, { fromTrees } = {}) {
  if (!deployment || !Array.isArray(deployment.stations) || !deployment.manifest) throw new TypeError('Expected a federated deployment');
  const options = trainingOptions(config);
  if (fromTrees !== undefined && (!Array.isArray(fromTrees) || fromTrees.some((tree) => typeof tree !== 'object' || tree === null))) {
    throw new RangeError('Expected prefix trees');
  }
  const prefix = fromTrees ?? [];
  if (prefix.length > options.rounds) throw new RangeError('Prefix exceeds configured rounds');
  const width = deployment.schema.length;
  resetScores(deployment);
  const trees = [];
  const rounds = [];
  const progress = [collectMetrics(deployment, options.cutoff).mean];
  // 保留已核实的轮次：沿前缀树重放分站状态，只补记指标与榜位，不重新签发记录。
  for (const tree of prefix) {
    advanceScores(deployment, tree, options.rate);
    const metrics = collectMetrics(deployment, options.cutoff);
    progress.push(metrics.mean);
    rounds.push({ round: trees.length, carried: true, records: null, treeDigest: digest(tree), metrics, ranks: collectRanks(deployment) });
    trees.push(tree);
  }
  for (let round = trees.length; round < options.rounds; round++) {
    exchangeLambdas(deployment, options.cutoff);
    const skeleton = new Map();
    const decisions = new Map();
    const perStation = new Map(deployment.stations.map((station) => [station.id, new Map()]));
    let active = [[]];
    let level = 0;
    while (active.length > 0) {
      const contributions = deployment.stations.map((station) => ({ station, nodes: stationContribution(station, skeleton, active, width) }));
      for (const { station, nodes } of contributions) {
        const accumulated = perStation.get(station.id);
        for (const [key, columns] of nodes) accumulated.set(key, columns);
      }
      const merged = mergeContributionMaps(contributions.map(({ nodes }) => nodes), width);
      const next = [];
      for (const path of active) {
        const columns = merged.get(pathKey(path)) ?? emptyColumns(width);
        const decision = decideNode(columns, options.depth - level, options);
        decisions.set(pathKey(path), decision);
        if (!decision.leaf) {
          skeleton.set(pathKey(path), decision.split);
          next.push([...path, 0], [...path, 1]);
        }
      }
      active = next;
      level++;
    }
    const tree = assembleTree(decisions);
    const records = deployment.stations.map((station) => buildRecord(deployment, station, round, perStation.get(station.id)));
    advanceScores(deployment, tree, options.rate);
    const metrics = collectMetrics(deployment, options.cutoff);
    progress.push(metrics.mean);
    rounds.push({ round, carried: false, records, treeDigest: digest(tree), metrics, ranks: collectRanks(deployment) });
    trees.push(tree);
  }
  return Object.freeze({
    schema: deployment.schema,
    trees: Object.freeze(trees),
    rate: options.rate,
    cutoff: options.cutoff,
    progress: Object.freeze(progress),
    log: { manifestDigest: deployment.manifestDigest, config: options, rounds },
  });
}

// 由分站状态重签某一轮的回传记录，用于纠正缺项或报错。trees 为实际训练生成的树，
// 重签以 trees[0..round-1] 重建分值状态，以 trees[round] 的节点结构归集矩。
export function reissueRecord(deployment, stationId, round, trees, config) {
  if (!deployment || !Array.isArray(deployment.stations)) throw new TypeError('Expected a federated deployment');
  const options = trainingOptions(config);
  if (!Array.isArray(trees) || !Number.isInteger(round) || round < 0 || round >= trees.length) throw new RangeError('Invalid round');
  const station = deployment.stations.find((candidate) => candidate.id === stationId);
  if (!station) throw new RangeError('Unknown station');
  resetScores(deployment);
  for (let index = 0; index < round; index++) advanceScores(deployment, trees[index], options.rate);
  exchangeLambdas(deployment, options.cutoff);
  return buildRecord(deployment, station, round, rowTreeContributions(station, trees[round], deployment.schema.length));
}
