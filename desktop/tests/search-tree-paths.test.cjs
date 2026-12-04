const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/app.js'), 'utf8');
const take = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
const search = take('function searchResults(', 'function renderSearchResultsInto(');
const treeHelpers = take('function treePath(', 'function treePathNodes(') +
  take('function flattenTree(', 'async function load(preloaded)');
const tree = [
  { id: 'root', title: 'Projects', level: 1, content: 'root', children: [
    { id: 'a', title: 'Alpha', level: 2, content: 'needle', tags: ['work'], children: [] },
    { id: 'b', title: 'Beta', level: 2, content: 'needle', children: [] },
  ] },
  { id: 'b', title: 'Duplicate', level: 1, content: 'orphan', children: [] },
];

test('search keeps preorder ties, paths, and result metadata without per-result tree walks', () => {
  const context = vm.createContext({
    state: { data: { daily: {}, tree } },
    t: key => key,
    noteTitle: title => title || 'Untitled',
    levelName: level => String(level),
    isPlainObject: value => !!value && typeof value === 'object',
  });
  vm.runInContext(treeHelpers + search + '\ntreePath = () => { throw Error("Repeated tree traversal"); };', context);
  const run = query => JSON.parse(vm.runInContext(`JSON.stringify(searchResults(${JSON.stringify(query)}))`, context));
  assert.deepEqual(run('content:needle').map(row => [row.id, row.path, row.meta]), [
    ['a', 'Projects / Alpha', '2 \u00b7 Projects / Alpha'],
    ['b', 'Projects / Beta', '2 \u00b7 Projects / Beta'],
  ]);
  assert.deepEqual(run('path:projects').map(row => row.title), ['Projects', 'Alpha', 'Beta', 'Duplicate']);
  assert.deepEqual(run('tag:work').map(row => row.id), ['a']);
  assert.deepEqual(run('title:duplicate').map(row => row.path), ['Projects / Beta']);
  assert.deepEqual(run('title:missing'), []);
});
