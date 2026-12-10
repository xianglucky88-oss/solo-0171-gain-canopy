import { featureSchema } from '../data/features.js';
import { trainingOptions } from '../data/options.js';
import { dataset } from '../data/dataset.js';
import { fitTrees } from '../boost/fit.js';

export function trainRanking(groups, schema, config) {
  const features = featureSchema(schema);
  const options = trainingOptions(config);
  const { trees, progress } = fitTrees(dataset(groups, features.length), options);
  return Object.freeze({ schema: features, trees: Object.freeze(trees), rate: options.rate, cutoff: options.cutoff, progress });
}
