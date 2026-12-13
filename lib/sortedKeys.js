'use strict';

// Object keys are strings, so direct comparison has the same order as
// default sort. Avoid sort workspace for the small objects common in JSON-LD.
module.exports = function sortedKeys(object) {
  const keys = Object.keys(object);
  if(keys.length > 8) {
    return keys.sort();
  }
  for(let i = 1; i < keys.length; ++i) {
    const key = keys[i];
    let j = i;
    while(j > 0 && keys[j - 1] > key) {
      keys[j] = keys[j - 1];
      --j;
    }
    keys[j] = key;
  }
  return keys;
};
