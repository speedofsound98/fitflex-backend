// ESLint flat config — Node (CommonJS) backend.
const js = require('@eslint/js');
const globals = require('globals');
const security = require('eslint-plugin-security');

// SQL must be a fixed string with $n placeholders. Interpolating into the SQL
// text of query()/pool.query()/client.query() is how injection gets in, so ban
// it outright. The one exception (running.js' allow-listed column builders) is
// marked inline with an eslint-disable-next-line comment and a reason.
const NO_SQL_INTERPOLATION = [
  'error',
  {
    selector: "CallExpression[callee.name='query'] > TemplateLiteral.arguments:first-child[expressions.length>0]",
    message: 'No ${} inside query() SQL: pass values as $n parameters. Column names must come from a fixed allow-list (then disable with a reason).',
  },
  {
    selector: "CallExpression[callee.property.name='query'] > TemplateLiteral.arguments:first-child[expressions.length>0]",
    message: 'No ${} inside .query() SQL: pass values as $n parameters.',
  },
  {
    selector: "CallExpression[callee.name='query'] > BinaryExpression.arguments:first-child[operator='+']",
    message: 'No string concatenation in query() SQL: pass values as $n parameters.',
  },
  {
    selector: "CallExpression[callee.property.name='query'] > BinaryExpression.arguments:first-child[operator='+']",
    message: 'No string concatenation in .query() SQL: pass values as $n parameters.',
  },
];

module.exports = [
  // .semgrep/ holds rule-test fixtures with deliberately bad code.
  { ignores: ['node_modules/', 'uploads/', '.semgrep/'] },
  js.configs.recommended,
  security.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
      'prefer-const': 'error',
      // Flags every obj[key] access — far too noisy to be useful here.
      'security/detect-object-injection': 'off',
    },
  },
  // New code: running feature (A1) and Garmin (A2). server.js predates the rule
  // and has 6 allow-listed SET builders (lines ~798, 989, 1104, 1700, 2076, 2400);
  // add it here once those carry disable comments.
  {
    files: ['running.js', 'training-plan.js', 'together.js', 'running-wrapped.js', 'garmin/**/*.js'],
    rules: { 'no-restricted-syntax': NO_SQL_INTERPOLATION },
  },
];
