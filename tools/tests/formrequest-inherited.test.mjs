// tools/tests/formrequest-inherited.test.mjs — the FormRequest dump must read
// `rules()` from the file that DECLARES it. A child class inherits the method,
// so ReflectionClass::getFileName() (the child file) and
// ReflectionMethod::getFileName() (the parent file) are different files.
//
// No Laravel app is needed: define('LW_METADATA_LIB') skips the CLI boot block
// at tools/formrequest-dump.php:426 and a tiny stub of
// Illuminate\Foundation\Http\FormRequest is enough for the reflection path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PHP = process.env.PHP_BIN || 'php';
const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dumpPath = join(pkgDir, 'tools', 'formrequest-dump.php');
const phpOk = spawnSync(PHP, ['-r', 'echo PHP_VERSION;'], { stdio: 'ignore' }).status === 0;
const phpSkip = phpOk ? false : `no PHP interpreter (${PHP})`;

const REQUEST_STATE_CASES = [
  {
    label: 'existing $this->user()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . $this->user()->id]];",
  },
  {
    label: '$this -> user ()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . $this -> user ()->id]];",
  },
  {
    label: "app('request')",
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . app('request')]];",
  },
  {
    label: 'app("request")',
    refuse: true,
    line: `        return ['email' => ['unique:users,email,' . app("request")]];`,
  },
  {
    label: "app('auth')",
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . app('auth')]];",
  },
  {
    label: "app('session')",
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . app('session')]];",
  },
  {
    label: 'user (',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . user ('id')]];",
  },
  {
    label: 'auth (',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . auth ('id')]];",
  },
  {
    label: 'request (',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . request ('id')]];",
  },
  {
    label: 'Auth::id()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . Auth::id()]];",
  },
  {
    label: '\\Illuminate\\Support\\Facades\\Auth::id()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . \\Illuminate\\Support\\Facades\\Auth::id()]];",
  },
  {
    label: 'Gate::allows()',
    refuse: true,
    line: "        return ['email' => Gate::allows('update') ? 'required' : 'nullable'];",
  },
  {
    label: 'session() helper',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . session('tenant')]];",
  },
  {
    label: 'Session::get()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . Session::get('tenant')]];",
  },
  {
    label: 'now()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . now()->format('Y')]];",
  },
  {
    label: 'today()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . today()->toDateString()]];",
  },
  {
    label: 'date()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . date('Y')]];",
  },
  {
    label: 'config()',
    refuse: true,
    line: "        return ['email' => ['required', config('app.locale')]];",
  },
  {
    label: 'Carbon::now()',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . \\Carbon\\Carbon::now()]];",
  },
  {
    label: 'model query User::where()',
    refuse: true,
    line: "        return ['email' => ['required', \\App\\Models\\User::where('id', 1)->exists()]];",
  },
  {
    label: 'Str::random()',
    refuse: true,
    line: "        return ['token' => ['required', \\Illuminate\\Support\\Str::random(10)]];",
  },
  {
    label: 'superglobal $_SERVER',
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . $_SERVER['HTTP_HOST']]];",
  },
  {
    label: "app('config') is also a global call",
    refuse: true,
    line: "        return ['email' => ['unique:users,email,' . app('config')]];",
  },
  {
    label: "comment mentioning Auth::id() and Gate::allows()",
    refuse: false,
    line: "        // Auth::id() and Gate::allows('update') are notes\n        return ['email' => 'required'];",
  },
  {
    label: 'fully qualified Rule::in() with literal arguments',
    refuse: false,
    line: "        return ['role' => [\\Illuminate\\Validation\\Rule::in(['admin', 'user'])]];",
  },
  {
    label: 'imported Rule::unique()->where() with literal arguments',
    refuse: false,
    import: 'use Illuminate\\Validation\\Rule;',
    line: "        return ['email' => [Rule::unique('users', 'email')->where('tenant_id', 1)]];",
  },
  {
    label: 'non-Rule stringable object constructed in rules()',
    refuse: true,
    line: "        return ['email' => [new NonRuleStringable()]];",
  },
  {
    label: 'non-Rule stringable object returned by a chained Rule-object method',
    refuse: true,
    methods: ['rules'],
    errorPattern: /^LW003 the rules use a rule object the compiled rung cannot evaluate: /,
    line: "        return ['email' => [(new RuleMethodChain())->value()]];",
  },
  {
    label: 'comment mentioning $this->user()',
    refuse: false,
    line: "        // note: $this->user() is only a comment\n        return ['email' => 'required'];",
  },
  {
    label: "comment mentioning app('request')",
    refuse: false,
    line: "        /* app('request') is only a note */\n        return ['email' => 'required'];",
  },
  {
    label: "string mentioning app('request')",
    refuse: false,
    line: `        return ['note' => "app('request') is a hint", 'email' => 'required'];`,
  },
  {
    label: 'interpolated real $this->user()',
    refuse: true,
    line: `        return ['email' => "unique:users,email,{$this->user()->id}"];`,
  },
];

for (const method of ['rules', 'messages', 'attributes']) {
  test(`formrequest dump refuses inherited ${method}() that read request state`, { skip: phpSkip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-formrequest-inherited-'));
  try {
    const stub = join(dir, 'stub.php');
    const parent = join(dir, 'parent.php');
    const child = join(dir, 'child.php');
    const driver = join(dir, 'run.php');
    const pad = Array.from({ length: 40 }, (_, i) => `    // pad ${i + 1}`).join('\n');

    writeFileSync(
      stub,
      [
        '<?php',
        'namespace LwTest {',
        '  class NonRuleStringable {',
        '    public function __toString(): string { return "required"; }',
        '  }',
        '  class RuleMethodChain {',
        '    public function passes($attribute, $value) { return true; }',
        '    public function message() { return ""; }',
        '    public function __toString(): string { return "required"; }',
        '    public function value(): NonRuleStringable { return new NonRuleStringable(); }',
        '  }',
        '}',
        'namespace Illuminate\\Foundation\\Http {',
        '  class FormRequest {',
        '    public function authorize(): bool { return true; }',
        '    public function rules(): array { return []; }',
        '    public function messages(): array { return []; }',
        '    public function attributes(): array { return []; }',
        '    public function user() { return (object) ["id" => 7]; }',
        '  }',
        '}',
        'namespace Illuminate\\Validation\\Rules {',
        '  class Unique {',
        '    public function where($column, $value) { return $this; }',
        '    public function __toString(): string { return "unique:users,email"; }',
        '  }',
        '}',
        'namespace Illuminate\\Validation {',
        '  class Rule {',
        '    public static function in(array $values): string { return "in:" . implode(",", $values); }',
        '    public static function unique(string $table, string $column = null): \\Illuminate\\Validation\\Rules\\Unique { return new \\Illuminate\\Validation\\Rules\\Unique(); }',
        '  }',
        '}',
        'namespace {',
        "  function config($key, $default = null) { return 'default'; }",
        "  function app($key = null) { return '1'; }",
        "  function user($key = null) { return '1'; }",
        "  function auth($key = null) { return '1'; }",
        "  function request($key = null) { return '1'; }",
        '}',
        '',
      ].join('\n')
    );
    // The child declares no method: its file has only a handful of lines,
    // while the parent's start line is past line 40. Reading the child file
    // with the parent's line numbers can never see the request-state idiom.
    writeFileSync(
      child,
      [
        '<?php',
        'namespace LwTest;',
        "require __DIR__ . '/parent.php';",
        'class ChildRequest extends BaseRequest {}',
        '',
      ].join('\n')
    );
    writeFileSync(
      driver,
      [
        '<?php',
        "define('LW_METADATA_LIB', true);",
        'require $argv[1];',
        'require $argv[2];',
        'require $argv[3];',
        "echo json_encode(lw_dump_formrequests(['LwTest\\\\ChildRequest']));",
        '',
      ].join('\n')
    );

    for (const { label, refuse, line, import: extraUse, errorPattern, methods } of REQUEST_STATE_CASES) {
      if (methods && !methods.includes(method)) continue;
      writeFileSync(
        parent,
        [
          '<?php',
          'namespace LwTest;',
          'use Illuminate\\Foundation\\Http\\FormRequest;',
          ...(extraUse ? [extraUse] : []),
          'class BaseRequest extends FormRequest {',
          pad,
          `    public function ${method}(): array {`,
          line,
          '    }',
          '}',
          '',
        ].join('\n')
      );
      const raw = execFileSync(PHP, [driver, stub, dumpPath, child], {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      });
      const [entry] = JSON.parse(raw);
      assert.equal(entry.fqcn, 'LwTest\\ChildRequest', label);
      if (refuse) {
        assert.match(
          entry.error ?? '',
          errorPattern ?? new RegExp('^' + method + '\\(\\) reads request state'),
          `${method}: ${label} must be refused`
        );
        assert.deepEqual(entry.rules, [], `${method}: ${label}: a refused class carries no baked rules`);
      } else {
        assert.equal(entry.error, null, `${method}: ${label} must not be refused`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  });
}
