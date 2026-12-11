export { trainRanking } from './serve/model.js';
export { rankQuery } from './serve/rank.js';
export { evaluateRanking } from './serve/evaluate.js';
export { compareRankers } from './serve/compare.js';
export { explainCandidate } from './serve/explain.js';
export { summarizeFeatures } from './serve/importance.js';

// 分布式特征回单 + 重叠计数补标 + NDCG 可达范围 + 门槛定案评审。
export {
  ReviewSession,
  ReviewProtocolError,
  ReviewReceiptError,
  ReviewGroupBlocked,
  ReviewEnumerationLimit,
  runReview,
  evaluateReview,
  deriveGroups,
  issueStationReceipts,
  auditFeaturePrivacy,
  verifyRoutingConsistency,
  centralCompletionComparison,
  candidateKey,
} from './review/index.js';

import { ReviewSession } from './review/index.js';

/** 创建一个分布式评审会话（ReviewSession 的命名工厂）。 */
export function createReviewSession(request) {
  return new ReviewSession(request);
}
