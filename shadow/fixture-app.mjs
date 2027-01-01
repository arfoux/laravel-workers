#!/usr/bin/env node
// shadow/fixture-app.mjs — write the Breeze-shaped fixture app the shadow
// harness replays.
//
// WHY THIS EXISTS: `shadow/scenarios/fresh-app.mjs` walks the login flow, the
// auth-guarded dashboard and the post list/detail, and its fixtures INSERT into
// a `posts` table. `shadow/scenarios/data-parity.mjs` adds seeded DB-backed
// list/detail/empty pages. A vanilla `composer create-project laravel/laravel`
// app has none of that — one route (`/`), no `posts` table — so the release
// gate in `.github/workflows/publish.yml` could never pass: the harness would
// diff "route not found" against the compiled worker and the tag would never
// publish. This script turns a fresh skeleton into the app the scenarios need.
//
// Usage:
//   node shadow/fixture-app.mjs <app-dir>
//
// It only writes files (idempotent, overwrites). Run it AFTER
// `composer create-project` and BEFORE `php artisan migrate --force` (the
// migration it adds is what creates the `posts` table the fixtures insert into).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const appDir = process.argv[2] || process.env.LW_APP_ROOT;
if (!appDir) {
  console.error('shadow/fixture-app.mjs: pass the app directory (node shadow/fixture-app.mjs <app-dir>)');
  process.exit(2);
}
// Accept the shell's native form on each platform: a Git-Bash/MSYS `/c/Users/...`
// path is not a Windows path (resolve would make it `C:\c\Users\...`).
let arg = String(appDir);
if (process.platform === 'win32' && /^\/[a-zA-Z]\//.test(arg)) {
  arg = `${arg[1].toUpperCase()}:${arg.slice(2)}`;
}
const root = resolve(arg);
if (!existsSync(join(root, 'artisan'))) {
  console.error(`shadow/fixture-app.mjs: ${root} is not a Laravel app (no artisan)`);
  process.exit(2);
}

// The files below are the fixture app verbatim: the app the shadow harness is
// developed against (routes/web.php, the controllers, the Post model, the
// posts migration and the views).
const FILES = {
  'routes/web.php': `<?php

use App\\Http\\Controllers\\Auth\\LoginController;
use App\\Http\\Controllers\\AuthProbeController;
use App\\Http\\Controllers\\DashboardController;
use App\\Http\\Controllers\\DataParityController;
use App\\Http\\Controllers\\HookedRequestController;
use App\\Http\\Controllers\\PostController;
use Illuminate\\Support\\Facades\\Route;

Route::get('/', function () {
    return view('welcome');
});

Route::get('/posts', [PostController::class, 'index'])->name('posts.index');
Route::get('/posts/{post}', [PostController::class, 'show'])->name('posts.show');
// The API surface: a resource that NESTS other resources (the encoder path),
// and json_encode() of a resource (no ResourceResponse wrapper).
Route::get('/posts/{post}/resource', [PostController::class, 'resource'])->name('posts.resource');
Route::get('/posts/{post}/json', [PostController::class, 'json'])->name('posts.json');

// The data-rendering parity pages (shadow/scenarios/data-parity.mjs): a
// seeded list paginated with a deterministic order, an empty result list,
// and a detail page with escaped values, dates and null-vs-empty fields.
Route::get('/data-parity/posts', [DataParityController::class, 'index'])->name('data-parity.index');
Route::get('/data-parity/posts/{post}', [DataParityController::class, 'show'])->name('data-parity.show');
Route::get('/data-parity/empty', [DataParityController::class, 'empty'])->name('data-parity.empty');

Route::get('/login', [LoginController::class, 'create'])->name('login');
Route::post('/login', [LoginController::class, 'store'])->middleware(['guest', 'throttle:5,1']);
Route::post('/logout', [LoginController::class, 'destroy'])->middleware('auth')->name('logout');

Route::get('/dashboard', [DashboardController::class, 'index'])->middleware('auth')->name('dashboard');

// The Blade auth directives in a view: @auth/@guest and auth()->check()/
// auth()->user()->name must match Laravel for both a guest and a logged-in
// user (shadow/scenarios/fresh-app.mjs replays both). A controller route,
// not a closure: the build compiles it per request instead of snapshotting a
// guest-only page.
Route::get('/auth-probe', [AuthProbeController::class, 'show'])->name('auth.probe');

// The FormRequest lifecycle: prepareForValidation -> authorize -> the validator
// over validationData() -> withValidator -> after -> the rules ->
// passedValidation. The release fixture carries a hooked request because a P1
// regression of that lifecycle (the hooks never ran) slipped past a fixture
// whose only validation-shaped code was $request->validate([...]) - a plain
// Request method, not the trait the lifecycle lives in.
Route::post('/hooked-request-demo', [HookedRequestController::class, 'store']);
`,

  'app/Http/Controllers/Auth/LoginController.php': `<?php

namespace App\\Http\\Controllers\\Auth;

use App\\Http\\Controllers\\Controller;
use Illuminate\\Http\\Request;
use Illuminate\\Support\\Facades\\Auth;
use Illuminate\\Validation\\ValidationException;

class LoginController extends Controller
{
    public function create()
    {
        return view('auth.login');
    }

    public function store(Request $request)
    {
        $credentials = $request->validate([
            'email' => ['required', 'string', 'email'],
            'password' => ['required', 'string'],
        ]);

        if (! Auth::attempt($credentials, $request->boolean('remember'))) {
            throw ValidationException::withMessages([
                'email' => 'These credentials do not match our records.',
            ]);
        }

        $request->session()->regenerate();

        return redirect()->intended('/dashboard');
    }

    public function destroy(Request $request)
    {
        Auth::logout();
        $request->session()->invalidate();
        $request->session()->regenerateToken();

        return redirect('/');
    }
}
`,

  'app/Http/Controllers/AuthProbeController.php': `<?php

namespace App\\Http\\Controllers;

class AuthProbeController extends Controller
{
    public function show()
    {
        return view('auth-probe');
    }
}
`,

  'app/Http/Controllers/DashboardController.php': `<?php

namespace App\\Http\\Controllers;

use Illuminate\\Support\\Facades\\Auth;

class DashboardController extends Controller
{
    public function index()
    {
        return response()->json(['user' => Auth::id()]);
    }
}
`,

  'app/Http/Controllers/PostController.php': `<?php

namespace App\\Http\\Controllers;

use App\\Http\\Resources\\PostResource;
use App\\Http\\Resources\\SlimPostResource;
use App\\Models\\Post;

class PostController extends Controller
{
    public function index()
    {
        $posts = Post::where('published', true)->orderByDesc('created_at')->get();

        return view('posts.index', compact('posts'));
    }

    public function show(string $id)
    {
        $post = Post::findOrFail($id);

        return view('posts.show', ['post' => $post]);
    }
    public function resource(string $id)
    {
        $post = Post::findOrFail($id);
        return new PostResource($post);
    }
    public function json(string $id)
    {
        $post = Post::findOrFail($id);
        return response()->json(new SlimPostResource($post));
    }
}
`,

  'app/Http/Controllers/DataParityController.php': `<?php

namespace App\\Http\\Controllers;

use App\\Models\\Post;

class DataParityController extends Controller
{
    public function index()
    {
        $posts = Post::where('published', true)
            ->orderByDesc('created_at')
            ->orderBy('id')
            ->paginate(2);

        return view('data-parity.index', ['posts' => $posts]);
    }

    public function show(string $id)
    {
        $post = Post::findOrFail($id);

        return view('data-parity.show', ['post' => $post]);
    }

    public function empty()
    {
        $posts = Post::where('published', true)
            ->where('title', 'no such post')
            ->orderBy('id')
            ->get();

        return view('data-parity.empty', ['posts' => $posts]);
    }
}
`,

  'app/Http/Requests/HookedPostRequest.php': `<?php

namespace App\\Http\\Requests;

use Illuminate\\Contracts\\Validation\\Validator;
use Illuminate\\Foundation\\Http\\FormRequest;
use Illuminate\\Support\\Str;

class HookedPostRequest extends FormRequest
{
    // authorize() returning false is Laravel's 403 (failedAuthorization), NOT a
    // skipped route and NOT a 422.
    public function authorize(): bool
    {
        return $this->input('deny') !== 'yes';
    }

    // The first hook: it runs BEFORE the rules, so the merged value is part of
    // the data the rules (and validated()) see.
    protected function prepareForValidation(): void
    {
        $this->merge(['slug' => Str::slug((string) $this->input('title'))]);
    }

    public function rules(): array
    {
        return [
            'title' => ['required', 'string', 'max:40'],
        ];
    }

    // withValidator($validator) registers an after() callback on the validator:
    // it runs once the rules have passed and the message it adds is the 422 body.
    // BOTH parameters are left UNTYPED - the shape Laravel's own form-request
    // stub writes and the shape a hand-written override takes when it drops the
    // base's type hint. The compiler seeds the hook parameter and the first
    // untyped callback parameter from Laravel's own signatures (Validator
    // $validator on the hook, call_user_func($callback, $this) on after()),
    // so this form compiles (audit #891) - and the release gate proves it,
    // because this file is what shadow/fixture-app.mjs scaffolds.
    public function withValidator($validator): void
    {
        $validator->after(function ($validator) {
            if ($this->input('flag') === 'with-validator') {
                $validator->errors()->add('flag', 'withValidator refused the flag');
            }
        });
    }

    // after() RETURNS the callbacks Laravel registers on the validator.
    public function after(): callable
    {
        return function (Validator $validator) {
            if ($this->input('flag') === 'after') {
                $validator->errors()->add('flag', 'after refused the flag');
            }
        };
    }

    // The last hook: it runs after the rules passed. The merge() lands in the
    // request's INPUT source, so the controller (and the JSON answer) sees it.
    public function passedValidation(): void
    {
        $this->merge(['passed' => 'ran']);
    }
}
`,

  'app/Http/Controllers/HookedRequestController.php': `<?php

namespace App\\Http\\Controllers;

use App\\Http\\Requests\\HookedPostRequest;

class HookedRequestController extends Controller
{
    public function store(HookedPostRequest $request)
    {
        return response()->json([
            'title' => $request->input('title'),
            // Merged by prepareForValidation() - NULL if the hook never ran.
            'slug' => $request->input('slug'),
            // Merged by passedValidation() - NULL if the hook never ran.
            'passed' => $request->input('passed'),
        ]);
    }
}
`,

  'app/Http/Resources/PostResource.php': `<?php
namespace App\\Http\\Resources;
use Illuminate\\Http\\Request;
use Illuminate\\Http\\Resources\\Json\\JsonResource;
class PostResource extends JsonResource
{
    public function toArray(Request $request)
    {
        return [
            'id' => $this->id,
            'title' => $this->title,
            'path' => $request->path(),
            'nested' => new SlimPostResource($this->resource),
            'items' => [new SlimPostResource($this->resource), new SlimPostResource($this->resource)],
            'query' => $request->query('probe'),
        ];
    }
}
`,
  'app/Http/Resources/SlimPostResource.php': `<?php
namespace App\\Http\\Resources;
use Illuminate\\Http\\Request;
use Illuminate\\Http\\Resources\\Json\\JsonResource;
class SlimPostResource extends JsonResource
{
    public function toArray(Request $request)
    {
        return ['id' => $this->id, 'probe' => $request->query('probe')];
    }
}
`,
  'app/Models/Post.php': `<?php

namespace App\\Models;

use Illuminate\\Database\\Eloquent\\Model;

class Post extends Model
{
    protected $fillable = ['title', 'body', 'excerpt', 'published'];

    protected $casts = [
        'published' => 'bool',
        'published_at' => 'datetime',
    ];
}
`,

  'database/migrations/2026_10_18_000001_create_posts_table.php': `<?php

use Illuminate\\Database\\Migrations\\Migration;
use Illuminate\\Database\\Schema\\Blueprint;
use Illuminate\\Support\\Facades\\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('posts', function (Blueprint $table) {
            $table->id();
            $table->string('title');
            $table->text('body');
            $table->boolean('published')->default(false);
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('posts');
    }
};
`,

  'database/migrations/2026_10_18_000002_add_data_parity_columns_to_posts_table.php': `<?php

use Illuminate\\Database\\Migrations\\Migration;
use Illuminate\\Database\\Schema\\Blueprint;
use Illuminate\\Support\\Facades\\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('posts', function (Blueprint $table) {
            $table->text('excerpt')->nullable();
            $table->timestamp('published_at')->nullable();
        });
    }

    public function down(): void
    {
        Schema::table('posts', function (Blueprint $table) {
            $table->dropColumn(['excerpt', 'published_at']);
        });
    }
};
`,

  'resources/views/auth-probe.blade.php': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Auth probe</title></head>
<body>
    <div id="auth">@auth AUTH:{{ auth()->user()->name }} @else GUEST @endauth</div>
    <div id="guest">@guest GUEST-ONLY @else LOGGED @endguest</div>
    <div id="check">{{ auth()->check() ? 'yes' : 'no' }}</div>
</body>
</html>
`,

  'resources/views/auth/login.blade.php': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Log in</title></head>
<body>
<form method="POST" action="/login">
    <input type="email" name="email" value="">
    <input type="password" name="password">
    <button type="submit">Log in</button>
</form>
</body>
</html>
`,

  'resources/views/posts/index.blade.php': `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>Posts</title>
</head>
<body>
    <h1>Posts</h1>
    <ul>
        @foreach ($posts as $post)
            <li><a href="/posts/{{ $post->id }}">{{ $post->title }}</a></li>
        @endforeach
    </ul>
</body>
</html>
`,

  'resources/views/posts/show.blade.php': `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>{{ $post->title }}</title>
</head>
<body>
    <h1>{{ $post->title }}</h1>
    <div>{{ $post->body }}</div>
</body>
</html>
`,

  'resources/views/data-parity/index.blade.php': `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>Data parity — paginated posts</title>
</head>
<body>
    <h1>Data parity — paginated posts</h1>
    <p id="meta">page={{ $posts->currentPage() }} last={{ $posts->lastPage() }} total={{ $posts->total() }} per={{ $posts->perPage() }} first={{ $posts->firstItem() ?? 0 }} lastItem={{ $posts->lastItem() ?? 0 }}</p>
    <p id="nav">prev={{ $posts->previousPageUrl() ?? 'none' }} next={{ $posts->nextPageUrl() ?? 'none' }} hasPages={{ $posts->hasPages() ? 'yes' : 'no' }}</p>
    <ul id="rows">
        @foreach ($posts as $post)
            <li id="post-{{ $post->id }}">
                <span class="id">{{ $post->id }}</span>
                <span class="title">{{ $post->title }}</span>
                <span class="published">{{ $post->published ? 'published' : 'draft' }}</span>
                <span class="created">{{ $post->created_at->format('Y-m-d H:i:s') }}</span>
            </li>
        @endforeach
    </ul>
</body>
</html>
`,

  'resources/views/data-parity/show.blade.php': `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>{{ $post->title }} — Data parity detail</title>
</head>
<body>
    <h1>{{ $post->title }}</h1>
    <dl>
        <dt>id</dt>
        <dd class="id">{{ $post->id }}</dd>
        <dt>body</dt>
        <dd class="body">{{ $post->body }}</dd>
        <dt>excerpt</dt>
        <dd class="excerpt">
            @if ($post->excerpt === null)
                <span class="excerpt-null">NULL</span>
            @else
                @if ($post->excerpt === '')
                    <span class="excerpt-empty">EMPTY</span>
                @else
                    <span class="excerpt-value">{{ $post->excerpt }}</span>
                @endif
            @endif
        </dd>
        <dt>published</dt>
        <dd class="published">{{ $post->published ? 'published' : 'draft' }}</dd>
        <dt>published_at</dt>
        <dd class="published-at">
            @if ($post->published_at === null)
                <span class="published-at-null">NULL</span>
            @else
                <span class="published-at-value">{{ $post->published_at->format('Y-m-d H:i:s') }}</span>
            @endif
        </dd>
        <dt>created_at</dt>
        <dd class="created-at">{{ $post->created_at->format('Y-m-d H:i:s') }}</dd>
        <dt>updated_at</dt>
        <dd class="updated-at">{{ $post->updated_at->format('Y-m-d H:i:s') }}</dd>
    </dl>
</body>
</html>
`,

  'resources/views/data-parity/empty.blade.php': `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>Data parity — empty list</title>
</head>
<body>
    <h1>Data parity — empty list</h1>
    <p id="count">rows={{ count($posts) }}</p>
    @if (count($posts) === 0)
        <p id="empty">No published posts matched.</p>
    @else
        <ul id="rows">
            @foreach ($posts as $post)
                <li id="post-{{ $post->id }}">{{ $post->title }}</li>
            @endforeach
        </ul>
    @endif
</body>
</html>
`,

  // The skeleton's welcome view needs Vite (`@vite(...)` throws without a built
  // manifest), and the shadow step runs no `npm run build`. The fixture app
  // ships a view with no asset dependency instead.
  'resources/views/welcome.blade.php': `<!DOCTYPE html>
<html>
<head><title>{{ config('app.name', 'Laravel') }}</title></head>
<body><h1>{{ $pageTitle ?? 'Welcome' }}</h1></body>
</html>
`,
};

for (const [rel, body] of Object.entries(FILES)) {
  const file = join(root, rel);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body, 'utf8');
  } catch (e) {
    // #393: a write failure used to surface as a raw Node stack from inside the
    // fixture generator; say which file could not be written.
    console.error(`shadow/fixture-app.mjs: cannot write ${file}: ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
}
console.log(`shadow/fixture-app.mjs: wrote ${Object.keys(FILES).length} files into ${root}`);
