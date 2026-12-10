import { goesLeft } from './route.js';

export function treeResponse(tree, features, path) {
  let node = tree;
  while (!Object.hasOwn(node, 'value')) {
    const left = goesLeft(node, features);
    path?.push({ feature: node.feature, threshold: node.threshold, missing: features[node.feature] === null, branch: left ? 'left' : 'right' });
    node = left ? node.left : node.right;
  }
  return node.value;
}
