<?php

// Dump Eloquent model metadata for the edge build — build time only.
// Usage: php tools/model-dump.php [--recursive] "App\Models\Post" ["App\Models\User" ...]
// Output (stdout): JSON array of
//   {fqcn, model, table, primaryKey, fillable, casts, timestamps, softDeletes,
//    hidden, visible, appends, unsupportedCasts, error}
// `model` is false and `error` explains why when the class is not a usable model.
//
// --recursive follows the DECLARED relations (`$post->comments`) transitively, so
// the build can send one request for the whole model closure instead of one boot
// per relation depth.
//
// The app is booted through the same HTTP-kernel path as tools/prerender.php so the
// container/config (DB, casts, global scopes) is exactly what a real request sees.

if (!defined('LW_METADATA_LIB')) {
    require_once __DIR__ . '/_root.php';
}

/** Relation factories whose source chain may be inspected for static literals. */
function lw_relation_factory_names(): array
{
    return [
        'hasmany', 'hasone', 'belongsto', 'belongstomany',
        'hasonethrough', 'hasmanythrough', 'morphto', 'morphmany',
        'morphone', 'morphtomany', 'morphedbymany',
    ];
}

function lw_relation_query_method_kind(string $lower): ?string
{
    static $map = [
        'where' => 'where', 'orwhere' => 'where',
        'wherenull' => 'wherenull', 'orwherenull' => 'wherenull',
        'wherenotnull' => 'wherenotnull', 'orwherenotnull' => 'wherenotnull',
        'wherein' => 'wherein', 'orwherein' => 'wherein',
        'wherenotin' => 'wherenotin', 'orwherenotin' => 'wherenotin',
        'orderby' => 'orderby', 'orderbydesc' => 'orderbydesc',
        'latest' => 'latest', 'oldest' => 'oldest',
    ];
    return $map[strtolower($lower)] ?? null;
}

function lw_relation_blocked_chain_method(string $name): bool
{
    static $blocked = null;
    if ($blocked === null) {
        $blocked = [];
        $names = [
            'when', 'unless', 'tap', 'withdefault', 'grouplimit', 'limit', 'take', 'skip', 'offset',
            'select', 'addselect', 'selectraw', 'whereraw', 'orwhereraw',
            'wherehas', 'orwherehas', 'wheredoesnthave', 'orwheredoesnthave',
            'whererelation', 'orwhererelation', 'wherecolumn', 'orwherecolumn',
            'wheredate', 'wheretime', 'whereday', 'wheremonth', 'whereyear',
            'wherejsoncontains', 'wherejsonlength', 'wherebetween', 'wherenotbetween',
            'wherenot', 'with', 'without', 'withtrashed', 'onlytrashed', 'withouttrashed',
            'withcount', 'withsum', 'withavg', 'withmin', 'withmax', 'withexists',
            'has', 'doesnthave', 'wherepivot', 'orwherepivot', 'withpivot',
            'withtimestamps', 'orderbyraw', 'groupby', 'groupbyraw', 'having',
            'havingraw', 'join', 'leftjoin', 'rightjoin', 'crossjoin', 'from',
            'fromraw', 'distinct', 'reorder', 'inrandomorder', 'get', 'first',
            'firstorfail', 'find', 'findorfail', 'findmany', 'count', 'exists',
            'doesntexist', 'pluck', 'value', 'paginate', 'simplepaginate', 'chunk',
            'chunkbyid', 'cursor', 'lazy', 'each', 'update', 'delete', 'insert',
            'create', 'createmany', 'save', 'savemany', 'push', 'toggle', 'sync',
            'attach', 'detach', 'sole', 'ofmany', 'forcedelete', 'restore',
            'withaggregate',
        ];
        foreach ($names as $n) {
            $blocked[$n] = true;
        }
    }
    $lower = strtolower($name);
    if (isset($blocked[$lower])) {
        return true;
    }
    foreach ([
        'Illuminate\\Database\\Eloquent\\Relations\\Relation',
        'Illuminate\\Database\\Eloquent\\Builder',
        'Illuminate\\Database\\Query\\Builder',
    ] as $class) {
        if (class_exists($class) && method_exists($class, $name)) {
            return true;
        }
    }
    return false;
}

function lw_relation_is_name_token($tok): bool
{
    if (!is_array($tok)) {
        return false;
    }
    $id = $tok[0];
    return $id === T_STRING || $id === T_NAME_QUALIFIED
        || $id === T_NAME_FULLY_QUALIFIED || $id === T_NAME_RELATIVE;
}

function lw_relation_is_class_name_token(array $tok): bool
{
    $id = $tok['id'];
    if (in_array($id, [T_STRING, T_NAME_QUALIFIED, T_NAME_FULLY_QUALIFIED, T_NAME_RELATIVE], true)) {
        return true;
    }
    return defined('T_STATIC') && $id === T_STATIC;
}

function lw_relation_next_significant(array $tokens, int $i): int
{
    $n = count($tokens);
    while ($i < $n && is_array($tokens[$i])
        && in_array($tokens[$i][0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) {
        $i++;
    }
    return $i;
}

function lw_relation_parse_use_statement(array $tokens, int $i, array &$imports): int
{
    $n = count($tokens);
    $i = lw_relation_next_significant($tokens, $i);
    if ($i >= $n) {
        return $n - 1;
    }
    $first = $tokens[$i];
    if (is_array($first) && ($first[0] === T_FUNCTION || $first[0] === T_CONST)) {
        while ($i < $n && !(is_string($tokens[$i]) && $tokens[$i] === ';')) {
            $i++;
        }
        return min($i, $n - 1);
    }
    $prefix = '';
    $entries = [];
    $group = false;
    while ($i < $n) {
        $tok = $tokens[$i];
        $text = is_array($tok) ? $tok[1] : $tok;
        $id = is_array($tok) ? $tok[0] : null;
        if ($text === ';') {
            break;
        }
        if ($text === '{') {
            $group = true;
            $i++;
            break;
        }
        if ($text === ',') {
            if (trim($prefix) !== '') {
                $entries[] = $prefix;
            }
            $prefix = '';
            $i++;
            continue;
        }
        if ($id === T_AS) {
            $prefix .= ' as ';
        } elseif (lw_relation_is_name_token($tok) || $text === '\\') {
            $prefix .= $text;
        }
        $i++;
    }
    if ($group) {
        $base = rtrim(trim($prefix), '\\') . '\\';
        $entry = '';
        while ($i < $n) {
            $tok = $tokens[$i];
            $text = is_array($tok) ? $tok[1] : $tok;
            $id = is_array($tok) ? $tok[0] : null;
            if ($text === '}') {
                if (trim($entry) !== '') {
                    $entries[] = $entry;
                }
                $i++;
                break;
            }
            if ($text === ',') {
                if (trim($entry) !== '') {
                    $entries[] = $entry;
                }
                $entry = '';
                $i++;
                continue;
            }
            if ($id === T_AS) {
                $entry .= ' as ';
            } elseif (lw_relation_is_name_token($tok) || $text === '\\') {
                $entry .= $text;
            }
            $i++;
        }
        while ($i < $n && !(is_string($tokens[$i]) && $tokens[$i] === ';')) {
            $i++;
        }
        $entries = array_map(static fn($e) => $base . ltrim(trim($e), '\\'), $entries);
    } elseif (trim($prefix) !== '') {
        $entries[] = $prefix;
    }
    foreach ($entries as $entry) {
        $entry = trim($entry);
        if ($entry === '') {
            continue;
        }
        $parts = preg_split('/\s+as\s+/i', $entry, 2);
        $name = ltrim(trim($parts[0] ?? ''), '\\');
        if ($name === '') {
            continue;
        }
        $alias = isset($parts[1]) ? trim($parts[1]) : '';
        if ($alias === '') {
            $pos = strrpos($name, '\\');
            $alias = $pos === false ? $name : substr($name, $pos + 1);
        }
        if ($alias !== '') {
            $imports[strtolower($alias)] = $name;
        }
    }
    return min($i, $n - 1);
}

function lw_relation_file_scope(string $file): array
{
    static $cache = [];
    if (isset($cache[$file])) {
        return $cache[$file];
    }
    $source = @file_get_contents($file);
    if ($source === false) {
        return $cache[$file] = ['namespace' => '', 'imports' => []];
    }
    $tokens = token_get_all($source);
    $n = count($tokens);
    $depth = 0;
    $nsDepth = 0;
    $namespace = '';
    $imports = [];
    for ($i = 0; $i < $n; $i++) {
        $tok = $tokens[$i];
        $id = is_array($tok) ? $tok[0] : null;
        $text = is_array($tok) ? $tok[1] : $tok;
        if ($text === '{' || $id === T_CURLY_OPEN
            || (defined('T_DOLLAR_OPEN_CURLY_BRACES') && $id === T_DOLLAR_OPEN_CURLY_BRACES)) {
            $depth++;
            continue;
        }
        if ($text === '}') {
            if ($depth > 0) {
                $depth--;
            }
            if ($depth === 0) {
                $nsDepth = 0;
            }
            continue;
        }
        if ($id === T_NAMESPACE && $depth === 0) {
            $name = '';
            $j = $i + 1;
            while ($j < $n) {
                $t = $tokens[$j];
                $tt = is_array($t) ? $t[1] : $t;
                if ($tt === ';' || $tt === '{') {
                    break;
                }
                if (lw_relation_is_name_token($t) || $tt === '\\') {
                    $name .= $tt;
                }
                $j++;
            }
            $namespace = trim($name, '\\');
            if ($j < $n) {
                $stop = is_array($tokens[$j]) ? $tokens[$j][1] : $tokens[$j];
                if ($stop === '{') {
                    $depth = 1;
                    $nsDepth = 1;
                }
            }
            $i = min($j, $n - 1);
            continue;
        }
        if ($id === T_USE && $depth === $nsDepth) {
            $i = lw_relation_parse_use_statement($tokens, $i + 1, $imports);
            continue;
        }
    }
    return $cache[$file] = ['namespace' => $namespace, 'imports' => $imports];
}

function lw_relation_resolve_class_name(ReflectionMethod $m, string $raw): ?string
{
    $raw = trim($raw);
    if ($raw === '') {
        return null;
    }
    if ($raw[0] === '\\') {
        $full = ltrim($raw, '\\');
        return $full !== '' ? $full : null;
    }
    $class = $m->getDeclaringClass();
    $lower = strtolower($raw);
    if ($lower === 'self' || $lower === 'static') {
        return $class->getName();
    }
    if ($lower === 'parent') {
        $parent = $class->getParentClass();
        return $parent ? $parent->getName() : null;
    }
    $file = $m->getFileName();
    $scope = $file && is_readable($file)
        ? lw_relation_file_scope($file)
        : ['namespace' => '', 'imports' => []];
    $first = $raw;
    $rest = '';
    $pos = strpos($raw, '\\');
    if ($pos !== false) {
        $first = substr($raw, 0, $pos);
        $rest = substr($raw, $pos);
    }
    $key = strtolower($first);
    if (isset($scope['imports'][$key])) {
        return $scope['imports'][$key] . $rest;
    }
    $namespace = $scope['namespace'] !== '' ? $scope['namespace'] : $class->getNamespaceName();
    return $namespace !== '' ? $namespace . '\\' . $raw : $raw;
}

function lw_relation_extract_brace_body(array $tokens, int $start, ?int &$next): ?array
{
    $n = count($tokens);
    $depth = 0;
    $body = [];
    for ($i = $start; $i < $n; $i++) {
        $tok = $tokens[$i];
        $isOpen = $tok['id'] === T_CURLY_OPEN
            || (defined('T_DOLLAR_OPEN_CURLY_BRACES') && $tok['id'] === T_DOLLAR_OPEN_CURLY_BRACES)
            || ($tok['id'] === null && $tok['text'] === '{');
        $isClose = $tok['id'] === null && $tok['text'] === '}';
        if ($isOpen) {
            $depth++;
            if ($depth > 1) {
                $body[] = $tok;
            }
            continue;
        }
        if ($isClose) {
            $depth--;
            if ($depth === 0) {
                $next = $i + 1;
                return $body;
            }
            if ($depth >= 1) {
                $body[] = $tok;
            }
            continue;
        }
        if ($depth >= 1) {
            $body[] = $tok;
        }
    }
    return null;
}

function lw_relation_method_body_tokens(ReflectionMethod $m): ?array
{
    $file = $m->getFileName();
    $start = $m->getStartLine();
    $end = $m->getEndLine();
    if (!$file || !is_readable($file) || !$start || !$end || $end < $start) {
        return null;
    }
    $lines = file($file);
    if ($lines === false) {
        return null;
    }
    $source = "<?php\n" . implode('', array_slice($lines, $start - 1, $end - $start + 1));
    $tokens = [];
    foreach (token_get_all($source) as $token) {
        if (is_array($token)) {
            $id = $token[0];
            if ($id === T_WHITESPACE || $id === T_COMMENT || $id === T_DOC_COMMENT || $id === T_OPEN_TAG) {
                continue;
            }
            $tokens[] = ['id' => $id, 'text' => (string) $token[1]];
        } else {
            $tokens[] = ['id' => null, 'text' => (string) $token];
        }
    }
    $n = count($tokens);
    $i = 0;
    while ($i < $n && $tokens[$i]['id'] !== T_FUNCTION) {
        $i++;
    }
    if ($i >= $n) {
        return null;
    }
    $i++;
    while ($i < $n && !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '(')) {
        if ($tokens[$i]['id'] === null && $tokens[$i]['text'] === '{') {
            return null;
        }
        $i++;
    }
    if ($i >= $n) {
        return null;
    }
    $paren = 0;
    for (; $i < $n; $i++) {
        $tok = $tokens[$i];
        if ($tok['id'] === null && $tok['text'] === '(') {
            $paren++;
            continue;
        }
        if ($tok['id'] === null && $tok['text'] === ')') {
            $paren--;
            continue;
        }
        if ($paren === 0 && $tok['id'] === null && $tok['text'] === ';') {
            return null;
        }
        if ($paren === 0 && $tok['id'] === null && $tok['text'] === '{') {
            break;
        }
    }
    if ($i >= $n) {
        return null;
    }
    $next = $i + 1;
    return lw_relation_extract_brace_body($tokens, $i, $next);
}

function lw_relation_parse_literal(array $tokens, int &$i, array $literalVars, ?string &$classRef): bool
{
    $n = count($tokens);
    if ($i >= $n) {
        return false;
    }
    $tok = $tokens[$i];
    $id = $tok['id'];
    $text = $tok['text'];
    if ($id === null && $text === '(') {
        $i++;
        $inner = null;
        if (!lw_relation_parse_literal($tokens, $i, $literalVars, $inner)) {
            return false;
        }
        if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === ')')) {
            return false;
        }
        $i++;
        if ($inner !== null) {
            $classRef = $inner;
        }
        return true;
    }
    if ($id === T_LNUMBER || $id === T_DNUMBER || $id === T_CONSTANT_ENCAPSED_STRING) {
        $i++;
        return true;
    }
    if ($id === T_VARIABLE) {
        if (!isset($literalVars[$text])) {
            return false;
        }
        $i++;
        return true;
    }
    if ($id === null && ($text === '-' || $text === '+')) {
        $j = $i + 1;
        if ($j >= $n || ($tokens[$j]['id'] !== T_LNUMBER && $tokens[$j]['id'] !== T_DNUMBER)) {
            return false;
        }
        $i = $j + 1;
        return true;
    }
    $isShortArray = $id === null && $text === '[';
    if ($isShortArray || $id === T_ARRAY) {
        if ($isShortArray) {
            $i++;
            $close = ']';
        } else {
            $i++;
            if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '(')) {
                return false;
            }
            $i++;
            $close = ')';
        }
        while ($i < $n && !($tokens[$i]['id'] === null && $tokens[$i]['text'] === $close)) {
            $ignored = null;
            if (!lw_relation_parse_literal($tokens, $i, $literalVars, $ignored)) {
                return false;
            }
            if ($i < $n && $tokens[$i]['id'] === T_DOUBLE_ARROW) {
                $i++;
                $ignored = null;
                if (!lw_relation_parse_literal($tokens, $i, $literalVars, $ignored)) {
                    return false;
                }
            }
            if ($i < $n && $tokens[$i]['id'] === null && $tokens[$i]['text'] === ',') {
                $i++;
                continue;
            }
            if ($i < $n && $tokens[$i]['id'] === null && $tokens[$i]['text'] === $close) {
                break;
            }
            return false;
        }
        if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === $close)) {
            return false;
        }
        $i++;
        return true;
    }
    if (lw_relation_is_class_name_token($tok)) {
        if (isset($tokens[$i + 1], $tokens[$i + 2])
            && $tokens[$i + 1]['id'] === T_DOUBLE_COLON
            && $tokens[$i + 2]['id'] === T_CLASS) {
            $classRef = $text;
            $i += 3;
            return true;
        }
        if (isset($tokens[$i + 1]) && $tokens[$i + 1]['id'] === T_DOUBLE_COLON) {
            return false;
        }
        $lower = strtolower($text);
        if ($lower === 'true' || $lower === 'false' || $lower === 'null') {
            $i++;
            return true;
        }
        return false;
    }
    return false;
}

function lw_relation_parse_args(
    array $tokens,
    int &$i,
    ?string $relatedClass,
    array $literalVars,
    bool $allowClosure,
    ?string &$firstClassRef,
    array $inProgress = []
): ?array {
    $n = count($tokens);
    if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '(')) {
        return null;
    }
    $i++;
    $args = [];
    if ($i < $n && $tokens[$i]['id'] === null && $tokens[$i]['text'] === ')') {
        $i++;
        return $args;
    }
    while ($i < $n) {
        $tok = $tokens[$i];
        $isClosure = $allowClosure && ($tok['id'] === T_FUNCTION || $tok['id'] === T_FN);
        if ($allowClosure && $tok['id'] === T_STATIC && isset($tokens[$i + 1])
            && ($tokens[$i + 1]['id'] === T_FUNCTION || $tokens[$i + 1]['id'] === T_FN)) {
            $isClosure = true;
            $i++;
            $tok = $tokens[$i];
        }
        $argClass = null;
        if ($isClosure) {
            if (!lw_relation_parse_closure($tokens, $i, $relatedClass, $inProgress)) {
                return null;
            }
            $args[] = ['kind' => 'closure'];
        } else {
            $isArray = $tok['id'] === T_ARRAY || ($tok['id'] === null && $tok['text'] === '[');
            if (!lw_relation_parse_literal($tokens, $i, $literalVars, $argClass)) {
                return null;
            }
            if (count($args) === 0 && $argClass !== null) {
                $firstClassRef = $argClass;
            }
            $args[] = ['kind' => $isArray ? 'array' : 'literal'];
        }
        if ($i >= $n) {
            return null;
        }
        $next = $tokens[$i];
        if ($next['id'] === null && $next['text'] === ',') {
            $i++;
            if ($i < $n && $tokens[$i]['id'] === null && $tokens[$i]['text'] === ')') {
                $i++;
                return $args;
            }
            continue;
        }
        if ($next['id'] === null && $next['text'] === ')') {
            $i++;
            return $args;
        }
        return null;
    }
    return null;
}

function lw_relation_parse_closure(
    array $tokens,
    int &$i,
    ?string $relatedClass,
    array $inProgress
): bool {
    $n = count($tokens);
    if ($i >= $n || ($tokens[$i]['id'] !== T_FUNCTION && $tokens[$i]['id'] !== T_FN)) {
        return false;
    }
    $isArrow = $tokens[$i]['id'] === T_FN;
    $i++;
    if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '(')) {
        return false;
    }
    $i++;
    $var = null;
    $closed = false;
    $typeParen = 0;
    while ($i < $n) {
        $tok = $tokens[$i];
        $id = $tok['id'];
        $text = $tok['text'];
        if ($id === T_VARIABLE) {
            if ($var !== null) {
                return false;
            }
            $var = $text;
            $i++;
            continue;
        }
        if ($id === null && $text === '(') {
            $typeParen++;
            $i++;
            continue;
        }
        if ($id === null && $text === ')') {
            if ($typeParen > 0) {
                $typeParen--;
                $i++;
                continue;
            }
            $i++;
            $closed = true;
            break;
        }
        if ($id === T_ELLIPSIS) {
            return false;
        }
        if (defined('T_AMPERSAND_FOLLOWED_BY_VAR_OR_VARARG') && $id === T_AMPERSAND_FOLLOWED_BY_VAR_OR_VARARG) {
            return false;
        }
        if ($id === null && $text === '&' && isset($tokens[$i + 1]) && $tokens[$i + 1]['id'] === T_VARIABLE) {
            return false;
        }
        $allowed = lw_relation_is_class_name_token($tok)
            || in_array($id, [T_NS_SEPARATOR, T_ARRAY, T_CALLABLE, T_STATIC], true)
            || ($id === null && in_array($text, ['?', '|', '&'], true))
            || (defined('T_AMPERSAND_NOT_FOLLOWED_BY_VAR_OR_VARARG') && $id === T_AMPERSAND_NOT_FOLLOWED_BY_VAR_OR_VARARG);
        if (!$allowed) {
            return false;
        }
        $i++;
    }
    if (!$closed || $var === null) {
        return false;
    }
    if ($isArrow) {
        if ($i >= $n || $tokens[$i]['id'] !== T_DOUBLE_ARROW) {
            return false;
        }
        $i++;
        if ($i >= $n || $tokens[$i]['id'] !== T_VARIABLE || $tokens[$i]['text'] !== $var) {
            return false;
        }
        $i++;
        return lw_relation_parse_chain_segments($tokens, $i, $relatedClass, [], $inProgress) !== null;
    }
    if ($i < $n && $tokens[$i]['id'] === T_USE) {
        return false;
    }
    if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '{')) {
        return false;
    }
    $next = $i + 1;
    $body = lw_relation_extract_brace_body($tokens, $i, $next);
    if ($body === null) {
        return false;
    }
    $i = $next;
    return lw_relation_parse_builder_statements($body, $var, $relatedClass, [], $inProgress);
}

function lw_relation_query_args_ok(string $kind, array $args): bool
{
    $n = count($args);
    $kinds = array_column($args, 'kind');
    $all = static function (array $allowed) use ($kinds): bool {
        foreach ($kinds as $k) {
            if (!in_array($k, $allowed, true)) {
                return false;
            }
        }
        return true;
    };
    if ($kind === 'where') {
        if ($n === 1 && ($kinds[0] === 'closure' || $kinds[0] === 'array')) {
            return true;
        }
        return $n >= 2 && $n <= 4 && $all(['literal']);
    }
    if ($kind === 'wherenull') {
        return $n >= 1 && $n <= 3 && $all(['literal']);
    }
    if ($kind === 'wherenotnull') {
        return $n >= 1 && $n <= 2 && $all(['literal']);
    }
    if ($kind === 'wherein' || $kind === 'wherenotin') {
        if ($n < 2 || $n > 4) {
            return false;
        }
        if ($kinds[0] !== 'literal' || $kinds[1] !== 'array') {
            return false;
        }
        for ($i = 2; $i < $n; $i++) {
            if ($kinds[$i] !== 'literal') {
                return false;
            }
        }
        return true;
    }
    if ($kind === 'orderby') {
        return $n >= 1 && $n <= 2 && $all(['literal']);
    }
    if ($kind === 'orderbydesc') {
        return $n === 1 && $all(['literal']);
    }
    if ($kind === 'latest' || $kind === 'oldest') {
        return $n <= 1 && $all(['literal']);
    }
    return false;
}

function lw_relation_parse_builder_statements(
    array $tokens,
    string $rootVar,
    ?string $relatedClass,
    array $literalVars,
    array $inProgress
): bool {
    $n = count($tokens);
    $i = 0;
    while ($i < $n) {
        if ($tokens[$i]['id'] === null && $tokens[$i]['text'] === ';') {
            $i++;
            continue;
        }
        if ($tokens[$i]['id'] === T_RETURN) {
            $i++;
        }
        if ($i >= $n || $tokens[$i]['id'] !== T_VARIABLE || $tokens[$i]['text'] !== $rootVar) {
            return false;
        }
        $i++;
        if (lw_relation_parse_chain_segments($tokens, $i, $relatedClass, $literalVars, $inProgress) === null) {
            return false;
        }
        if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === ';')) {
            return false;
        }
        $i++;
    }
    return true;
}

function lw_relation_validate_scope(
    ?string $relatedClass,
    string $scope,
    int $argCount,
    array $inProgress
): bool {
    if ($relatedClass === null || $relatedClass === '') {
        return false;
    }
    $class = ltrim($relatedClass, '\\');
    if ($class === '' || !class_exists($class)) {
        return false;
    }
    $key = strtolower($class) . '::' . strtolower($scope);
    if (isset($inProgress[$key])) {
        return false;
    }
    $inProgress[$key] = true;
    $rm = null;
    try {
        if (method_exists($class, $scope)) {
            $c = new ReflectionMethod($class, $scope);
            if (!$c->isAbstract() && !$c->isStatic()
                && ($c->isPublic() || $c->isProtected())
                && $c->getAttributes('Illuminate\\Database\\Eloquent\\Attributes\\Scope') !== []) {
                $rm = $c;
            }
        }
        if ($rm === null) {
            $classic = 'scope' . ucfirst($scope);
            if (method_exists($class, $classic)) {
                $c = new ReflectionMethod($class, $classic);
                if (!$c->isAbstract() && !$c->isStatic()
                    && ($c->isPublic() || $c->isProtected())) {
                    $rm = $c;
                }
            }
        }
    } catch (ReflectionException $e) {
        return false;
    }
    if ($rm === null) {
        return false;
    }
    $params = $rm->getParameters();
    if (count($params) < 1) {
        return false;
    }
    if ($argCount > count($params) - 1) {
        return false;
    }
    $literalVars = [];
    foreach ($params as $idx => $param) {
        if ($param->isVariadic() || $param->isPassedByReference()) {
            return false;
        }
        if ($idx === 0) {
            $root = '$' . $param->getName();
            continue;
        }
        if ($idx <= $argCount) {
            $literalVars['$' . $param->getName()] = true;
            continue;
        }
        if ($param->isOptional()) {
            $literalVars['$' . $param->getName()] = true;
            continue;
        }
        return false;
    }
    $body = lw_relation_method_body_tokens($rm);
    if ($body === null) {
        return false;
    }
    return lw_relation_parse_builder_statements($body, $root, $class, $literalVars, $inProgress);
}

function lw_relation_parse_chain_segments(
    array $tokens,
    int &$i,
    ?string $relatedClass,
    array $literalVars,
    array $inProgress
): ?int {
    $n = count($tokens);
    $segments = 0;
    while ($i < $n && $tokens[$i]['id'] === T_OBJECT_OPERATOR) {
        $i++;
        if ($i >= $n || $tokens[$i]['id'] !== T_STRING) {
            return null;
        }
        $method = $tokens[$i]['text'];
        $i++;
        if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '(')) {
            return null;
        }
        $lower = strtolower($method);
        $kind = lw_relation_query_method_kind($lower);
        $firstClass = null;
        if ($kind !== null) {
            $args = lw_relation_parse_args(
                $tokens,
                $i,
                $relatedClass,
                $literalVars,
                $kind === 'where',
                $firstClass,
                $inProgress
            );
            if ($args === null || !lw_relation_query_args_ok($kind, $args)) {
                return null;
            }
        } else {
            if (lw_relation_blocked_chain_method($method)) {
                return null;
            }
            $args = lw_relation_parse_args(
                $tokens,
                $i,
                $relatedClass,
                $literalVars,
                false,
                $firstClass,
                $inProgress
            );
            if ($args === null || !lw_relation_validate_scope($relatedClass, $method, count($args), $inProgress)) {
                return null;
            }
        }
        $segments++;
        if ($segments > 64) {
            return null;
        }
    }
    return $segments;
}

/**
 * The static shape of a model method whose body is
 * `return $this-><relationFactory>('<literal args>')-><literal chain>;`, or
 * `$q = $this-><relationFactory>(...)->...; ... return $q;` with every
 * statement a literal chain on the assigned variable. Returns `none` when the
 * body is not such a relation factory call, `invalid` when it starts from one
 * but contains anything outside the literal allowlist, and `ok` with the
 * resolved related class for a source-valid chain. Dynamic chains are rejected
 * BEFORE invoking the method at build time, so a ternary or a closure filter
 * can never bake a request-time value into relation metadata.
 */
function lw_relation_source_shape(ReflectionMethod $m): array
{
    $tokens = lw_relation_method_body_tokens($m);
    if ($tokens === null || count($tokens) === 0) {
        return ['status' => 'none', 'related' => null];
    }
    $n = count($tokens);
    $i = 0;
    $assignedRoot = null;
    if ($tokens[$i]['id'] === T_RETURN) {
        $i++;
    } elseif ($tokens[$i]['id'] === T_VARIABLE) {
        if (!isset($tokens[$i + 1], $tokens[$i + 2], $tokens[$i + 3], $tokens[$i + 4])
            || !($tokens[$i + 1]['id'] === null && $tokens[$i + 1]['text'] === '=')
            || $tokens[$i + 2]['id'] !== T_VARIABLE || $tokens[$i + 2]['text'] !== '$this'
            || $tokens[$i + 3]['id'] !== T_OBJECT_OPERATOR
            || $tokens[$i + 4]['id'] !== T_STRING
            || !in_array(strtolower($tokens[$i + 4]['text']), lw_relation_factory_names(), true)) {
            return ['status' => 'none', 'related' => null];
        }
        $assignedRoot = $tokens[$i]['text'];
        $i += 2;
    } else {
        return ['status' => 'none', 'related' => null];
    }
    if ($i >= $n || $tokens[$i]['id'] !== T_VARIABLE || $tokens[$i]['text'] !== '$this') {
        return ['status' => 'none', 'related' => null];
    }
    $i++;
    if ($i >= $n || $tokens[$i]['id'] !== T_OBJECT_OPERATOR) {
        return ['status' => 'none', 'related' => null];
    }
    $i++;
    if ($i >= $n || $tokens[$i]['id'] !== T_STRING) {
        return ['status' => 'none', 'related' => null];
    }
    $factory = strtolower($tokens[$i]['text']);
    if (!in_array($factory, lw_relation_factory_names(), true)) {
        return ['status' => 'none', 'related' => null];
    }
    $i++;
    if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === '(')) {
        return ['status' => 'invalid', 'related' => null];
    }
    $firstClass = null;
    $args = lw_relation_parse_args($tokens, $i, null, [], false, $firstClass, []);
    if ($args === null) {
        return ['status' => 'invalid', 'related' => null];
    }
    foreach ($args as $a) {
        if ($a['kind'] !== 'literal') {
            return ['status' => 'invalid', 'related' => null];
        }
    }
    $related = $firstClass !== null ? lw_relation_resolve_class_name($m, $firstClass) : null;
    $segments = lw_relation_parse_chain_segments($tokens, $i, $related, [], []);
    if ($segments === null) {
        return ['status' => 'invalid', 'related' => null];
    }
    if ($assignedRoot === null) {
        if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === ';') || $i !== $n - 1) {
            return ['status' => 'invalid', 'related' => null];
        }
        return ['status' => 'ok', 'related' => $related];
    }
    if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === ';')) {
        return ['status' => 'invalid', 'related' => null];
    }
    $i++;
    $returned = false;
    while ($i < $n) {
        if ($returned) {
            return ['status' => 'invalid', 'related' => null];
        }
        $isReturn = false;
        if ($tokens[$i]['id'] === T_RETURN) {
            $isReturn = true;
            $i++;
        }
        if ($i >= $n || $tokens[$i]['id'] !== T_VARIABLE || $tokens[$i]['text'] !== $assignedRoot) {
            return ['status' => 'invalid', 'related' => null];
        }
        $i++;
        $extra = lw_relation_parse_chain_segments($tokens, $i, $related, [], []);
        if ($extra === null || (!$isReturn && $extra === 0)) {
            return ['status' => 'invalid', 'related' => null];
        }
        if ($i >= $n || !($tokens[$i]['id'] === null && $tokens[$i]['text'] === ';')) {
            return ['status' => 'invalid', 'related' => null];
        }
        $i++;
        if ($isReturn) {
            if ($i !== $n) {
                return ['status' => 'invalid', 'related' => null];
            }
            $returned = true;
        }
    }
    if (!$returned) {
        return ['status' => 'invalid', 'related' => null];
    }
    return ['status' => 'ok', 'related' => $related];
}

/**
 * Normalize a scalar bound by a relation query filter into JSON-safe metadata.
 * An object, Date, closure or an out-of-range int is not serialisable without
 * changing its value, so the relation is refused instead.
 */
function lw_relation_scalar($value): array
{
    if ($value === null || is_bool($value) || is_string($value)) {
        return [true, $value];
    }
    if (is_int($value)) {
        if ($value > 9007199254740991 || $value < -9007199254740991) {
            return [false, null];
        }
        return [true, $value];
    }
    if (is_float($value)) {
        return is_finite($value) ? [true, $value] : [false, null];
    }
    return [false, null];
}

/** A column the compiled query builder can quote verbatim (no JSON `->` path). */
function lw_relation_column_ok($column): bool
{
    return is_string($column) && $column !== '' && !str_contains($column, '->');
}

/**
 * Normalize Laravel's Query\Builder `wheres` list (sliced to the relation's own
 * constraints) into the metadata the kernel applies with the same builder
 * methods. Anything outside Basic/Null/NotNull/In/NotIn/Nested is refused.
 */
function lw_relation_wheres_metadata($wheres): ?array
{
    if (!is_array($wheres)) {
        return null;
    }
    $out = [];
    foreach ($wheres as $w) {
        if (!is_array($w) || !isset($w['type']) || !is_string($w['type'])) {
            return null;
        }
        $boolean = strtolower((string) ($w['boolean'] ?? 'and'));
        if ($boolean !== 'and' && $boolean !== 'or') {
            return null;
        }
        $type = $w['type'];
        if ($type === 'Basic') {
            $column = $w['column'] ?? null;
            if (!lw_relation_column_ok($column) || !array_key_exists('value', $w)) {
                return null;
            }
            $op = strtoupper(trim((string) ($w['operator'] ?? '=')));
            $allowed = ['=', '!=', '<>', '<', '>', '<=', '>=', '<=>', 'LIKE', 'NOT LIKE', 'IS', 'IS NOT'];
            if (!in_array($op, $allowed, true)) {
                return null;
            }
            [$ok, $value] = lw_relation_scalar($w['value']);
            if (!$ok) {
                return null;
            }
            $out[] = [
                'type' => 'Basic',
                'column' => $column,
                'operator' => $op,
                'value' => $value,
                'boolean' => $boolean,
            ];
            continue;
        }
        if ($type === 'Null' || $type === 'NotNull') {
            $column = $w['column'] ?? null;
            if (!lw_relation_column_ok($column)) {
                return null;
            }
            $out[] = ['type' => $type, 'column' => $column, 'boolean' => $boolean];
            continue;
        }
        if ($type === 'In' || $type === 'NotIn') {
            $column = $w['column'] ?? null;
            if (!lw_relation_column_ok($column) || !array_key_exists('values', $w) || !is_array($w['values'])) {
                return null;
            }
            $values = [];
            foreach ($w['values'] as $value) {
                [$ok, $scalar] = lw_relation_scalar($value);
                if (!$ok) {
                    return null;
                }
                $values[] = $scalar;
            }
            $out[] = [
                'type' => $type,
                'column' => $column,
                'values' => $values,
                'boolean' => $boolean,
            ];
            continue;
        }
        if ($type === 'Nested') {
            $query = $w['query'] ?? null;
            if (!is_object($query) || !property_exists($query, 'wheres')) {
                return null;
            }
            $inner = lw_relation_wheres_metadata($query->wheres);
            if ($inner === null) {
                return null;
            }
            $out[] = ['type' => 'Nested', 'wheres' => $inner, 'boolean' => $boolean];
            continue;
        }
        return null;
    }
    return $out;
}

/** Normalize Laravel's Query\Builder `orders` list. */
function lw_relation_orders_metadata($orders): ?array
{
    if ($orders === null || $orders === []) {
        return [];
    }
    if (!is_array($orders)) {
        return null;
    }
    $out = [];
    foreach ($orders as $order) {
        if (!is_array($order) || !isset($order['column'], $order['direction'])) {
            return null;
        }
        if (!lw_relation_column_ok($order['column'])) {
            return null;
        }
        $direction = strtolower((string) $order['direction']);
        if ($direction !== 'asc' && $direction !== 'desc') {
            return null;
        }
        $out[] = ['column' => $order['column'], 'direction' => $direction];
    }
    return $out;
}

/**
 * The relation method's own query constraints (after the base foreign-key
 * constraints Laravel's Relation constructor adds). A relation whose query the
 * compiled rung cannot run exactly answers null so its method stays in
 * notCompiled and any route reading it fails the build.
 */
function lw_relation_query_metadata($relation, string $kind): ?array
{
    if (!method_exists($relation, 'getQuery')) {
        return ['wheres' => [], 'orders' => []];
    }
    try {
        $rp = new ReflectionObject($relation);
        if ($rp->hasProperty('withDefault')) {
            $withDefault = $rp->getProperty('withDefault');
            if ($withDefault->getValue($relation) !== null) {
                return null;
            }
        }
        $eloquent = $relation->getQuery();
        if (!is_object($eloquent) || !method_exists($eloquent, 'getQuery')) {
            return null;
        }
        if (method_exists($eloquent, 'removedScopes') && !empty($eloquent->removedScopes())) {
            return null;
        }
        if (method_exists($eloquent, 'getEagerLoads') && !empty($eloquent->getEagerLoads())) {
            return null;
        }
        $qb = $eloquent->getQuery();
        if (!is_object($qb)) {
            return null;
        }
        if (property_exists($qb, 'columns') && $qb->columns !== null) {
            $columns = $qb->columns;
            if (!is_array($columns) || count($columns) !== 1 || $columns[0] !== '*') {
                return null;
            }
        }
        foreach (['joins', 'groups', 'havings', 'unions', 'unionOrders'] as $prop) {
            if (property_exists($qb, $prop) && !empty($qb->$prop)) {
                return null;
            }
        }
        $defaults = [
            'distinct' => false,
            'limit' => null,
            'offset' => null,
            'unionLimit' => null,
            'unionOffset' => null,
            'groupLimit' => null,
            'lock' => null,
            'aggregate' => null,
        ];
        foreach ($defaults as $prop => $default) {
            if (property_exists($qb, $prop) && $qb->$prop !== $default) {
                return null;
            }
        }
        if (property_exists($qb, 'from') && $qb->from !== null) {
            $related = method_exists($relation, 'getRelated') ? $relation->getRelated() : null;
            if ($related !== null && method_exists($related, 'getTable') && $qb->from !== $related->getTable()) {
                return null;
            }
        }
        $wheres = property_exists($qb, 'wheres') && is_array($qb->wheres) ? $qb->wheres : [];
        $baseCount = $kind === 'belongsTo' ? 1 : 2;
        if (count($wheres) < $baseCount) {
            return null;
        }
        $customWheres = array_slice($wheres, $baseCount);
        $metaWheres = lw_relation_wheres_metadata($customWheres);
        if ($metaWheres === null) {
            return null;
        }
        $orders = property_exists($qb, 'orders') ? $qb->orders : null;
        $metaOrders = lw_relation_orders_metadata($orders);
        if ($metaOrders === null) {
            return null;
        }
        return ['wheres' => $metaWheres, 'orders' => $metaOrders];
    } catch (Throwable $e) {
        return null;
    }
}

/**
 * The cast strings the compiled model runtime executes (applyCast/set in
 * kernel/model.mjs). Enum casts, encrypted casts and custom cast classes are
 * not executed there; the build refuses a route whose model declares one
 * instead of silently handing back the raw column text.
 */
function lw_model_cast_supported(string $cast): bool
{
    $spec = strtolower(trim($cast));
    if (in_array($spec, [
        'json', 'array', 'object', 'collection', 'json:unicode',
        'int', 'integer', 'timestamp', 'float', 'double', 'real',
        'bool', 'boolean', 'string', 'hashed',
    ], true)) {
        return true;
    }
    if (preg_match('/^decimal:\d+$/', $spec) === 1) {
        return true;
    }
    $base = strtolower(explode(':', $spec, 2)[0]);
    return in_array($base, ['date', 'datetime', 'immutable_date', 'immutable_datetime'], true);
}

function lw_dump_model_entry(string $fqcn): array
{
    $entry = [
        'fqcn' => $fqcn,
        'model' => false,
        'table' => null,
        'primaryKey' => null,
        'fillable' => [],
        'guarded' => [],
        'casts' => [],
        'timestamps' => true,
        'softDeletes' => false,
        'hidden' => [],
        'visible' => [],
        'appends' => [],
        'unsupportedCasts' => [],
        'error' => null,
        // The methods the app declares on the model (the relations, the
        // custom methods) + the accessor attribute names. The compiled rung
        // has none of them: reading one must stop the build, not answer null.
        'notCompiled' => [],
        'unsupportedRelations' => [],
        'globalScopes' => [],
        'events' => [],
        'dispatchesEvents' => [],
        'attributeMethods' => [],
    ];

    try {
        if (!class_exists($fqcn)) {
            $entry['error'] = 'class not found';
            return $entry;
        }
        $rc = new ReflectionClass($fqcn);
        if (!$rc->isSubclassOf(Illuminate\Database\Eloquent\Model::class)) {
            $entry['error'] = 'not an Eloquent model';
            return $entry;
        }
        if ($rc->isAbstract()) {
            $entry['error'] = 'abstract class';
            return $entry;
        }

        /** @var Illuminate\Database\Eloquent\Model $instance */
        $instance = new $fqcn();

        // Normalise casts: Laravel 10/11 may hold cast objects (enums etc.).
        $casts = [];
        foreach ($instance->getCasts() as $column => $cast) {
            $casts[$column] = is_object($cast) ? get_class($cast) : (string) $cast;
        }

        $entry['model'] = true;
        $entry['table'] = $instance->getTable();
        $entry['primaryKey'] = $instance->getKeyName();
        // The route-model binding key (Laravel's implicit binding): the model's
        // getRouteKeyName() ('id' by default, 'slug' when the app overrides it).
        $entry['routeKey'] = $instance->getRouteKeyName();
        // getFillable() merges the `#[Fillable]` class attribute (Laravel 13.x)
        // with the classic `$fillable` property.
        $entry['fillable'] = array_values($instance->getFillable());
        // The `$guarded` list (GuardsAttributes::getGuarded()): Laravel's
        // DEFAULT is ['*'] - a model that declares neither $fillable nor
        // $guarded refuses every mass assignment (MassAssignmentException).
        // The edge needs the list to answer the same, not to allow everything.
        $entry['guarded'] = array_values($instance->getGuarded());
        $entry['casts'] = $casts;
        foreach ($casts as $column => $cast) {
            if (!lw_model_cast_supported((string) $cast)) {
                $entry['unsupportedCasts'][] = ['column' => (string) $column, 'cast' => (string) $cast];
            }
        }
        $entry['timestamps'] = (bool) $instance->usesTimestamps();
        $entry['softDeletes'] = in_array(
            Illuminate\Database\Eloquent\SoftDeletes::class,
            class_uses_recursive($fqcn),
            true
        );
        $entry['hidden'] = array_values($instance->getHidden());
        $entry['visible'] = array_values($instance->getVisible());
        $entry['appends'] = array_values($instance->getAppends());

        // Global scopes other than SoftDeletes: the compiled query builder
        // does not run Eloquent global scopes, so a model that registers one
        // would answer different rows (or let a route-bound draft through).
        foreach ($instance->getGlobalScopes() as $scopeKey => $scope) {
            $scopeClass = is_object($scope) ? get_class($scope) : gettype($scope);
            if ($scopeClass === Illuminate\Database\Eloquent\SoftDeletingScope::class) {
                continue;
            }
            $entry['globalScopes'][] = ['name' => (string) $scopeKey, 'class' => $scopeClass];
        }

        // Model event listeners / custom event classes: the compiled model has
        // no event dispatch, so a creating/saving/... listener would silently
        // not run. Detect both `static::creating(...)`/observers registered at
        // boot and `$dispatchesEvents`.
        $dispatcher = Illuminate\Database\Eloquent\Model::getEventDispatcher();
        if ($dispatcher && method_exists($dispatcher, 'getRawListeners')) {
            $rawListeners = $dispatcher->getRawListeners();
            foreach ($instance->getObservableEvents() as $event) {
                $listenerKey = 'eloquent.' . $event . ': ' . $fqcn;
                $listeners = $rawListeners[$listenerKey] ?? [];
                if (!$listeners) {
                    continue;
                }
                $kinds = [];
                foreach ($listeners as $listener) {
                    if ($listener instanceof Closure) {
                        $rf = new ReflectionFunction($listener);
                        $kinds[] = 'closure ' . $rf->getFileName() . ':' . $rf->getStartLine();
                    } elseif (is_string($listener)) {
                        $kinds[] = $listener;
                    } elseif (is_array($listener) && count($listener) === 2) {
                        $kinds[] = (is_object($listener[0]) ? get_class($listener[0]) : (string) $listener[0]) . '@' . (string) $listener[1];
                    } else {
                        $kinds[] = get_debug_type($listener);
                    }
                }
                $entry['events'][] = ['event' => $event, 'listeners' => array_values(array_unique($kinds))];
            }
        }
        $dispatches = $instance->dispatchesEvents();
        if (is_array($dispatches)) {
            foreach ($dispatches as $event => $eventClass) {
                $entry['dispatchesEvents'][] = [
                    'event' => (string) $event,
                    'class' => is_object($eventClass) ? get_class($eventClass) : (string) $eventClass,
                ];
            }
        }

        // Modern Eloquent accessors/mutators return an
        // `Illuminate\Database\Eloquent\Casts\Attribute` from a method with no
        // `getFooAttribute`/`setFooAttribute` shape (`protected function
        // title(): Attribute`). The compiled model cannot execute that body or
        // the Attribute get/set closures, so record the methods and let the
        // build refuse a route whose model uses one instead of silently ignoring
        // the accessor/mutator.
        $attributeMethods = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC | ReflectionMethod::IS_PROTECTED) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn || $m->isStatic()) {
                continue;
            }
            $returnType = $m->getReturnType();
            if (!$returnType instanceof ReflectionNamedType || $returnType->isBuiltin()) {
                continue;
            }
            if (ltrim($returnType->getName(), '\\') !== Illuminate\Database\Eloquent\Casts\Attribute::class) {
                continue;
            }
            $attributeMethods[$m->getName()] = true;
            $entry['attributeMethods'][] = [
                'name' => $m->getName(),
                'attribute' => Illuminate\Support\Str::snake($m->getName()),
            ];
        }

        // The methods the model declares itself (the relations + the custom
        // methods) and the accessor attribute names (getFooAttribute -> foo,
        // plus the snake_case key apps normally read). The compiled model has
        // none of them, so the build must know them.
        $notCompiled = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn) {
                continue; // inherited from Eloquent: the compiled rung has it
            }
            $mname = $m->getName();
            if (preg_match('/^get(.+)Attribute$/', $mname, $mm)) {
                $accessorName = lcfirst($mm[1]);
                $notCompiled[] = $accessorName; // an accessor: not compiled
                $notCompiled[] = Illuminate\Support\Str::snake($accessorName);
                continue;
            }
            if (isset($attributeMethods[$mname])) {
                $notCompiled[] = $mname;
                $notCompiled[] = Illuminate\Support\Str::snake($mname);
                continue;
            }
            $notCompiled[] = $mname;
        }
        $entry['notCompiled'] = array_values(array_unique($notCompiled));

        // The ACCESSORS (`public function getFullNameAttribute($value)`): the app's
        // own method, so the compiled rung has to carry it - Eloquent calls it
        // whenever the attribute is read (HasAttributes::getAttributeValue ->
        // transformModelValue). The build compiles the body and attaches it to the
        // generated model class; the dump names it and its file. Eloquent allows
        // protected classic accessors too (`HasAttributes` calls them from inside
        // the model), so both visibilities are scanned.
        $accessors = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC | ReflectionMethod::IS_PROTECTED) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn || $m->isStatic()) {
                continue;
            }
            if (!preg_match('/^get(.+)Attribute$/', $m->getName(), $mm)) {
                continue;
            }
            if ($m->getNumberOfParameters() > 1) {
                // Eloquent calls the accessor with the stored value; a method
                // that needs a second argument is not one. A ZERO-argument
                // accessor IS one (hasGetMutator() only checks the method name,
                // and PHP accepts the extra argument), so `<= 1` is the shape.
                continue;
            }
            $accessors[] = [
                'name' => lcfirst($mm[1]),
                'method' => $m->getName(),
                'file' => $rc->getFileName(),
            ];
        }
        $entry['accessors'] = $accessors;

        // The MUTATORS (`public function setTitleAttribute($value)`): Eloquent's
        // setAttribute() calls the method, which writes `$this->attributes[...]`.
        // The build compiles the body onto the generated model class. Eloquent
        // also accepts protected setters, so both visibilities are scanned.
        $mutators = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC | ReflectionMethod::IS_PROTECTED) as $m) {
            if ($m->getDeclaringClass()->getName() !== $fqcn || $m->isStatic()) {
                continue;
            }
            if (!preg_match('/^set(.+)Attribute$/', $m->getName(), $mm)) {
                continue;
            }
            $mutators[] = [
                'name' => lcfirst($mm[1]),
                'method' => $m->getName(),
                'file' => $m->getFileName(),
                'params' => $m->getNumberOfParameters(),
                'required' => $m->getNumberOfRequiredParameters(),
            ];
        }
        $entry['mutators'] = $mutators;

        // The RELATIONS the model declares (`public function comments(): HasMany`).
        // Eloquent loads one lazily when it is read as a property
        // (Model::getRelationValue()), so the edge must know the relation's shape
        // at BUILD time: the compiled read becomes a query. A relation is
        // recognised by its declared RETURN TYPE (a Relation subclass) and its
        // keys come from the relation object's own getters - calling the method on
        // a fresh instance touches no database.
        $relations = [];
        $unsupportedRelations = [];
        foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC) as $m) {
            if ($m->isStatic() || $m->getDeclaringClass()->getName() !== $fqcn) {
                continue;
            }
            $declaredRelation = false;
            $returnType = $m->getReturnType();
            if ($returnType !== null) {
                if (!$returnType instanceof ReflectionNamedType || $returnType->isBuiltin()) {
                    continue;
                }
                $typeName = $returnType->getName();
                if (!class_exists($typeName) || !is_subclass_of($typeName, 'Illuminate\Database\Eloquent\Relations\Relation')) {
                    continue;
                }
                $declaredRelation = true;
            }
            if ($m->getNumberOfRequiredParameters() > 0) {
                continue;
            }
            // Both typed and untyped relations go through the source
            // allowlist: only a direct factory chain of literal arguments and
            // literal query calls is ever executed at build time. Anything
            // else is left in notCompiled and reading it fails the build.
            $shape = lw_relation_source_shape($m);
            if ($shape['status'] === 'none') {
                if ($declaredRelation) {
                    $unsupportedRelations[] = $m->getName();
                }
                continue;
            }
            if ($shape['status'] !== 'ok') {
                $unsupportedRelations[] = $m->getName();
                continue;
            }
            try {
                $relation = $m->invoke($instance);
            } catch (Throwable $e) {
                // The relation needs state the build does not have: leave it out
                // (the read keeps failing loud).
                $unsupportedRelations[] = $m->getName();
                continue;
            }
            // Only the shapes the kernel's loader answers: hasMany, hasOne and
            // belongsTo. A morph / through relation is LEFT OUT on purpose -
            // reading it stays a build error instead of answering the wrong
            // shape. MorphTo extends BelongsTo but answers a polymorphic target,
            // not a belongsTo owning key, so it must not be classified as
            // belongsTo.
            $kind = null;
            if ($relation instanceof Illuminate\Database\Eloquent\Relations\HasMany) {
                $kind = 'hasMany';
            } elseif ($relation instanceof Illuminate\Database\Eloquent\Relations\HasOne) {
                $kind = 'hasOne';
            } elseif (
                $relation instanceof Illuminate\Database\Eloquent\Relations\BelongsTo
                && !($relation instanceof Illuminate\Database\Eloquent\Relations\MorphTo)
            ) {
                $kind = 'belongsTo';
            }
            if ($kind === null) {
                $unsupportedRelations[] = $m->getName();
                continue;
            }
            $queryMeta = lw_relation_query_metadata($relation, $kind);
            if ($queryMeta === null) {
                // Its own where/order/state is outside the compiled subset:
                // leave the relation out so the method stays in notCompiled
                // and reading it fails the build instead of dropping filters.
                $unsupportedRelations[] = $m->getName();
                continue;
            }
            $rel = [
                'name' => $m->getName(),
                'type' => $kind,
                'related' => get_class($relation->getRelated()),
                'foreignKey' => $relation->getForeignKeyName(),
            ];
            if ($kind === 'belongsTo') {
                $rel['ownerKey'] = $relation->getOwnerKeyName();
            } else {
                $rel['localKey'] = $relation->getLocalKeyName();
            }
            if (!empty($queryMeta['wheres'])) {
                $rel['wheres'] = $queryMeta['wheres'];
            }
            if (!empty($queryMeta['orders'])) {
                $rel['orders'] = $queryMeta['orders'];
            }
            $relations[] = $rel;
        }
        $entry['relations'] = $relations;
        $entry['unsupportedRelations'] = array_values(array_unique($unsupportedRelations));
    } catch (Throwable $e) {
        $entry['error'] = get_class($e) . ': ' . $e->getMessage();
    }

    return $entry;
}

function lw_dump_models(array $fqcns, bool $recursive = false): array
{
    $out = [];
    $seen = [];
    $queue = array_values($fqcns);
    while ($queue) {
        $fqcn = array_shift($queue);
        if (!is_string($fqcn) || $fqcn === '' || isset($seen[$fqcn])) {
            continue;
        }
        $seen[$fqcn] = true;
        $entry = lw_dump_model_entry($fqcn);
        $out[] = $entry;
        if ($recursive && !empty($entry['relations'])) {
            foreach ($entry['relations'] as $rel) {
                $related = $rel['related'] ?? null;
                if (is_string($related) && $related !== '' && !isset($seen[$related])) {
                    $queue[] = $related;
                }
            }
        }
        // A cycle-safe guard for a pathological relation graph; ordinary apps
        // have a handful of models.
        if (count($out) >= 512) break;
    }
    return $out;
}

if (!defined('LW_METADATA_LIB')) {
    $root = lw_app_root();

    $app = lw_boot_app();

    $kernel = $app->make(Illuminate\Contracts\Http\Kernel::class);
    $request = Illuminate\Http\Request::create('/', 'GET');
    $response = $kernel->handle($request);
    $kernel->terminate($request, $response);

    $args = array_slice($argv, 1);
    $recursive = false;
    if (($args[0] ?? '') === '--recursive') {
        $recursive = true;
        array_shift($args);
    }

    echo json_encode(lw_dump_models($args, $recursive));
}
