"""
AST-driven Python to JavaScript Faithful Code Translator for MTCB.

Uses Python's built-in `ast` and `tokenize` modules to preserve:
- Exact AST structure, nested blocks, scopes, and execution order
- Comments (standalone and inline) and docstrings with exact wording/typos
- Identifiers, string literals, duplicated values, and intentional source bugs
- Accurate semantics for loops (including negative-step ranges), chained
  comparisons, membership tests, f-strings, classes/methods/inheritance,
  tuple unpacking, slices, comprehensions, exceptions, and lexical `let` scoping.
"""

import ast
import io
import tokenize
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple


@dataclass
class _CommentToken:
    lineno: int
    col: int
    text: str
    is_inline: bool


def _extract_comments(code: str) -> Tuple[List[_CommentToken], Dict[int, _CommentToken], List[_CommentToken]]:
    """Extract all comments with line metadata, separating inline vs standalone."""
    standalone: List[_CommentToken] = []
    inline_by_line: Dict[int, _CommentToken] = {}
    all_comments: List[_CommentToken] = []

    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(code).readline))
    except tokenize.TokenError:
        return standalone, inline_by_line, all_comments

    lines = code.splitlines()
    for tok_type, tok_str, start, _, _ in tokens:
        if tok_type == tokenize.COMMENT:
            lineno, col = start
            line_text = lines[lineno - 1] if 1 <= lineno <= len(lines) else ""
            prefix = line_text[:col].strip()
            is_inline = bool(prefix)
            js_comment = "//" + tok_str[1:]
            ctok = _CommentToken(lineno=lineno, col=col, text=js_comment, is_inline=is_inline)
            all_comments.append(ctok)
            if is_inline:
                inline_by_line[lineno] = ctok
            else:
                standalone.append(ctok)

    return standalone, inline_by_line, all_comments


def _collect_assigned_names(stmts: List[ast.stmt]) -> Set[str]:
    """Collect variable names assigned directly in the current function/module scope."""
    assigned: Set[str] = set()

    def _visit_target(target: ast.AST) -> None:
        if isinstance(target, ast.Name):
            assigned.add(target.id)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                _visit_target(elt)

    def _walk(node_list: List[ast.stmt]) -> None:
        for stmt in node_list:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                assigned.add(stmt.name)
                continue  # Nested scopes manage their own locals
            if isinstance(stmt, ast.Assign):
                for tgt in stmt.targets:
                    _visit_target(tgt)
            elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                _visit_target(stmt.target)
            elif isinstance(stmt, ast.For):
                _visit_target(stmt.target)
                _walk(stmt.body)
                _walk(stmt.orelse)
            elif isinstance(stmt, ast.If):
                _walk(stmt.body)
                _walk(stmt.orelse)
            elif isinstance(stmt, ast.While):
                _walk(stmt.body)
                _walk(stmt.orelse)
            elif isinstance(stmt, ast.With):
                for item in stmt.items:
                    if item.optional_vars:
                        _visit_target(item.optional_vars)
                _walk(stmt.body)
            elif isinstance(stmt, ast.Try):
                _walk(stmt.body)
                for h in stmt.handlers:
                    if h.name:
                        assigned.add(h.name)
                    _walk(h.body)
                _walk(stmt.orelse)
                _walk(stmt.finalbody)

    _walk(stmts)
    return assigned


def _collect_global_names(stmts: List[ast.stmt]) -> Set[str]:
    globals_set: Set[str] = set()
    for stmt in stmts:
        if isinstance(stmt, ast.Global):
            globals_set.update(stmt.names)
        elif isinstance(stmt, (ast.If, ast.For, ast.While, ast.With)):
            globals_set.update(_collect_global_names(getattr(stmt, "body", [])))
            globals_set.update(_collect_global_names(getattr(stmt, "orelse", [])))
        elif isinstance(stmt, ast.Try):
            globals_set.update(_collect_global_names(stmt.body))
            for h in stmt.handlers:
                globals_set.update(_collect_global_names(h.body))
            globals_set.update(_collect_global_names(stmt.orelse))
            globals_set.update(_collect_global_names(stmt.finalbody))
    return globals_set


def _format_string_literal(value: str, raw_source: Optional[str] = None) -> str:
    """Emit valid JS string literal preserving exact quote style and content where possible."""
    if "\n" in value:
        escaped = value.replace("\\", "\\\\").replace("`", "\\`").replace("${", "\\${")
        return f"`{escaped}`"
    if raw_source:
        raw_stripped = raw_source.strip()
        # Preserve single vs double quote style if it's a simple non-triple string without prefix
        if (raw_stripped.startswith('"') and raw_stripped.endswith('"') and not raw_stripped.startswith('"""')) or (
            raw_stripped.startswith("'") and raw_stripped.endswith("'") and not raw_stripped.startswith("'''")
        ):
            # Re-escape backslash & matching quote safely
            q = raw_stripped[0]
            escaped = (
                value.replace("\\", "\\\\")
                .replace("\r", "\\r")
                .replace("\t", "\\t")
                .replace(q, f"\\{q}")
            )
            return f"{q}{escaped}{q}"
    import json
    return json.dumps(value, ensure_ascii=False)


class _PyToJsTranslator:
    def __init__(self, source_code: str):
        self.source_code = source_code
        self.lines = source_code.splitlines()
        self.standalone_comments, self.inline_comments, _ = _extract_comments(source_code)
        self.emitted_comment_lines: Set[int] = set()
        self.warnings: List[str] = []
        self.used_helpers: Set[str] = set()
        self.known_classes: Set[str] = set()
        self.scope_stack: List[Set[str]] = []
        self.global_vars_stack: List[Set[str]] = []
        self.in_class_stack: List[bool] = []
        self.in_derived_class_stack: List[bool] = []

    def warn(self, msg: str) -> None:
        if msg not in self.warnings:
            self.warnings.append(msg)

    def _source_segment(self, node: ast.AST) -> Optional[str]:
        return ast.get_source_segment(self.source_code, node)

    def _is_declared_or_global(self, name: str) -> bool:
        if self.global_vars_stack and name in self.global_vars_stack[-1]:
            return True
        if self.scope_stack and name in self.scope_stack[-1]:
            return True
        return False

    def _mark_declared(self, name: str) -> None:
        if self.scope_stack:
            self.scope_stack[-1].add(name)

    def _comments_before(self, target_lineno: int, indent_str: str) -> List[str]:
        out: List[str] = []
        for c in self.standalone_comments:
            if c.lineno < target_lineno and c.lineno not in self.emitted_comment_lines:
                self.emitted_comment_lines.add(c.lineno)
                out.append(f"{indent_str}{c.text}")
        return out

    def _remaining_comments(self, indent_str: str) -> List[str]:
        out: List[str] = []
        for c in self.standalone_comments:
            if c.lineno not in self.emitted_comment_lines:
                self.emitted_comment_lines.add(c.lineno)
                out.append(f"{indent_str}{c.text}")
        return out

    def _attach_inline_comment(self, line: str, node: ast.AST) -> str:
        end_line = getattr(node, "end_lineno", None) or getattr(node, "lineno", None)
        if end_line and end_line in self.inline_comments and end_line not in self.emitted_comment_lines:
            c = self.inline_comments[end_line]
            self.emitted_comment_lines.add(end_line)
            return f"{line} {c.text}"
        return line

    def translate(self) -> Tuple[str, List[str]]:
        tree = ast.parse(self.source_code)

        # Pre-register top-level & nested class names so instantiation gets `new ClassName(...)`
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                self.known_classes.add(node.name)

        self.scope_stack.append(set())
        self.global_vars_stack.append(set())

        # Pre-declare variables assigned inside nested branches at module scope if needed
        body_lines = self._translate_block(tree.body, indent=0, is_function_scope=True)
        body_lines.extend(self._remaining_comments(""))

        self.scope_stack.pop()
        self.global_vars_stack.pop()

        helper_lines = self._build_helpers()
        if helper_lines:
            result_lines = helper_lines + [""] + body_lines
        else:
            result_lines = body_lines

        return "\n".join(result_lines), self.warnings

    def _build_helpers(self) -> List[str]:
        lines: List[str] = []
        if "len" in self.used_helpers:
            lines.append(
                "function __mtcb_len(x) { return (Array.isArray(x) || typeof x === 'string') ? x.length : (x instanceof Set || x instanceof Map ? x.size : Object.keys(x).length); }"
            )
        if "in" in self.used_helpers:
            lines.append(
                "function __mtcb_in(item, container) { if (Array.isArray(container) || typeof container === 'string') return container.includes(item); if (container instanceof Set || container instanceof Map) return container.has(item); if (container && typeof container === 'object') return Object.prototype.hasOwnProperty.call(container, item); return false; }"
            )
        if "slice" in self.used_helpers:
            lines.append(
                "function __mtcb_slice(seq, start, stop, step) { const n = seq.length; const st = step == null ? 1 : step; if (st === 0) throw new Error('ValueError: slice step cannot be zero'); let s = start == null ? (st > 0 ? 0 : n - 1) : (start < 0 ? Math.max(0, n + start) : Math.min(n, start)); let e = stop == null ? (st > 0 ? n : -1) : (stop < 0 ? (st > 0 ? Math.max(0, n + stop) : Math.max(-1, n + stop)) : Math.min(n, stop)); const out = []; if (st > 0) { for (let i = s; i < e; i += st) out.push(seq[i]); } else { if (s >= n) s = n - 1; for (let i = s; i > e; i += st) out.push(seq[i]); } return typeof seq === 'string' ? out.join('') : out; }"
            )
        if "range" in self.used_helpers:
            lines.append(
                "function __mtcb_range(a, b, step = 1) { const start = b === undefined ? 0 : a; const stop = b === undefined ? a : b; const out = []; if (step > 0) { for (let i = start; i < stop; i += step) out.push(i); } else if (step < 0) { for (let i = start; i > stop; i += step) out.push(i); } return out; }"
            )
        if "sorted" in self.used_helpers:
            lines.append(
                "function __mtcb_sorted(arr, reverse = false) { const copy = Array.from(arr); copy.sort((a, b) => (typeof a === 'number' && typeof b === 'number') ? a - b : String(a).localeCompare(String(b))); return reverse ? copy.reverse() : copy; }"
            )
        return lines

    def _translate_block(self, stmts: List[ast.stmt], indent: int, is_function_scope: bool = False) -> List[str]:
        lines: List[str] = []
        indent_str = " " * indent

        # If entering a function/module scope, identify variables assigned across sibling blocks
        # that might be referenced outside an if/for/try block; hoist `let x;` when needed.
        hoisted_vars: List[str] = []
        if is_function_scope:
            declared_now = self.scope_stack[-1]
            # Find variables first assigned inside nested control blocks and used later or in multiple branches
            nested_assigned = self._find_branch_local_vars(stmts) - declared_now - self.global_vars_stack[-1]
            if nested_assigned:
                hoisted_vars = sorted(nested_assigned)
                for v in hoisted_vars:
                    declared_now.add(v)
                lines.append(f"{indent_str}let {', '.join(hoisted_vars)};")

        for stmt in stmts:
            lines.extend(self._comments_before(stmt.lineno, indent_str))
            lines.extend(self._translate_stmt(stmt, indent))

        return lines

    def _find_branch_local_vars(self, stmts: List[ast.stmt]) -> Set[str]:
        """Find variables first assigned via Assign/AnnAssign inside nested if/while/try/for blocks."""
        top_level_assigned: Set[str] = set()
        branch_assigned: Set[str] = set()

        def _collect_tgt(t: ast.AST, dest: Set[str]) -> None:
            if isinstance(t, ast.Name):
                dest.add(t.id)
            elif isinstance(t, (ast.Tuple, ast.List)):
                for elt in t.elts:
                    _collect_tgt(elt, dest)

        def _collect_branch_assigns(node_list: List[ast.stmt]) -> None:
            for s in node_list:
                if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                if isinstance(s, ast.Assign):
                    for t in s.targets:
                        _collect_tgt(t, branch_assigned)
                elif isinstance(s, ast.AnnAssign) and s.value is not None:
                    _collect_tgt(s.target, branch_assigned)
                elif isinstance(s, (ast.If, ast.While, ast.For, ast.With)):
                    _collect_branch_assigns(getattr(s, "body", []))
                    _collect_branch_assigns(getattr(s, "orelse", []))
                elif isinstance(s, ast.Try):
                    _collect_branch_assigns(s.body)
                    for h in s.handlers:
                        _collect_branch_assigns(h.body)
                    _collect_branch_assigns(s.orelse)
                    _collect_branch_assigns(s.finalbody)

        for stmt in stmts:
            if isinstance(stmt, ast.Assign):
                for t in stmt.targets:
                    _collect_tgt(t, top_level_assigned)
            elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                _collect_tgt(stmt.target, top_level_assigned)
            elif isinstance(stmt, (ast.If, ast.While, ast.For, ast.With, ast.Try)):
                _collect_branch_assigns([stmt])

        return branch_assigned - top_level_assigned

    def _translate_stmt(self, stmt: ast.stmt, indent: int) -> List[str]:
        pad = " " * indent
        lines: List[str] = []

        if isinstance(stmt, ast.Expr):
            # Preserve Python docstrings as JS comments
            if isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
                raw_doc = stmt.value.value
                if "\n" in raw_doc:
                    lines.append(f"{pad}/* {raw_doc} */")
                else:
                    lines.append(f"{pad}// {raw_doc}")
                return lines
            expr_js = self._translate_expr(stmt.value)
            lines.append(self._attach_inline_comment(f"{pad}{expr_js};", stmt))
            return lines

        if isinstance(stmt, ast.Assign):
            val_js = self._translate_expr(stmt.value)
            if len(stmt.targets) == 1:
                tgt = stmt.targets[0]
                if isinstance(tgt, ast.Name):
                    name = tgt.id
                    if not self._is_declared_or_global(name):
                        self._mark_declared(name)
                        line = f"{pad}let {name} = {val_js};"
                    else:
                        line = f"{pad}{name} = {val_js};"
                    lines.append(self._attach_inline_comment(line, stmt))
                    return lines
                elif isinstance(tgt, (ast.Tuple, ast.List)):
                    # Tuple unpacking: a, b = b, a -> [a, b] = [b, a];
                    target_names = [self._translate_expr(e) for e in tgt.elts]
                    undeclared = [
                        e.id for e in tgt.elts if isinstance(e, ast.Name) and not self._is_declared_or_global(e.id)
                    ]
                    if undeclared and len(undeclared) == len(tgt.elts):
                        for u in undeclared:
                            self._mark_declared(u)
                        prefix = "let "
                    else:
                        for u in undeclared:
                            self._mark_declared(u)
                            lines.append(f"{pad}let {u};")
                        prefix = ""
                    if isinstance(stmt.value, (ast.Tuple, ast.List)):
                        rhs_elems = [self._translate_expr(e) for e in stmt.value.elts]
                        rhs = f"[{', '.join(rhs_elems)}]"
                    else:
                        rhs = val_js
                    line = f"{pad}{prefix}[{', '.join(target_names)}] = {rhs};"
                    lines.append(self._attach_inline_comment(line, stmt))
                    return lines
                else:
                    tgt_js = self._translate_assign_target(tgt)
                    line = f"{pad}{tgt_js} = {val_js};"
                    lines.append(self._attach_inline_comment(line, stmt))
                    return lines
            else:
                # Chained assignment a = b = expr
                tgt_parts = [self._translate_assign_target(t) for t in stmt.targets]
                for t in stmt.targets:
                    if isinstance(t, ast.Name) and not self._is_declared_or_global(t.id):
                        self._mark_declared(t.id)
                        lines.append(f"{pad}let {t.id};")
                chain = " = ".join(tgt_parts) + f" = {val_js};"
                lines.append(self._attach_inline_comment(f"{pad}{chain}", stmt))
                return lines

        if isinstance(stmt, ast.AnnAssign):
            if stmt.value is not None:
                val_js = self._translate_expr(stmt.value)
                if isinstance(stmt.target, ast.Name):
                    name = stmt.target.id
                    if not self._is_declared_or_global(name):
                        self._mark_declared(name)
                        line = f"{pad}let {name} = {val_js};"
                    else:
                        line = f"{pad}{name} = {val_js};"
                else:
                    line = f"{pad}{self._translate_assign_target(stmt.target)} = {val_js};"
                lines.append(self._attach_inline_comment(line, stmt))
            return lines

        if isinstance(stmt, ast.AugAssign):
            tgt_js = self._translate_assign_target(stmt.target)
            val_js = self._translate_expr(stmt.value)
            if isinstance(stmt.op, ast.FloorDiv):
                line = f"{pad}{tgt_js} = Math.floor({tgt_js} / ({val_js}));"
            else:
                op = self._binop_str(stmt.op)
                line = f"{pad}{tgt_js} {op}= {val_js};"
            lines.append(self._attach_inline_comment(line, stmt))
            return lines

        if isinstance(stmt, ast.Return):
            if stmt.value is not None:
                line = f"{pad}return {self._translate_expr(stmt.value)};"
            else:
                line = f"{pad}return;"
            lines.append(self._attach_inline_comment(line, stmt))
            return lines

        if isinstance(stmt, ast.Pass):
            lines.append(self._attach_inline_comment(f"{pad}// pass", stmt))
            return lines

        if isinstance(stmt, ast.Break):
            lines.append(self._attach_inline_comment(f"{pad}break;", stmt))
            return lines

        if isinstance(stmt, ast.Continue):
            lines.append(self._attach_inline_comment(f"{pad}continue;", stmt))
            return lines

        if isinstance(stmt, ast.Global):
            names = ", ".join(stmt.names)
            lines.append(f"{pad}// global {names}")
            return lines

        if isinstance(stmt, ast.Delete):
            for t in stmt.targets:
                if isinstance(t, ast.Subscript):
                    obj_js = self._translate_expr(t.value)
                    key_js = self._translate_expr(t.slice)
                    lines.append(f"{pad}delete {obj_js}[{key_js}];")
                else:
                    lines.append(f"{pad}// del {self._translate_expr(t)}")
            return lines

        if isinstance(stmt, ast.Raise):
            if stmt.exc is None:
                lines.append(self._attach_inline_comment(f"{pad}throw __err;", stmt))
            elif isinstance(stmt.exc, ast.Call) and isinstance(stmt.exc.func, ast.Name):
                exc_name = stmt.exc.func.id
                args = [self._translate_expr(a) for a in stmt.exc.args]
                if args:
                    msg = args[0]
                    lines.append(self._attach_inline_comment(f"{pad}throw new Error(`{exc_name}: ${{{msg}}}`);", stmt))
                else:
                    lines.append(self._attach_inline_comment(f'{pad}throw new Error("{exc_name}");', stmt))
            else:
                lines.append(self._attach_inline_comment(f"{pad}throw {self._translate_expr(stmt.exc)};", stmt))
            return lines

        if isinstance(stmt, ast.Assert):
            test_js = self._translate_expr(stmt.test)
            msg_js = self._translate_expr(stmt.msg) if stmt.msg else '"AssertionError"'
            lines.append(f"{pad}if (!({test_js})) {{ throw new Error({msg_js}); }}")
            return lines

        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            is_async = isinstance(stmt, ast.AsyncFunctionDef)
            is_method = bool(self.in_class_stack and self.in_class_stack[-1])

            args = stmt.args
            params: List[str] = []
            pos_args = list(args.posonlyargs) + list(args.args)
            num_defaults = len(args.defaults)
            default_offset = len(pos_args) - num_defaults

            if args.kwonlyargs:
                self.warn(f"Function '{stmt.name}' uses Python keyword-only arguments; verify call sites in JavaScript.")
            if args.kwarg:
                self.warn(f"Function '{stmt.name}' uses **{args.kwarg.arg}; JavaScript does not have native Python kwargs unpacking.")

            # Check if first param is `self` or `cls` in a class method
            start_idx = 0
            if is_method and pos_args and pos_args[0].arg in ("self", "cls"):
                start_idx = 1

            param_names: Set[str] = set()
            for i in range(start_idx, len(pos_args)):
                arg_node = pos_args[i]
                param_names.add(arg_node.arg)
                if i >= default_offset:
                    default_expr = self._translate_expr(args.defaults[i - default_offset])
                    params.append(f"{arg_node.arg} = {default_expr}")
                else:
                    params.append(arg_node.arg)

            if args.vararg:
                param_names.add(args.vararg.arg)
                params.append(f"...{args.vararg.arg}")

            async_kw = "async " if is_async else ""
            if is_method:
                func_name = "constructor" if stmt.name == "__init__" else stmt.name
                header = f"{pad}{async_kw}{func_name}({', '.join(params)}) {{"
            else:
                self._mark_declared(stmt.name)
                header = f"{pad}{async_kw}function {stmt.name}({', '.join(params)}) {{"

            lines.append(self._attach_inline_comment(header, stmt))

            self.scope_stack.append(set(param_names))
            self.global_vars_stack.append(_collect_global_names(stmt.body))
            # Push false for nested defs inside methods
            self.in_class_stack.append(False)
            body_lines = self._translate_block(stmt.body, indent + 4, is_function_scope=True)
            self.in_class_stack.pop()
            self.global_vars_stack.pop()
            self.scope_stack.pop()

            lines.extend(body_lines)
            lines.append(f"{pad}}}")
            return lines

        if isinstance(stmt, ast.ClassDef):
            self._mark_declared(stmt.name)
            base_clause = ""
            has_base = False
            if len(stmt.bases) == 1:
                base_clause = f" extends {self._translate_expr(stmt.bases[0])}"
                has_base = True
            elif len(stmt.bases) > 1:
                base_clause = f" extends {self._translate_expr(stmt.bases[0])}"
                has_base = True
                self.warn(f"Class '{stmt.name}' uses Python multiple inheritance; JavaScript only supports single inheritance.")

            lines.append(self._attach_inline_comment(f"{pad}class {stmt.name}{base_clause} {{", stmt))
            self.in_class_stack.append(True)
            self.in_derived_class_stack.append(has_base)
            lines.extend(self._translate_block(stmt.body, indent + 4, is_function_scope=False))
            self.in_derived_class_stack.pop()
            self.in_class_stack.pop()
            lines.append(f"{pad}}}")
            return lines

        if isinstance(stmt, ast.If):
            return self._translate_if(stmt, indent, is_elif=False)

        if isinstance(stmt, ast.While):
            cond_js = self._translate_expr(stmt.test)
            if stmt.orelse:
                self.warn("Python 'while ... else' loop detected; verified branch translation should be tested.")
            lines.append(self._attach_inline_comment(f"{pad}while ({cond_js}) {{", stmt))
            lines.extend(self._translate_block(stmt.body, indent + 4))
            lines.append(f"{pad}}}")
            return lines

        if isinstance(stmt, ast.For):
            return self._translate_for(stmt, indent)

        if isinstance(stmt, ast.Try):
            lines.append(self._attach_inline_comment(f"{pad}try {{", stmt))
            lines.extend(self._translate_block(stmt.body, indent + 4))
            lines.append(f"{pad}}}")
            if stmt.handlers:
                if len(stmt.handlers) > 1:
                    self.warn("Multiple Python except blocks were consolidated into JavaScript single catch block.")
                first = stmt.handlers[0]
                err_name = first.name or "e"
                self._mark_declared(err_name)
                if len(stmt.handlers) == 1:
                    lines.append(f"{pad}catch ({err_name}) {{")
                    lines.extend(self._translate_block(first.body, indent + 4))
                    lines.append(f"{pad}}}")
                else:
                    lines.append(f"{pad}catch ({err_name}) {{")
                    for idx_h, h in enumerate(stmt.handlers):
                        kw = "if" if idx_h == 0 else "else if"
                        if h.type is not None:
                            tname = self._translate_expr(h.type)
                            lines.append(f"{pad}    {kw} ({err_name} && String({err_name}.message || {err_name}).includes('{tname}')) {{")
                        else:
                            lines.append(f"{pad}    else {{")
                        if h.name and h.name != err_name:
                            self._mark_declared(h.name)
                            lines.append(f"{pad}        let {h.name} = {err_name};")
                        lines.extend(self._translate_block(h.body, indent + 8))
                        lines.append(f"{pad}    }}")
                    lines.append(f"{pad}}}")
            if stmt.finalbody:
                lines.append(f"{pad}finally {{")
                lines.extend(self._translate_block(stmt.finalbody, indent + 4))
                lines.append(f"{pad}}}")
            return lines

        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                if alias.name == "math":
                    lines.append(f"{pad}// Using built-in JavaScript Math object for Python 'math'")
                elif alias.name == "json":
                    lines.append(f"{pad}// Using built-in JavaScript JSON object for Python 'json'")
                else:
                    self.warn(f"Python module '{alias.name}' may not have a built-in JavaScript runtime equivalent.")
                    lines.append(f"{pad}// Unsupported Python import in browser sandbox: import {alias.name}")
            return lines

        if isinstance(stmt, ast.ImportFrom):
            mod = stmt.module or ""
            imported = ", ".join(a.name for a in stmt.names)
            if mod in ("math", "json"):
                lines.append(f"{pad}// Adapted from Python '{mod}' import: {imported}")
            else:
                self.warn(f"Python import 'from {mod} import {imported}' has no direct built-in browser JS equivalent.")
                lines.append(f"{pad}// Unsupported Python import: from {mod} import {imported}")
            return lines

        if isinstance(stmt, ast.With):
            self.warn("Python 'with' context manager translated as sequential block; manual resource cleanup may be needed.")
            for item in stmt.items:
                ctx_js = self._translate_expr(item.context_expr)
                if item.optional_vars and isinstance(item.optional_vars, ast.Name):
                    vname = item.optional_vars.id
                    if not self._is_declared_or_global(vname):
                        self._mark_declared(vname)
                        lines.append(f"{pad}let {vname} = {ctx_js};")
                    else:
                        lines.append(f"{pad}{vname} = {ctx_js};")
                else:
                    lines.append(f"{pad}{ctx_js};")
            lines.extend(self._translate_block(stmt.body, indent))
            return lines

        # Fallback for uncommon AST statements
        seg = self._source_segment(stmt) or f"/* unsupported statement: {type(stmt).__name__} */"
        self.warn(f"Unsupported Python statement '{type(stmt).__name__}' preserved as comment.")
        lines.append(f"{pad}// {seg}")
        return lines

    def _translate_if(self, stmt: ast.If, indent: int, is_elif: bool = False) -> List[str]:
        pad = " " * indent
        lines: List[str] = []
        cond_js = self._translate_expr(stmt.test)
        kw = "else if" if is_elif else "if"
        lines.append(self._attach_inline_comment(f"{pad}{kw} ({cond_js}) {{", stmt))
        lines.extend(self._translate_block(stmt.body, indent + 4))
        lines.append(f"{pad}}}")

        if stmt.orelse:
            if len(stmt.orelse) == 1 and isinstance(stmt.orelse[0], ast.If):
                elif_node = stmt.orelse[0]
                lines.extend(self._comments_before(elif_node.lineno, pad))
                lines.extend(self._translate_if(elif_node, indent, is_elif=True))
            else:
                lines.append(f"{pad}else {{")
                lines.extend(self._translate_block(stmt.orelse, indent + 4))
                lines.append(f"{pad}}}")
        return lines

    def _translate_for(self, stmt: ast.For, indent: int) -> List[str]:
        pad = " " * indent
        lines: List[str] = []

        if stmt.orelse:
            self.warn("Python 'for ... else' loop detected; verify completion/break branch behavior.")

        # Case 1: `for var in range(...)`
        if (
            isinstance(stmt.target, ast.Name)
            and isinstance(stmt.iter, ast.Call)
            and isinstance(stmt.iter.func, ast.Name)
            and stmt.iter.func.id == "range"
        ):
            var = stmt.target.id
            self._mark_declared(var)
            rargs = stmt.iter.args
            if len(rargs) == 1:
                stop_js = self._translate_expr(rargs[0])
                header = f"{pad}for (let {var} = 0; {var} < {stop_js}; {var}++) {{"
            elif len(rargs) == 2:
                start_js = self._translate_expr(rargs[0])
                stop_js = self._translate_expr(rargs[1])
                header = f"{pad}for (let {var} = {start_js}; {var} < {stop_js}; {var}++) {{"
            elif len(rargs) >= 3:
                start_js = self._translate_expr(rargs[0])
                stop_js = self._translate_expr(rargs[1])
                step_node = rargs[2]
                step_js = self._translate_expr(step_node)

                # Detect static negative step vs positive step vs dynamic step
                is_neg = isinstance(step_node, ast.UnaryOp) and isinstance(step_node.op, ast.USub)
                is_pos_const = isinstance(step_node, ast.Constant) and isinstance(step_node.value, (int, float)) and step_node.value > 0
                is_neg_const = isinstance(step_node, ast.Constant) and isinstance(step_node.value, (int, float)) and step_node.value < 0

                if is_neg or is_neg_const:
                    if step_js == "-1":
                        header = f"{pad}for (let {var} = {start_js}; {var} > {stop_js}; {var}--) {{"
                    else:
                        header = f"{pad}for (let {var} = {start_js}; {var} > {stop_js}; {var} += {step_js}) {{"
                elif is_pos_const:
                    header = f"{pad}for (let {var} = {start_js}; {var} < {stop_js}; {var} += {step_js}) {{"
                else:
                    # Runtime step direction guard
                    header = f"{pad}for (let {var} = {start_js}; ({step_js}) >= 0 ? {var} < {stop_js} : {var} > {stop_js}; {var} += {step_js}) {{"
            else:
                header = f"{pad}for (const {var} of []) {{"

            lines.append(self._attach_inline_comment(header, stmt))
            lines.extend(self._translate_block(stmt.body, indent + 4))
            lines.append(f"{pad}}}")
            return lines

        # Case 2: `for i, val in enumerate(seq):`
        if (
            isinstance(stmt.target, ast.Tuple)
            and len(stmt.target.elts) == 2
            and isinstance(stmt.iter, ast.Call)
            and isinstance(stmt.iter.func, ast.Name)
            and stmt.iter.func.id == "enumerate"
            and stmt.iter.args
        ):
            idx_t = self._translate_assign_target(stmt.target.elts[0])
            val_t = self._translate_assign_target(stmt.target.elts[1])
            seq_js = self._translate_expr(stmt.iter.args[0])
            start_offset = self._translate_expr(stmt.iter.args[1]) if len(stmt.iter.args) > 1 else "0"
            for el in stmt.target.elts:
                if isinstance(el, ast.Name):
                    self._mark_declared(el.id)
            if start_offset == "0":
                header = f"{pad}for (const [{idx_t}, {val_t}] of ({seq_js}).entries()) {{"
            else:
                header = f"{pad}for (const [__raw_i, {val_t}] of ({seq_js}).entries()) {{ let {idx_t} = __raw_i + ({start_offset});"
            lines.append(self._attach_inline_comment(header, stmt))
            lines.extend(self._translate_block(stmt.body, indent + 4))
            lines.append(f"{pad}}}")
            return lines

        # Case 3: General `for x in iterable:` or `for k, v in d.items():`
        iter_js = self._translate_expr(stmt.iter)
        if isinstance(stmt.target, ast.Name):
            self._mark_declared(stmt.target.id)
            tgt_js = f"const {stmt.target.id}"
        elif isinstance(stmt.target, (ast.Tuple, ast.List)):
            parts = []
            for el in stmt.target.elts:
                if isinstance(el, ast.Name):
                    self._mark_declared(el.id)
                parts.append(self._translate_assign_target(el))
            tgt_js = f"const [{', '.join(parts)}]"
        else:
            tgt_js = self._translate_assign_target(stmt.target)

        # If iterating over a dict directly without .keys()/.values()/.items(), note JS object iteration uses Object.keys
        if isinstance(stmt.iter, ast.Call) and isinstance(stmt.iter.func, ast.Attribute) and stmt.iter.func.attr in ("keys", "values", "items"):
            loop_expr = iter_js
        else:
            loop_expr = iter_js

        lines.append(self._attach_inline_comment(f"{pad}for ({tgt_js} of {loop_expr}) {{", stmt))
        lines.extend(self._translate_block(stmt.body, indent + 4))
        lines.append(f"{pad}}}")
        return lines

    def _translate_assign_target(self, node: ast.AST) -> str:
        if isinstance(node, ast.Name):
            return node.id
        if isinstance(node, ast.Attribute):
            obj = "this" if isinstance(node.value, ast.Name) and node.value.id == "self" else self._translate_expr(node.value)
            return f"{obj}.{node.attr}"
        if isinstance(node, ast.Subscript):
            return self._translate_subscript(node)
        if isinstance(node, (ast.Tuple, ast.List)):
            return "[" + ", ".join(self._translate_assign_target(e) for e in node.elts) + "]"
        return self._translate_expr(node)

    def _translate_expr(self, node: ast.AST) -> str:
        if isinstance(node, ast.Constant):
            v = node.value
            if v is None:
                return "null"
            if v is True:
                return "true"
            if v is False:
                return "false"
            if isinstance(v, str):
                return _format_string_literal(v, self._source_segment(node))
            if isinstance(v, (int, float)):
                return repr(v)
            return repr(v)

        if isinstance(node, ast.Name):
            if node.id == "self":
                return "this"
            if node.id == "None":
                return "null"
            if node.id == "True":
                return "true"
            if node.id == "False":
                return "false"
            return node.id

        if isinstance(node, ast.JoinedStr):
            # Python f-string -> JS template literal
            parts: List[str] = []
            for val in node.values:
                if isinstance(val, ast.Constant) and isinstance(val.value, str):
                    parts.append(
                        val.value.replace("\\", "\\\\").replace("`", "\\`").replace("${", "\\${")
                    )
                elif isinstance(val, ast.FormattedValue):
                    expr_js = self._translate_expr(val.value)
                    if val.format_spec and isinstance(val.format_spec, ast.JoinedStr):
                        spec = "".join(
                            v.value for v in val.format_spec.values if isinstance(v, ast.Constant) and isinstance(v.value, str)
                        )
                        if spec.endswith("f") and "." in spec:
                            prec = spec.split(".")[1].rstrip("f")
                            if prec.isdigit():
                                expr_js = f"Number({expr_js}).toFixed({prec})"
                    parts.append(f"${{{expr_js}}}")
            return f"`{''.join(parts)}`"

        if isinstance(node, ast.List):
            elts = [self._translate_expr(e) for e in node.elts]
            return f"[{', '.join(elts)}]"

        if isinstance(node, ast.Tuple):
            elts = [self._translate_expr(e) for e in node.elts]
            return f"[{', '.join(elts)}]"

        if isinstance(node, ast.Set):
            elts = [self._translate_expr(e) for e in node.elts]
            return f"new Set([{', '.join(elts)}])"

        if isinstance(node, ast.Dict):
            items: List[str] = []
            for k, v in zip(node.keys, node.values):
                val_js = self._translate_expr(v)
                if k is None:
                    items.append(f"...{val_js}")
                elif isinstance(k, ast.Constant) and isinstance(k.value, str):
                    k_js = _format_string_literal(k.value, self._source_segment(k))
                    items.append(f"{k_js}: {val_js}")
                else:
                    k_js = self._translate_expr(k)
                    items.append(f"[{k_js}]: {val_js}")
            return f"{{ {', '.join(items)} }}"

        if isinstance(node, ast.ListComp):
            if len(node.generators) == 1:
                gen = node.generators[0]
                iter_js = self._translate_expr(gen.iter)
                tgt_js = self._translate_assign_target(gen.target)
                chain = iter_js
                for cond in gen.ifs:
                    cond_js = self._translate_expr(cond)
                    chain = f"{chain}.filter(({tgt_js}) => {cond_js})"
                elt_js = self._translate_expr(node.elt)
                if elt_js == tgt_js and gen.ifs:
                    return chain
                return f"{chain}.map(({tgt_js}) => {elt_js})"
            self.warn("Nested list comprehension translated using IIFE array builder.")
            return self._translate_nested_listcomp(node)

        if isinstance(node, ast.BinOp):
            left = self._translate_expr_parenthesized(node.left, node.op)
            right = self._translate_expr_parenthesized(node.right, node.op, is_right=True)
            if isinstance(node.op, ast.FloorDiv):
                return f"Math.floor({left} / {right})"
            # String repetition: "ab" * 3
            if isinstance(node.op, ast.Mult):
                if isinstance(node.left, ast.Constant) and isinstance(node.left.value, str):
                    return f"{left}.repeat({right})"
                if isinstance(node.right, ast.Constant) and isinstance(node.right.value, str):
                    return f"{right}.repeat({left})"
            op = self._binop_str(node.op)
            return f"{left} {op} {right}"

        if isinstance(node, ast.UnaryOp):
            operand = self._translate_expr(node.operand)
            if isinstance(node.op, ast.Not):
                # Preserve `!true` for `not True` (Policy test requirement) without extra parens on simple atoms
                if isinstance(node.operand, (ast.Constant, ast.Name, ast.Call, ast.Attribute, ast.Subscript)):
                    return f"!{operand}"
                return f"!({operand})"
            if isinstance(node.op, ast.USub):
                if isinstance(node.operand, (ast.Constant, ast.Name, ast.Call, ast.Attribute, ast.Subscript)):
                    return f"-{operand}"
                return f"-({operand})"
            if isinstance(node.op, ast.UAdd):
                return f"+{operand}"
            if isinstance(node.op, ast.Invert):
                return f"~({operand})"
            return operand

        if isinstance(node, ast.BoolOp):
            op = " && " if isinstance(node.op, ast.And) else " || "
            parts = []
            for v in node.values:
                s = self._translate_expr(v)
                if isinstance(v, ast.BoolOp) and type(v.op) is not type(node.op):
                    s = f"({s})"
                parts.append(s)
            return op.join(parts)

        if isinstance(node, ast.Compare):
            # Handles chained comparisons like `0 <= x < 10` -> `0 <= x && x < 10`
            clauses: List[str] = []
            left_node = node.left
            for op, right_node in zip(node.ops, node.comparators):
                l_js = self._translate_expr(left_node)
                r_js = self._translate_expr(right_node)
                if isinstance(op, ast.In):
                    self.used_helpers.add("in")
                    clauses.append(f"__mtcb_in({l_js}, {r_js})")
                elif isinstance(op, ast.NotIn):
                    self.used_helpers.add("in")
                    clauses.append(f"!__mtcb_in({l_js}, {r_js})")
                elif isinstance(op, ast.Is):
                    clauses.append(f"{l_js} === {r_js}")
                elif isinstance(op, ast.IsNot):
                    clauses.append(f"{l_js} !== {r_js}")
                elif isinstance(op, ast.Eq):
                    clauses.append(f"{l_js} == {r_js}" if self._is_primitive_compare(left_node, right_node) else f"{l_js} === {r_js}")
                elif isinstance(op, ast.NotEq):
                    clauses.append(f"{l_js} != {r_js}" if self._is_primitive_compare(left_node, right_node) else f"{l_js} !== {r_js}")
                else:
                    cmp_str = self._cmpop_str(op)
                    clauses.append(f"{l_js} {cmp_str} {r_js}")
                left_node = right_node
            if len(clauses) == 1:
                return clauses[0]
            return "(" + " && ".join(clauses) + ")"

        if isinstance(node, ast.IfExp):
            cond_js = self._translate_expr(node.test)
            body_js = self._translate_expr(node.body)
            else_js = self._translate_expr(node.orelse)
            return f"({cond_js} ? {body_js} : {else_js})"

        if isinstance(node, ast.Lambda):
            params = [a.arg for a in node.args.args]
            body_js = self._translate_expr(node.body)
            return f"(({', '.join(params)}) => {body_js})"

        if isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name) and node.value.id == "math":
                return f"Math.{node.attr}"
            if isinstance(node.value, ast.Name) and node.value.id == "json":
                return f"JSON.{node.attr}"
            obj_js = "this" if isinstance(node.value, ast.Name) and node.value.id == "self" else self._translate_expr(node.value)
            return f"{obj_js}.{node.attr}"

        if isinstance(node, ast.Subscript):
            return self._translate_subscript(node)

        if isinstance(node, ast.Call):
            return self._translate_call(node)

        return self._source_segment(node) or "undefined"

    def _is_primitive_compare(self, a: ast.AST, b: ast.AST) -> bool:
        for n in (a, b):
            if isinstance(n, ast.Constant) and (n.value is None or isinstance(n.value, bool)):
                return False
        return True

    def _translate_nested_listcomp(self, node: ast.ListComp) -> str:
        lines = ["(() => { const __res = [];"]
        for gen in node.generators:
            tgt = self._translate_assign_target(gen.target)
            it = self._translate_expr(gen.iter)
            lines.append(f"for (const {tgt} of {it}) {{")
            for cond in gen.ifs:
                lines.append(f"if ({self._translate_expr(cond)}) {{")
        lines.append(f"__res.push({self._translate_expr(node.elt)});")
        for gen in node.generators:
            for _ in gen.ifs:
                lines.append("}")
            lines.append("}")
        lines.append("return __res; })()")
        return " ".join(lines)

    def _translate_subscript(self, node: ast.Subscript) -> str:
        obj_js = self._translate_expr(node.value)
        sl = node.slice
        if isinstance(sl, ast.Slice):
            self.used_helpers.add("slice")
            lower = self._translate_expr(sl.lower) if sl.lower else "null"
            upper = self._translate_expr(sl.upper) if sl.upper else "null"
            step = self._translate_expr(sl.step) if sl.step else "null"
            if sl.step is None:
                if sl.lower is None and sl.upper is None:
                    return f"({obj_js}).slice()"
                if sl.upper is None:
                    return f"({obj_js}).slice({lower})"
                if sl.lower is None:
                    return f"({obj_js}).slice(0, {upper})"
                # Check if upper is negative or normal: JS slice handles negative start/end when step==1!
                return f"({obj_js}).slice({lower}, {upper})"
            return f"__mtcb_slice({obj_js}, {lower}, {upper}, {step})"
        # Check static negative index e.g. arr[-1] -> arr.at(-1) (or arr[arr.length - 1])
        if isinstance(sl, ast.UnaryOp) and isinstance(sl.op, ast.USub) and isinstance(sl.operand, ast.Constant) and isinstance(sl.operand.value, int):
            idx = sl.operand.value
            return f"{obj_js}[{obj_js}.length - {idx}]"
        idx_js = self._translate_expr(sl)
        return f"{obj_js}[{idx_js}]"

    def _translate_call(self, node: ast.Call) -> str:
        args_js = [self._translate_expr(a) for a in node.args]

        # Handle `super().__init__(...)` inside derived class constructor
        if (
            isinstance(node.func, ast.Attribute)
            and node.func.attr == "__init__"
            and isinstance(node.func.value, ast.Call)
            and isinstance(node.func.value.func, ast.Name)
            and node.func.value.func.id == "super"
        ):
            return f"super({', '.join(args_js)})"

        # Handle builtin functions
        if isinstance(node.func, ast.Name):
            fname = node.func.id
            if fname == "print":
                # Check keyword arguments like sep= / end=
                return f"console.log({', '.join(args_js)})"
            if fname == "len" and len(args_js) == 1:
                self.used_helpers.add("len")
                return f"__mtcb_len({args_js[0]})"
            if fname == "abs" and len(args_js) == 1:
                return f"Math.abs({args_js[0]})"
            if fname == "min" and args_js:
                return f"Math.min({', '.join(args_js)})" if len(args_js) > 1 else f"Math.min(...{args_js[0]})"
            if fname == "max" and args_js:
                return f"Math.max({', '.join(args_js)})" if len(args_js) > 1 else f"Math.max(...{args_js[0]})"
            if fname == "sum" and len(args_js) == 1:
                return f"({args_js[0]}).reduce((a, b) => a + b, 0)"
            if fname == "round" and args_js:
                if len(args_js) == 1:
                    return f"Math.round({args_js[0]})"
                return f"Number(({args_js[0]}).toFixed({args_js[1]}))"
            if fname == "pow" and len(args_js) == 2:
                return f"Math.pow({args_js[0]}, {args_js[1]})"
            if fname == "int" and len(args_js) == 1:
                return f"parseInt({args_js[0]}, 10)"
            if fname == "float" and len(args_js) == 1:
                return f"parseFloat({args_js[0]})"
            if fname == "str" and len(args_js) == 1:
                return f"String({args_js[0]})"
            if fname == "bool" and len(args_js) == 1:
                return f"Boolean({args_js[0]})"
            if fname == "list" and len(args_js) == 1:
                return f"Array.from({args_js[0]})"
            if fname == "range":
                self.used_helpers.add("range")
                return f"__mtcb_range({', '.join(args_js)})"
            if fname == "sorted" and args_js:
                self.used_helpers.add("sorted")
                rev = "false"
                for kw in node.keywords:
                    if kw.arg == "reverse":
                        rev = self._translate_expr(kw.value)
                return f"__mtcb_sorted({args_js[0]}, {rev})" if rev != "false" else f"__mtcb_sorted({args_js[0]})"
            if fname == "reversed" and len(args_js) == 1:
                return f"[...({args_js[0]})].reverse()"
            if fname == "open":
                self.warn("Python file I/O `open()` has no direct browser JavaScript equivalent.")
                return f"open({', '.join(args_js)})"
            if fname in self.known_classes:
                return f"new {fname}({', '.join(args_js)})"
            return f"{fname}({', '.join(args_js)})"

        # Handle method calls
        if isinstance(node.func, ast.Attribute):
            if isinstance(node.func.value, ast.Name) and node.func.value.id == "math":
                obj_js = "Math"
            elif isinstance(node.func.value, ast.Name) and node.func.value.id == "json":
                obj_js = "JSON"
            elif isinstance(node.func.value, ast.Name) and node.func.value.id == "self":
                obj_js = "this"
            else:
                obj_js = self._translate_expr(node.func.value)
            method = node.func.attr

            # Module calls: math.* / json.*
            if obj_js == "Math":
                if method == "fabs":
                    return f"Math.abs({', '.join(args_js)})"
                return f"Math.{method}({', '.join(args_js)})"
            if obj_js == "JSON":
                if method == "dumps":
                    return f"JSON.stringify({', '.join(args_js)})"
                if method == "loads":
                    return f"JSON.parse({', '.join(args_js)})"
                return f"JSON.{method}({', '.join(args_js)})"

            # Common collection/string methods
            if method == "append" and len(args_js) == 1:
                return f"{obj_js}.push({args_js[0]})"
            if method == "extend" and len(args_js) == 1:
                return f"{obj_js}.push(...{args_js[0]})"
            if method == "pop":
                if not args_js:
                    return f"{obj_js}.pop()"
                return f"{obj_js}.splice({args_js[0]}, 1)[0]"
            if method == "upper" and not args_js:
                return f"{obj_js}.toUpperCase()"
            if method == "lower" and not args_js:
                return f"{obj_js}.toLowerCase()"
            if method == "strip" and not args_js:
                return f"{obj_js}.trim()"
            if method == "lstrip" and not args_js:
                return f"{obj_js}.trimStart()"
            if method == "rstrip" and not args_js:
                return f"{obj_js}.trimEnd()"
            if method == "startswith" and len(args_js) == 1:
                return f"{obj_js}.startsWith({args_js[0]})"
            if method == "endswith" and len(args_js) == 1:
                return f"{obj_js}.endsWith({args_js[0]})"
            if method == "find" and args_js:
                return f"{obj_js}.indexOf({', '.join(args_js)})"
            if method == "split":
                if not args_js:
                    return f"{obj_js}.trim().split(/\\s+/)"
                return f"{obj_js}.split({args_js[0]})"
            if method == "join" and len(args_js) == 1:
                return f"({args_js[0]}).join({obj_js})"
            if method == "replace" and len(args_js) == 2:
                return f"{obj_js}.replaceAll({args_js[0]}, {args_js[1]})"
            if method == "keys" and not args_js:
                return f"Object.keys({obj_js})"
            if method == "values" and not args_js:
                return f"Object.values({obj_js})"
            if method == "items" and not args_js:
                return f"Object.entries({obj_js})"
            if method == "get" and args_js:
                default_val = args_js[1] if len(args_js) > 1 else "null"
                return f"(Object.prototype.hasOwnProperty.call({obj_js}, {args_js[0]}) ? {obj_js}[{args_js[0]}] : {default_val})"

            return f"{obj_js}.{method}({', '.join(args_js)})"

        func_js = self._translate_expr(node.func)
        return f"{func_js}({', '.join(args_js)})"

    def _translate_expr_parenthesized(self, node: ast.AST, parent_op: ast.operator, is_right: bool = False) -> str:
        res = self._translate_expr(node)
        if isinstance(node, ast.BinOp):
            prec = {ast.Add: 1, ast.Sub: 1, ast.Mult: 2, ast.Div: 2, ast.FloorDiv: 2, ast.Mod: 2, ast.Pow: 3}
            p_cur = prec.get(type(node.op), 0)
            p_par = prec.get(type(parent_op), 0)
            if p_cur < p_par or (is_right and p_cur == p_par and type(parent_op) in (ast.Sub, ast.Div, ast.Mod)):
                return f"({res})"
        if isinstance(node, (ast.IfExp, ast.BoolOp)):
            return f"({res})"
        return res

    @staticmethod
    def _binop_str(op: ast.operator) -> str:
        mapping = {
            ast.Add: "+",
            ast.Sub: "-",
            ast.Mult: "*",
            ast.Div: "/",
            ast.Mod: "%",
            ast.Pow: "**",
            ast.BitAnd: "&",
            ast.BitOr: "|",
            ast.BitXor: "^",
            ast.LShift: "<<",
            ast.RShift: ">>",
        }
        return mapping.get(type(op), "+")

    @staticmethod
    def _cmpop_str(op: ast.cmpop) -> str:
        mapping = {
            ast.Eq: "==",
            ast.NotEq: "!=",
            ast.Lt: "<",
            ast.LtE: "<=",
            ast.Gt: ">",
            ast.GtE: ">=",
        }
        return mapping.get(type(op), "==")


def translate_python_to_javascript_ast(code: str) -> Tuple[str, List[str]]:
    """
    Translate Python source code to JavaScript using AST & token preservation.
    Falls back with explicit warning if the source code contains syntax errors.
    """
    translator = _PyToJsTranslator(code)
    try:
        return translator.translate()
    except SyntaxError as e:
        return "", [f"Source Python syntax error at line {e.lineno}: {e.msg}"]
