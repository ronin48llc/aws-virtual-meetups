'use strict';

// Every file a function loads must be inside the folder that gets uploaded
// for it. Unit tests load the code from the repository, where a path outside
// that folder still works, so they can't catch this.

const fs = require('fs');
const path = require('path');

const LIB = path.join(__dirname, '../../lib');
const functions = [];
for (const file of fs.readdirSync(LIB).filter((f) => f.endsWith('.js'))) {
  const source = fs.readFileSync(path.join(LIB, file), 'utf8');
  const shared = /const lambdaCodePath = path\.join\(__dirname, '([^']+)'\)/.exec(source);
  const pattern = /handler: '([^']+)',(?:\s*\/\/[^\n]*)*\s*code: lambda\.Code\.fromAsset\((?:path\.join\(__dirname, '([^']+)'\)|(lambdaCodePath))\)/g;
  for (const [, handler, own] of source.matchAll(pattern)) {
    functions.push({ file, handler, folder: path.resolve(LIB, own || shared[1]) });
  }
}

/** Local files loaded from `entry`, directly or through another file. */
function localFiles(entry, seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const [, target] of fs.readFileSync(entry, 'utf8').matchAll(/require\('(\.{1,2}\/[^']+)'\)/g)) {
    localFiles(require.resolve(path.resolve(path.dirname(entry), target)), seen);
  }
  return seen;
}

test('finds every function in the stacks', () => {
  const declared = fs.readdirSync(LIB).filter((f) => f.endsWith('.js'))
    .reduce((n, f) => n + (fs.readFileSync(path.join(LIB, f), 'utf8').match(/new lambda\.Function\(/g) || []).length, 0);
  expect(functions).toHaveLength(declared);
});

test.each(functions.map((f) => [f.handler, f.file, f.folder]))('%s (%s) is uploaded with every file it loads', (handler, _file, folder) => {
  const entry = path.join(folder, `${handler.replace(/\.[^.]+$/, '')}.js`);
  expect(fs.existsSync(entry)).toBe(true);
  const outside = [...localFiles(entry)].filter((f) => path.relative(folder, f).startsWith('..') || !fs.existsSync(f));
  expect(outside).toEqual([]);
});
