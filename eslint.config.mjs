// @ts-check
import js from '@eslint/js';
import angular from 'angular-eslint';
import tseslint from 'typescript-eslint';

/** The services ported to NestJS (ADR-0014, #736). */
const NEST_SERVICES = [
  'logging',
  'notifications',
  'mts',
  'scheduling',
  'rim',
  'bms',
  'integration',
  'iam',
  'mam',
  'hsm',
  'newsroom',
];

export default tseslint.config(
  {
    // reference/ is the frozen, already-validated reference implementation (84 tests).
    // It is lifted into libs/ package by package (EP-02.1, EP-03.1, ...), and linted then.
    // `**/dist/**`, not `dist/**`: Studio is the first project that emits, and its build output
    // lands in apps/studio/dist rather than at the workspace root.
    ignores: ['node_modules/**', '**/dist/**', '.nx/**', 'reference/**', 'coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: { ecmaVersion: 2023, sourceType: 'module' },
    },
    rules: {
      // Unused vars are errors, but an underscore prefix is the documented escape hatch.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // Every service boundary is a published contract - explicit types on exports keep
      // the generated API surface honest (docs/roadmap/16-system-implementation-plan.md).
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // `any` erases the shared-types force-multiplier that the whole stack decision rests on.
      '@typescript-eslint/no-explicit-any': 'error',
      // Node's native TypeScript support is STRIP-ONLY: it erases types and refuses syntax that
      // emits code. A constructor parameter property emits an assignment, so one of them anywhere
      // in a service's import graph breaks `node src/main.ts` — which is how the containers run,
      // with no transform and no build step (infra/docker/Dockerfile). Assign in the body instead.
      '@typescript-eslint/parameter-properties': ['error', { prefer: 'class-property' }],
    },
  },
  {
    // The NestJS services (ADR-0014) are COMPILED: SWC for the image, @swc-node/register for the
    // tests. Strip-only rules do not bind their own code, so a constructor parameter property,
    // Nest's injection idiom, is allowed here. It stays an error in every library and in the two
    // edges, which still run as source. The parser options tell consistent-type-imports that a
    // class named only in a constructor's parameter types is a RUNTIME reference (the decorator
    // metadata reads it), so it does not ask for `import type`, which would leave the dependency
    // undefined at startup. Add a service here in the PR that ports it.
    files: [
      ...NEST_SERVICES.map((s) => `apps/${s}/{src,test}/**/*.ts`),
      'libs/service-nest/test/**/*.ts',
    ],
    languageOptions: {
      parserOptions: { emitDecoratorMetadata: true, experimentalDecorators: true },
    },
    rules: {
      '@typescript-eslint/parameter-properties': 'off',
    },
  },
  {
    // Studio (Angular 22). Its components carry INLINE templates, so `processInlineTemplates`
    // extracts each `template:` into a virtual `.html` file the template rules below then lint —
    // without it the template half of this block would see nothing and pass.
    files: ['apps/studio/src/**/*.ts'],
    extends: [...angular.configs.tsRecommended],
    processor: angular.processInlineTemplates,
    rules: {
      // The selector prefix is `atlas` (angular.json), elements kebab-case, attributes camelCase.
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: 'atlas', style: 'kebab-case' },
      ],
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: 'atlas', style: 'camelCase' },
      ],
      // The house style: OnPush everywhere (signals + zoneless), `inject()` not constructor DI.
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      '@angular-eslint/prefer-inject': 'error',
    },
  },
  {
    files: ['apps/studio/src/**/*.html'],
    extends: [...angular.configs.templateRecommended, ...angular.configs.templateAccessibility],
    rules: {},
  },
  {
    // Tests may be looser: fixtures and deliberate bad input are normal here.
    // `*.spec.ts` too: Angular's test runner uses that suffix, so Studio's tests are here as well.
    files: ['**/test/**/*.ts', '**/*.test.ts', '**/*.spec.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    // Node's own globals the scripts use. `fetch`/`AbortSignal`/`setTimeout`: the restore drill
    // drives a workflow instance through the gateway (EP-22.3).
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        AbortSignal: 'readonly',
        setTimeout: 'readonly',
      },
    },
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // Spike harnesses have top-level `.mjs` entrypoints (ffmpeg driver, static server) run with
    // `node`, so they use Node's globals like scripts/ do. Spikes have no `test` target (they need
    // real servers) but lint and typecheck still apply — see spikes/README.md.
    files: ['spikes/**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
      },
    },
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
);
