#!/usr/bin/env node
/**
 * Every refusal a person can meet has its translation (EP-45.12; studio-frontend.md §5.5).
 *
 * The services refuse in English sentences, and Studio translates them by their WORDING
 * (apps/studio/src/app/core/refusals.model.ts). Nothing else ties the two together: a sentence
 * reworded in a service would quietly read in English again in an Arabic or Persian Studio, and
 * every test would pass. So this reads the sentences out of the services' source and holds the
 * catalogues to them, with Studio's own matcher:
 *
 *   1. every refusal in the source is translated, or is one nobody reads in Studio (UNREAD, with
 *      the reason);
 *   2. every sentence in the catalogue is still said somewhere in the source.
 *
 *   node scripts/check-refusals.mjs            # what CI runs
 *   node scripts/check-refusals.mjs --list     # also print each refusal and how it is explained
 *
 * A failure is fixed in apps/studio/src/locales/refusals/{ar-AE,fa-IR}.json, in the same pull
 * request as the sentence.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Translator } from '../apps/studio/src/app/core/refusals.model.ts';

const CATALOGUE = 'apps/studio/src/locales/refusals/ar-AE.json';

/** Refusals no screen of Studio's can show, and why. `file` and `says` are both patterns. */
const UNREAD = [
  {
    says: /^message \$\{|(payload|Id\}|\.id\}) does not match its schema|^feed\.item\.received |^render \?|^render \$\{jobId|file of asset \$\{moved/,
    why: 'a broker consumer refuses a message: nobody waits for the answer',
  },
  {
    file: /^apps\/newsroom\/src\/(clips|events|wires)\.ts$/,
    says: /^(message|asset|the record of)/,
    why: 'the same: Newsroom’s consumers',
  },
  {
    file: /^apps\/(scheduling|notifications)\/src\/service\.ts$/,
    says: /is another channel's$|keeps changing; rundown|^asset \S+ is recorded in|^approval record for|not here yet$/,
    why: 'the same: Scheduling’s and Notifications’ consumers',
  },
  {
    file: /^apps\/bms\/src\/runtime\.ts$/,
    why: 'the workflow engine, between steps: nobody is waiting on a request',
  },
  {
    file: /^apps\/hsm\/src\/(export|playout|file)\.ts$/,
    why: 'HSM’s internal routes: a service calls them, and a person meets that service’s words',
  },
  { file: /^apps\/websocket\//, why: 'the live connection: Studio shows its own words for it' },
  {
    file: /^libs\/(service-kit\/src\/config|reference\/src\/seed)\.ts$|^apps\/iam\/src\/client-secrets\.ts$/,
    why: 'a service’s start, the reference-data CLI, a service’s own sign-in: no screen',
  },
  {
    file: /^libs\/(reference\/src\/validate|contracts\/src\/registry)\.ts$/,
    says: /^(unknown kind|unsupported type|unknown domain schema|unknown event type) "/,
    why: 'an entry the reference-data CLI refuses, and what the code itself declares wrong',
  },
  {
    file: /^(apps\/|libs\/service-)/,
    says: /^(not an internal request|no authenticated (subject|caller).*|no channel scope|missing bearer token|stale permission version; refresh your token|invalid token: [^]*|invalid refresh token|invalid client credentials|unknown user|refreshToken is required|refresh token .*|signature does not match .*|not a service principal|no live secret matches|principal is \$\{.*)$/,
    why: 'a 401: Studio signs the person in again, in its own words',
  },
];

const RAISED = new Set([
  'ValidationError',
  'Conflict',
  'NotFound',
  'Forbidden',
  'Unauthorized',
  'Unavailable',
  'TooManyRequests',
  'PayloadTooLarge',
  // Not answers to a request, but why a job, a run or an operation failed: recorded, and shown.
  'TranscodeRefusal',
  'ProbeRefusal',
  'FetchFailure',
  'DocumentError',
  'XmlDocumentError',
  'OperationRefusal',
]);
/** The helpers a validator collects its reasons with. */
const COLLECTED = /(^|\.)(problems|errors|issues)\.push$|^(add|bad|at|refuse|problem|error)$/;

/**
 * Where a service writes down why something failed, for a screen to show later (`atlasWords`): a
 * job, a run, a delivery, a sending.
 */
const RECORDS =
  /^apps\/(bms\/src\/(service|engine\/interpreter)|rim\/src\/(service|recorder-worker)|(integration|mts|mam|scheduling)\/src\/service)\.ts$/;
const RECORDED = /^(reason|why|error|lastError|detail|failure)$/;
/** Here a plain `Error` ends up recorded too. */
const FAILS = /^apps\/(mts\/src\/(service|transcoder)|bms\/src\/engine\/interpreter)\.ts$/;

/** What the schema validator (ajv) says: a workflow's draft is refused in its words. */
const AJV = [
  `must have required property 'name'`,
  'must NOT have additional properties',
  ...['fewer', 'more'].flatMap((m) =>
    ['characters', 'items'].map((of) => `must NOT have ${m} than 7 ${of}`),
  ),
  'must be equal to one of the allowed values',
  'must be equal to constant',
  'must match pattern "^[a-z]+$"',
  'must match format "date-time"',
  ...['string', 'boolean', 'integer', 'number', 'object', 'array'].map((t) => `must be ${t}`),
];

const list = process.argv.includes('--list');

const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'apps/*.ts', 'libs/*.ts'],
  { encoding: 'utf8' },
)
  .split('\n')
  .filter(
    (f) =>
      /^(apps|libs)\/[\w-]+\/src\//.test(f) &&
      !/^apps\/(studio|walking-skeleton)\//.test(f) &&
      !/\.(test|spec)\.ts$|testing|conformance|-fake\.ts$|\/generated\//.test(f),
  );

// ---------------------------------------------------------------- what the source says

/** What the holes that are handed in from elsewhere hold. */
const HANDED = {
  where: ['', 'name', 'name.', 'items[3]: '],
  what: ['rundown Evening news', 'story Evening news', 'rundown template Evening news', 'asset'],
};
/** What a hole in a message could hold: enough of each shape for the matcher to recognise it. */
function samples(expression) {
  if (Object.hasOwn(HANDED, expression)) return HANDED[expression];
  if (/\.join\(/.test(expression)) return ['one, two', 'name is required'];
  if (/^label\(/.test(expression)) return ['“Evening news”'];
  if (/\.(message|reason|problem)$|^(problem|why|said|reason|failure)$|^listed\(/.test(expression))
    return ['name is required', 'name'];
  if (/^(t|timecode)\(/.test(expression)) return ['20:00:00'];
  // A number is only ever tried as a number: as a word it would pass for a longer name.
  if (
    /version|length|bytes|count|days|seconds|frameRate|_?(MAX|MIN)_|MAX$|\b(max|min|most|over|dead|expected|index|i|n)\b/i.test(
      expression,
    )
  )
    return ['7'];
  if (/permission|^need$/i.test(expression)) return ['asset:read', 'read'];
  return ['name', '7', '20:00:00', '2026-01-02T03:04:05Z', 'Evening news', 'name is required'];
}

/**
 * The texts an expression can be, each with its unknown parts as `{ hole }` and the turn every
 * condition took — so that `1 instance … until it ends` is never read as `1 instance … until they
 * end`. Null for anything but text. `named` holds the file's constants that are text.
 */
function textsOf(node, named) {
  const either = (condition, yes, no) => {
    const turn = (list, way) =>
      list.map((t) => ({ parts: t.parts, turns: { ...t.turns, [condition.getText()]: way } }));
    return [...turn(yes, true), ...turn(no, false)];
  };
  const joined = (left, right) =>
    left.flatMap((l) =>
      right
        .filter((r) => Object.entries(r.turns).every(([c, way]) => (l.turns[c] ?? way) === way))
        .map((r) => ({ parts: [...l.parts, ...r.parts], turns: { ...l.turns, ...r.turns } })),
    );
  const fixed = (...parts) => [{ parts, turns: {} }];

  if (ts.isStringLiteralLike(node)) return fixed(node.text);
  if (ts.isParenthesizedExpression(node)) return textsOf(node.expression, named);
  if (ts.isIdentifier(node)) return named.get(node.text) ?? null;
  if (ts.isElementAccessExpression(node))
    return named.get(`${node.expression.getText()}[]`) ?? null;
  if (ts.isConditionalExpression(node)) {
    const [yes, no] = [textsOf(node.whenTrue, named), textsOf(node.whenFalse, named)];
    return yes && no ? either(node.condition, yes, no) : null;
  }
  if (ts.isBinaryExpression(node)) {
    const [left, right] = [textsOf(node.left, named), textsOf(node.right, named)];
    // `decision.reason ?? 'missing asset:read'`: what is known of it is the words written here.
    if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      return (
        right && [
          ...(left ?? fixed({ hole: node.left.getText() })),
          ...right.filter((r) => r.parts.some(Boolean)),
        ]
      );
    return node.operatorToken.kind === ts.SyntaxKind.PlusToken && left && right
      ? joined(left, right)
      : null;
  }
  if (!ts.isTemplateExpression(node)) return null;
  let texts = fixed(node.head.text);
  for (const span of node.templateSpans) {
    const hole = { hole: span.expression.getText().replace(/\s+/g, ' ') };
    texts = joined(texts, textsOf(span.expression, named) ?? fixed(hole));
    texts = joined(texts, fixed(span.literal.text));
  }
  return texts;
}

/** What a validator collects: a text, or the `message` of whatever object it is put in. */
function messagesIn(node) {
  if (ts.isObjectLiteralExpression(node))
    return node.properties.filter((p) => p.name?.getText() === 'message').map((p) => p.initializer);
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].flatMap(messagesIn);
  return [node];
}

const shown = (parts) => parts.map((p) => (typeof p === 'string' ? p : `\${${p.hole}}`)).join('');

/** Every way to fill a text's holes, a few hundred at most. */
function* filled(parts, limit = 1000) {
  const holes = parts.filter((p) => typeof p !== 'string').map((p) => samples(p.hole));
  const total = Math.min(
    limit,
    holes.reduce((n, s) => n * s.length, 1),
  );
  for (let i = 0; i < total; i++) {
    let rest = i;
    let hole = 0;
    yield parts
      .map((p) => {
        if (typeof p === 'string') return p;
        const options = holes[hole++];
        const pick = options[rest % options.length];
        rest = Math.floor(rest / options.length);
        return pick;
      })
      .join('');
  }
}

const refusals = [];
const spoken = AJV.map((text) => [text]);
for (const file of files) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const named = new Map();
  const take = (node) => {
    for (const { parts } of (node && textsOf(node, named)) ?? [])
      if (parts.some((p) => typeof p === 'string' && /[a-z]{2}/i.test(p)) && / /.test(shown(parts)))
        refusals.push({
          file,
          at: `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
          parts,
        });
  };
  const visit = (node, raises = false, answers = false) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const { initializer } = node;
      if (ts.isObjectLiteralExpression(initializer)) {
        // `WORDS[kind]`: any of the texts in it.
        const values = initializer.properties.map(
          (p) => p.initializer && textsOf(p.initializer, named),
        );
        if (values.every(Boolean)) named.set(`${node.name.text}[]`, values.flat());
      }
      const texts = textsOf(initializer, named);
      if (texts) named.set(node.name.text, texts);
    }
    if (ts.isClassDeclaration(node))
      raises = (node.heritageClauses ?? []).some((h) =>
        h.types.some((t) => RAISED.has(t.expression.getText())),
      );
    // A check that answers what is wrong, or nothing: `(value): string | undefined`.
    if (ts.isFunctionLike(node))
      answers = /^(string \| (undefined|null)|(undefined|null) \| string)$/.test(
        node.type?.getText() ?? '',
      );
    if (ts.isReturnStatement(node) && answers) take(node.expression);
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'message') take(node.initializer);
    if (RECORDS.test(file)) {
      if (ts.isPropertyAssignment(node) && RECORDED.test(node.name.getText()))
        take(node.initializer);
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        RECORDED.test(node.left.getText())
      )
        take(node.right);
      if (ts.isVariableDeclaration(node) && RECORDED.test(node.name.getText()))
        take(node.initializer);
    }
    if (ts.isNewExpression(node)) {
      const name = node.expression.getText();
      if (RAISED.has(name) || (name === 'Error' && FAILS.test(file))) take(node.arguments?.[0]);
      else if (name === 'AssetSourceError') take(node.arguments?.[1]);
      else if (name === 'AppError') take(node.arguments?.[2]);
    } else if (ts.isCallExpression(node)) {
      if (raises && node.expression.kind === ts.SyntaxKind.SuperKeyword) take(node.arguments[0]);
      if (COLLECTED.test(node.expression.getText()))
        for (const arg of node.arguments) messagesIn(arg).forEach(take);
    }
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateExpression(node) ||
      ts.isBinaryExpression(node)
    )
      spoken.push(...(textsOf(node, named) ?? []).map((t) => t.parts));
    ts.forEachChild(node, (child) => visit(child, raises, answers));
  };
  visit(source);
}

// ---------------------------------------------------------------- held against the catalogue

const catalogue = JSON.parse(readFileSync(CATALOGUE, 'utf8'));
/** Each sentence "translated" to its own number, so that what comes out says what was used. */
const keys = [...Object.keys(catalogue.rules), ...Object.keys(catalogue.sentences)];
const numbered = (entries) =>
  Object.fromEntries(
    Object.keys(entries).map((from) => [
      from,
      `#${keys.indexOf(from)}#${(from.match(/\{\w+\}/g) ?? []).join(' ')}`,
    ]),
  );
const translator = new Translator(
  {
    codes: {},
    words: {},
    rules: numbered(catalogue.rules),
    sentences: numbered(catalogue.sentences),
  },
  'en-US',
);
const used = new Set();
function explained(parts) {
  // One way to fill it is enough, unless it is said of several things that are written out.
  const every = parts.some((p) => Object.hasOwn(HANDED, p.hole ?? ''));
  let found = null;
  for (const text of filled(parts)) {
    const said = translator.say(text);
    if (said === null) continue;
    found = [...said.matchAll(/#(\d+)#/g)].map((m) => keys[Number(m[1])]);
    for (const key of found) used.add(key);
    if (!every) break;
  }
  return found;
}

const missing = new Map();
let unread = 0;
for (const r of refusals) {
  const text = shown(r.parts);
  if (UNREAD.some((u) => (!u.file || u.file.test(r.file)) && (!u.says || u.says.test(text)))) {
    unread += 1;
    continue;
  }
  const by = explained(r.parts);
  if (list) console.log(`${r.at}\t${text}\t${by ? by.join(' + ') : '-'}`);
  if (!by) missing.set(text, r.at);
}

// A sentence no refusal above uses may still be said: a reason a service records on a job, or one
// that is put together where the code cannot be followed. It is looked for among all the texts.
const longest = (key) => key.split(/\{\w+\}/).sort((a, b) => b.length - a.length)[0];
for (const parts of spoken) {
  const fixed = parts.map((p) => (typeof p === 'string' ? p : '\n')).join('');
  if (keys.some((k) => !used.has(k) && fixed.includes(longest(k).trim()))) explained(parts);
}
const silent = keys.filter((k) => !used.has(k));

for (const [text, where] of missing) console.error(`not translated  ${where}  ${text}`);
for (const key of silent) console.error(`said nowhere    ${CATALOGUE}  ${key}`);
if (missing.size + silent.length > 0) {
  console.error(
    `\nrefusals: ${missing.size} without a translation, ${silent.length} translated but no longer said.` +
      `\nAdd or remove them in apps/studio/src/locales/refusals/{ar-AE,fa-IR}.json (studio-frontend.md §5.5).`,
  );
  process.exit(1);
}
console.log(
  `refusals: ${refusals.length} in the services’ source, ${refusals.length - unread} translated by ${keys.length} sentences, ${unread} nobody reads in Studio.`,
);
