"""
Structured JavaScript to Python Faithful Code Translator for MTCB.

Uses lexical tokenization and balanced delimiter parsing (strings, template
literals, comments, multi-line expressions, object literals vs code blocks) to:
- Preserve statements, nesting, scope, execution order, comments, and bugs
- Handle functions, arrow functions, classes/constructors/methods, loops (positive
  and negative steps, for-of, for-in, do-while), switch/case, try/catch/finally,
  ternary expressions, unquoted object keys, and template literals
- Never emit silent broken syntax for multi-line structures or empty blocks
"""

import re
from dataclasses import dataclass
from typing import List, Optional, Set, Tuple


@dataclass
class _CommentPlace:
    text: str
    indent_delta: int = 0


def _mask_js_strings_and_comments(code: str) -> Tuple[str, List[str]]:
    """
    Scan JS source sequentially and replace string literals, template literals,
    and comments with opaque tokens so structural parsing never touches string content
    or comments.
    """
    tokens: List[str] = []
    out: List[str] = []
    i = 0
    n = len(code)

    while i < n:
        ch = code[i]
        nxt = code[i + 1] if i + 1 < n else ""

        # Single-line comment
        if ch == "/" and nxt == "/":
            end = code.find("\n", i)
            if end == -1:
                end = n
            idx = len(tokens)
            tokens.append(code[i:end])
            out.append(f"__CMT_LINE_{idx}__")
            i = end
            continue

        # Multi-line comment
        if ch == "/" and nxt == "*":
            end = code.find("*/", i + 2)
            end = n if end == -1 else end + 2
            idx = len(tokens)
            tokens.append(code[i:end])
            out.append(f"__CMT_BLK_{idx}__")
            i = end
            continue

        # Single or double quoted string
        if ch in ('"', "'"):
            q = ch
            j = i + 1
            while j < n:
                if code[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if code[j] == q:
                    j += 1
                    break
                j += 1
            idx = len(tokens)
            tokens.append(code[i:j])
            out.append(f"__STR_{idx}__")
            i = j
            continue

        # Template literal `...${expr}...`
        if ch == "`":
            j = i + 1
            brace_depth = 0
            while j < n:
                if code[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if code[j] == "$" and j + 1 < n and code[j + 1] == "{":
                    brace_depth += 1
                    j += 2
                    continue
                if brace_depth > 0:
                    if code[j] == "{":
                        brace_depth += 1
                    elif code[j] == "}":
                        brace_depth -= 1
                    j += 1
                    continue
                if code[j] == "`":
                    j += 1
                    break
                j += 1
            idx = len(tokens)
            tokens.append(code[i:j])
            out.append(f"__TPL_{idx}__")
            i = j
            continue

        out.append(ch)
        i += 1

    return "".join(out), tokens


def _split_top_level_args(expr: str, sep: str = ",") -> List[str]:
    """Split a string by `sep` at bracket depth 0 (outside (), [], {})."""
    parts: List[str] = []
    cur: List[str] = []
    depth_paren = 0
    depth_brack = 0
    depth_brace = 0
    for ch in expr:
        if ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "[":
            depth_brack += 1
        elif ch == "]":
            depth_brack = max(0, depth_brack - 1)
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace = max(0, depth_brace - 1)

        if ch == sep and depth_paren == 0 and depth_brack == 0 and depth_brace == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    tail = "".join(cur).strip()
    if tail or parts:
        parts.append(tail)
    return parts


def _find_matching(s: str, start: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    for idx in range(start, len(s)):
        if s[idx] == open_ch:
            depth += 1
        elif s[idx] == close_ch:
            depth -= 1
            if depth == 0:
                return idx
    return -1


def _strip_outer_parens(s: str) -> str:
    s = s.strip()
    while s.startswith("(") and s.endswith(")"):
        if _find_matching(s, 0, "(", ")") == len(s) - 1:
            s = s[1:-1].strip()
        else:
            break
    return s


def _normalize_multiline_js(masked: str) -> str:
    """
    Collapse multi-line statements whose parentheses/brackets or object literals span lines,
    and normalize `} else {` / `} catch (...) {` / single-statement `if (c) stmt;` onto
    clean parseable lines.
    """
    out_lines: List[str] = []
    buf: List[str] = []
    paren_depth = 0
    brack_depth = 0
    # Track braces that belong to object expressions vs control/function blocks
    brace_is_expr_stack: List[bool] = []

    raw_lines = masked.splitlines()
    for raw in raw_lines:
        stripped = raw.strip()
        if not stripped:
            if paren_depth == 0 and brack_depth == 0 and not any(brace_is_expr_stack):
                out_lines.append("")
            continue

        # Separate trailing line comment before inspecting delimiters
        cmt_suffix = ""
        m_cmt = re.search(r"(__CMT_(?:LINE|BLK)_\d+__)\s*$", stripped)
        code_only = stripped
        if m_cmt:
            code_only = stripped[: m_cmt.start()].strip()
            cmt_suffix = m_cmt.group(1)

        if not code_only and cmt_suffix:
            if paren_depth == 0 and brack_depth == 0 and not any(brace_is_expr_stack):
                out_lines.append(cmt_suffix)
            continue

        # Count delimiters on this line
        prev_paren = paren_depth
        prev_brack = brack_depth
        for idx, ch in enumerate(code_only):
            if ch == "(":
                paren_depth += 1
            elif ch == ")":
                paren_depth = max(0, paren_depth - 1)
            elif ch == "[":
                brack_depth += 1
            elif ch == "]":
                brack_depth = max(0, brack_depth - 1)
            elif ch == "{":
                # Heuristic: inside `(...)` or `[...]` OR preceded by `=`, `return`, `:`, `,`, `?`, `(` -> object literal!
                before = code_only[:idx].rstrip()
                is_expr = (
                    paren_depth > 0
                    or brack_depth > 0
                    or bool(re.search(r"(?:=|return|:|,|\?|\(|\[)$", before))
                )
                brace_is_expr_stack.append(is_expr)
            elif ch == "}":
                if brace_is_expr_stack:
                    brace_is_expr_stack.pop()

        buf.append(stripped)

        in_expr_brace = any(brace_is_expr_stack)
        # Keep accumulating if inside unclosed (), [], object literal {}, or line ends with binary continuation
        ends_with_cont = bool(re.search(r"(?:\+|\-|\*|/|&&|\|\||\?|,|:)$", code_only)) and not code_only.endswith(":")
        if paren_depth == 0 and brack_depth == 0 and not in_expr_brace and not ends_with_cont:
            joined = " ".join(buf)
            out_lines.append(joined)
            buf = []

    if buf:
        out_lines.append(" ".join(buf))

    return "\n".join(out_lines)


class _JsToPyTranslator:
    def __init__(self, code: str):
        self.raw_code = code
        self.warnings: List[str] = []
        self.needs_math = False
        self.needs_json = False
        self.needs_sys = False
        self.known_classes: Set[str] = set()
        self.dict_vars: Set[str] = set()
        self.tokens: List[str] = []

    def warn(self, msg: str) -> None:
        if msg not in self.warnings:
            self.warnings.append(msg)

    def _restore_token(self, tok: str) -> str:
        """Restore a masked string/template/comment token to Python syntax."""
        m_str = re.fullmatch(r"__STR_(\d+)__", tok)
        if m_str:
            raw = self.tokens[int(m_str.group(1))]
            if "\n" in raw and not raw.startswith('"""'):
                inner = raw[1:-1]
                return f'"""{inner}"""'
            return raw

        m_tpl = re.fullmatch(r"__TPL_(\d+)__", tok)
        if m_tpl:
            raw = self.tokens[int(m_tpl.group(1))]
            return self._convert_template_literal(raw)

        m_cmt = re.fullmatch(r"__CMT_(?:LINE|BLK)_(\d+)__", tok)
        if m_cmt:
            raw = self.tokens[int(m_cmt.group(1))]
            if raw.startswith("//"):
                return "#" + raw[2:]
            inner = raw[2:-2].strip()
            return "\n".join(f"# {ln.strip()}" if ln.strip() else "#" for ln in inner.splitlines())

        return tok

    def _convert_template_literal(self, raw: str) -> str:
        inner = raw[1:-1]
        out: List[str] = []
        has_expr = False
        i = 0
        n = len(inner)
        while i < n:
            if inner[i] == "\\" and i + 1 < n:
                out.append(inner[i : i + 2])
                i += 2
                continue
            if inner[i] == "$" and i + 1 < n and inner[i + 1] == "{":
                has_expr = True
                # Find matching '}'
                j = i + 2
                depth = 1
                while j < n and depth > 0:
                    if inner[j] == "{":
                        depth += 1
                    elif inner[j] == "}":
                        depth -= 1
                    j += 1
                expr_raw = inner[i + 2 : j - 1]
                expr_py = self._translate_expr_raw(expr_raw)
                out.append(f"{{{expr_py}}}")
                i = j
                continue
            if inner[i] == '"':
                out.append('\\"')
            elif inner[i] == "{" or inner[i] == "}":
                out.append(inner[i] * 2)
            else:
                out.append(inner[i])
            i += 1
        prefix = "f" if has_expr else ""
        content = "".join(out)
        if "\n" in content:
            return f'{prefix}"""{content}"""'
        return f'{prefix}"{content}"'

    def _unmask_all(self, s: str) -> str:
        pattern = re.compile(r"__(?:STR|TPL|CMT_LINE|CMT_BLK)_(\d+)__")
        # Run replacement carefully on each token match
        return pattern.sub(lambda m: self._restore_token(m.group(0)), s)

    def translate(self) -> Tuple[str, List[str]]:
        masked, tokens = _mask_js_strings_and_comments(self.raw_code)
        self.tokens = tokens

        # Pre-collect class names so `new ClassName(...)` converts cleanly
        for m in re.finditer(r"\bclass\s+([a-zA-Z_]\w*)", masked):
            self.known_classes.add(m.group(1))

        normalized = _normalize_multiline_js(masked)
        lines = normalized.splitlines()

        out_lines: List[str] = []
        indent = 0
        # Stack tracks block types: 'class', 'switch', 'block', 'do', 'for_while'
        block_stack: List[str] = []
        # Track number of statements emitted inside current block to insert `pass` for empty blocks
        block_stmt_counts: List[int] = []
        # Track pending loop update statement for fallback C-for -> while conversions
        loop_update_stack: List[Optional[str]] = []
        # Track pending switch variable & first-case state
        switch_var_stack: List[Tuple[str, bool]] = []  # (expr, first_case_seen)

        def emit(line: str, count_stmt: bool = True) -> None:
            out_lines.append(line)
            if count_stmt and block_stmt_counts and not line.strip().startswith("#") and line.strip() != "":
                block_stmt_counts[-1] += 1

        def close_block() -> int:
            nonlocal indent
            if block_stack and block_stack[-1] == "for_while" and loop_update_stack:
                upd = loop_update_stack.pop()
                if upd:
                    emit((" " * indent) + upd, count_stmt=True)
            elif loop_update_stack:
                loop_update_stack.pop()

            if block_stmt_counts and block_stmt_counts[-1] == 0:
                emit((" " * indent) + "pass", count_stmt=False)
            if block_stmt_counts:
                block_stmt_counts.pop()
            if block_stack:
                kind = block_stack.pop()
                if kind == "switch":
                    if switch_var_stack:
                        _, seen_case = switch_var_stack.pop()
                        if seen_case:
                            # Switch itself didn't add +4 indent; only the active case/default added +4
                            indent = max(0, indent - 4)
                    return indent
            indent = max(0, indent - 4)
            return indent

        for raw_line in lines:
            stripped = raw_line.strip()
            if not stripped:
                out_lines.append("")
                continue

            # Split inline comment at end of line if present
            comment_part = ""
            m_end_cmt = re.search(r"(__CMT_(?:LINE|BLK)_\d+__)\s*$", stripped)
            if m_end_cmt:
                comment_tok = m_end_cmt.group(1)
                stripped = stripped[: m_end_cmt.start()].strip()
                comment_part = self._restore_token(comment_tok)

            if not stripped:
                pad = " " * indent
                for cl in comment_part.splitlines():
                    out_lines.append(f"{pad}{cl}")
                continue

            # Check `do { ... } while (cond);` closing brace
            m_do_while = re.match(r"^\}\s*while\s*\((.*)\)\s*;?$", stripped)
            if m_do_while:
                cond_py = self._translate_expr(m_do_while.group(1))
                pad = " " * indent
                emit(f"{pad}if not ({cond_py}):")
                emit(f"{pad}    break")
                close_block()
                continue

            # Check leading closing braces: `}`, `};`, `} else {`, `} else if (...) {`, `} catch (e) {`, `} finally {`
            while stripped.startswith("}"):
                was_do = block_stack and block_stack[-1] == "do"
                close_block()
                stripped = stripped[1:].lstrip()
                if stripped.startswith(";"):
                    stripped = stripped[1:].lstrip()
                if not stripped:
                    break
                # Stop popping if it's `} else ...` / `} catch ...` / `} finally ...`
                if re.match(r"^(?:else\b|catch\b|finally\b)", stripped):
                    break

            if not stripped:
                if comment_part:
                    pad = " " * indent
                    out_lines.append(f"{pad}{comment_part}")
                continue

            pad = " " * indent

            # Strip trailing semicolon
            if stripped.endswith(";"):
                stripped = stripped[:-1].strip()

            # Check single-line block statements like `if (x > 0) return true;`
            m_single_if = re.match(r"^if\s*\(", stripped)
            if m_single_if and "{" not in stripped:
                close_p = _find_matching(stripped, stripped.index("("), "(", ")")
                if close_p != -1 and close_p < len(stripped) - 1:
                    cond_raw = stripped[stripped.index("(") + 1 : close_p]
                    rest_stmt = stripped[close_p + 1 :].strip()
                    cond_py = self._translate_expr(cond_raw)
                    emit(f"{pad}if {cond_py}:")
                    rest_py = self._translate_simple_statement(rest_stmt)
                    if comment_part:
                        emit(f"{pad}    {rest_py}  {comment_part}")
                    else:
                        emit(f"{pad}    {rest_py}")
                    continue

            # Switch statement cases
            if block_stack and block_stack[-1] == "switch":
                m_case = re.match(r"^case\s+(.*?):(?:\s*(.*))?$", stripped)
                m_default = re.match(r"^default\s*:(?:\s*(.*))?$", stripped)
                if m_case or m_default:
                    sw_var, seen_case = switch_var_stack[-1]
                    if seen_case:
                        # Close previous case indent
                        indent = max(0, indent - 4)
                        pad = " " * indent
                    if m_case:
                        case_val = self._translate_expr(m_case.group(1))
                        kw = "if" if not seen_case else "elif"
                        emit(f"{pad}{kw} {sw_var} == {case_val}:")
                        switch_var_stack[-1] = (sw_var, True)
                        indent += 4
                        block_stmt_counts[-1] += 1
                        inline_body = (m_case.group(2) or "").strip()
                        if inline_body and inline_body != "break":
                            emit(f"{' ' * indent}{self._translate_simple_statement(inline_body)}")
                        continue
                    else:
                        emit(f"{pad}else:")
                        switch_var_stack[-1] = (sw_var, True)
                        indent += 4
                        block_stmt_counts[-1] += 1
                        inline_body = (m_default.group(1) or "").strip()
                        if inline_body and inline_body != "break":
                            emit(f"{' ' * indent}{self._translate_simple_statement(inline_body)}")
                        continue
                if stripped == "break":
                    continue

            # Handle single-line arrow function assigned to var: `const f = (x) => { ... }`
            m_arrow_block = re.match(
                r"^(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_]\w*)\s*=\s*(async\s+)?(?:\(([^)]*)\)|([a-zA-Z_]\w*))\s*=>\s*\{$",
                stripped,
            )
            if m_arrow_block:
                fname = m_arrow_block.group(1)
                is_async = "async " if m_arrow_block.group(2) else ""
                raw_params = m_arrow_block.group(3) if m_arrow_block.group(3) is not None else m_arrow_block.group(4)
                py_params = self._translate_params(raw_params or "")
                line = f"{pad}{is_async}def {fname}({py_params}):"
                if comment_part:
                    line = f"{line}  {comment_part}"
                emit(line)
                block_stack.append("block")
                loop_update_stack.append(None)
                block_stmt_counts.append(0)
                indent += 4
                continue

            # Detect block opening `{` at end of line (that isn't an inline `{}` empty object or dict literal)
            opens_block = False
            if stripped.endswith("{") and not re.search(r"(?:=|return|:|,)\s*\{$", stripped):
                opens_block = True
                stripped_header = stripped[:-1].strip()
            else:
                stripped_header = stripped

            if opens_block:
                header_py = self._translate_block_header(stripped_header, block_stack, switch_var_stack)
                if header_py is not None:
                    line = f"{pad}{header_py}"
                    if comment_part:
                        line = f"{line}  {comment_part}"
                    emit(line)
                    if stripped_header.startswith("class "):
                        block_stack.append("class")
                        indent += 4
                    elif stripped_header.startswith("switch"):
                        block_stack.append("switch")
                        # Do not add +4 here; case/default handlers indent their own bodies +4
                    elif stripped_header == "do":
                        block_stack.append("do")
                        indent += 4
                    else:
                        block_stack.append("block")
                        indent += 4
                    loop_update_stack.append(None)
                    block_stmt_counts.append(0)
                    continue

                # Handle complex C-style `for (init; cond; update) { ... }` via `while`
                m_for_c = re.match(r"^for\s*\(\s*(?:let|var|const)?\s*([^;]+);\s*([^;]+);\s*([^)]+)\s*\)$", stripped_header)
                if m_for_c:
                    init_s, cond_s, upd_s = m_for_c.group(1).strip(), m_for_c.group(2).strip(), m_for_c.group(3).strip()
                    emit(f"{pad}{self._translate_simple_statement(init_s)}")
                    emit(f"{pad}while {self._translate_expr(cond_s)}:")
                    block_stack.append("for_while")
                    loop_update_stack.append(self._translate_simple_statement(upd_s))
                    block_stmt_counts.append(0)
                    indent += 4
                    continue

            # Handle inline one-line blocks like `if (x) { return y; }` or `function f() { return 1; }`
            if opens_block is False and "{" in stripped and stripped.endswith("}") and not re.search(r"^\s*(?:const|let|var|[a-zA-Z_]\w*\s*=|return\b)", stripped):
                brace_idx = stripped.index("{")
                hdr = stripped[:brace_idx].strip()
                inner = stripped[brace_idx + 1 : -1].strip()
                if re.match(r"^(?:if|else\s+if|else|while|for|function|async\s+function|try|catch|finally)\b", hdr):
                    header_py = self._translate_block_header(hdr, block_stack, switch_var_stack)
                    if header_py is not None:
                        emit(f"{pad}{header_py}")
                        if inner:
                            for sub in [s.strip() for s in inner.split(";") if s.strip()]:
                                emit(f"{pad}    {self._translate_simple_statement(sub)}")
                        else:
                            emit(f"{pad}    pass")
                        continue

            # Regular simple statement
            stmt_py = self._translate_simple_statement(stripped)
            if comment_part:
                line = f"{pad}{stmt_py}  {comment_part}" if stmt_py else f"{pad}{comment_part}"
            else:
                line = f"{pad}{stmt_py}"
            emit(line)

        while block_stack:
            close_block()

        # Prepend required imports (only if not already present)
        imports: List[str] = []
        joined_body = "\n".join(out_lines)
        if self.needs_math and not re.search(r"^\s*import\s+math\b", joined_body, flags=re.MULTILINE):
            imports.append("import math")
        if self.needs_json and not re.search(r"^\s*import\s+json\b", joined_body, flags=re.MULTILINE):
            imports.append("import json")
        if self.needs_sys and not re.search(r"^\s*import\s+sys\b", joined_body, flags=re.MULTILINE):
            imports.append("import sys")

        if imports:
            return "\n".join(imports + [""] + out_lines), self.warnings
        return joined_body, self.warnings

    def _translate_params(self, raw_params: str) -> str:
        if not raw_params.strip():
            return ""
        parts = _split_top_level_args(raw_params, ",")
        py_parts: List[str] = []
        for p in parts:
            if not p:
                continue
            if p.startswith("..."):
                py_parts.append("*" + p[3:].strip())
            elif "=" in p:
                k, v = p.split("=", 1)
                py_parts.append(f"{k.strip()}={self._translate_expr(v.strip())}")
            else:
                py_parts.append(p.strip())
        return ", ".join(py_parts)

    def _translate_block_header(
        self,
        header: str,
        block_stack: List[str],
        switch_var_stack: List[Tuple[str, bool]],
    ) -> Optional[str]:
        in_class = bool(block_stack and block_stack[-1] == "class")

        m_func = re.match(r"^(?:export\s+)?(async\s+)?function\s+([a-zA-Z_]\w*)\s*\((.*)\)$", header)
        if m_func:
            is_async = "async " if m_func.group(1) else ""
            fname = m_func.group(2)
            params = self._translate_params(m_func.group(3))
            if in_class:
                params = f"self, {params}" if params else "self"
            return f"{is_async}def {fname}({params}):"

        # Class constructor or method inside `class Foo { ... }`
        if in_class:
            m_method = re.match(r"^(async\s+)?([a-zA-Z_]\w*)\s*\((.*)\)$", header)
            if m_method:
                is_async = "async " if m_method.group(1) else ""
                mname = "__init__" if m_method.group(2) == "constructor" else m_method.group(2)
                params = self._translate_params(m_method.group(3))
                params = f"self, {params}" if params else "self"
                return f"{is_async}def {mname}({params}):"

        m_class = re.match(r"^(?:export\s+)?class\s+([a-zA-Z_]\w*)(?:\s+extends\s+([a-zA-Z_]\w*))?$", header)
        if m_class:
            cname, base = m_class.group(1), m_class.group(2)
            return f"class {cname}({base}):" if base else f"class {cname}:"

        m_if = re.match(r"^if\s*\((.*)\)$", header)
        if m_if:
            return f"if {self._translate_expr(m_if.group(1))}:"

        m_elif = re.match(r"^else\s+if\s*\((.*)\)$", header)
        if m_elif:
            return f"elif {self._translate_expr(m_elif.group(1))}:"

        if header == "else":
            return "else:"

        m_while = re.match(r"^while\s*\((.*)\)$", header)
        if m_while:
            return f"while {self._translate_expr(m_while.group(1))}:"

        if header == "do":
            return "while True:"

        m_switch = re.match(r"^switch\s*\((.*)\)$", header)
        if m_switch:
            sw_expr = self._translate_expr(m_switch.group(1))
            switch_var_stack.append((sw_expr, False))
            return "# switch converted to if/elif chain"

        m_for_of = re.match(r"^for\s*\(\s*(?:const|let|var)\s+\[([^\]]+)\]\s+of\s+(.*)\)$", header)
        if m_for_of:
            targets = m_for_of.group(1).strip()
            it = self._translate_expr(m_for_of.group(2))
            if it.endswith(".entries()"):
                it = f"enumerate({it[:-10].strip()})"
            return f"for {targets} in {it}:"

        m_for_of_single = re.match(r"^for\s*\(\s*(?:const|let|var)\s+([a-zA-Z_]\w*)\s+of\s+(.*)\)$", header)
        if m_for_of_single:
            return f"for {m_for_of_single.group(1)} in {self._translate_expr(m_for_of_single.group(2))}:"

        m_for_in = re.match(r"^for\s*\(\s*(?:const|let|var)\s+([a-zA-Z_]\w*)\s+in\s+(.*)\)$", header)
        if m_for_in:
            return f"for {m_for_in.group(1)} in {self._translate_expr(m_for_in.group(2))}:"

        # C-style for loops -> Python range(...)
        m_for_c = re.match(r"^for\s*\(\s*(?:let|var|const)?\s*([a-zA-Z_]\w*)\s*=\s*([^;]+);\s*([^;]+);\s*([^)]+)\)$", header)
        if m_for_c:
            var = m_for_c.group(1)
            start_py = self._translate_expr(m_for_c.group(2))
            cond_raw = m_for_c.group(3).strip()
            upd_raw = m_for_c.group(4).strip()

            # Check forward: `i < stop` or `i <= stop` with `i++`, `++i`, or `i += step`
            m_lt = re.match(rf"^{re.escape(var)}\s*(<=|<)\s*(.+)$", cond_raw)
            m_inc = re.match(rf"^(?:{re.escape(var)}\s*\+\+|\+\+\s*{re.escape(var)}|{re.escape(var)}\s*\+=\s*(.+))$", upd_raw)
            if m_lt and m_inc:
                op, stop_raw = m_lt.group(1), m_lt.group(2)
                stop_py = self._translate_expr(stop_raw)
                if op == "<=":
                    stop_py = f"({stop_py}) + 1"
                step_raw = m_inc.group(1)
                if step_raw and step_raw.strip() != "1":
                    step_py = self._translate_expr(step_raw)
                    return f"for {var} in range({start_py}, {stop_py}, {step_py}):"
                if start_py == "0":
                    return f"for {var} in range({stop_py}):"
                return f"for {var} in range({start_py}, {stop_py}):"

            # Check backward: `i > stop` or `i >= stop` with `i--`, `--i`, or `i -= step`
            m_gt = re.match(rf"^{re.escape(var)}\s*(>=|>)\s*(.+)$", cond_raw)
            m_dec = re.match(rf"^(?:{re.escape(var)}\s*--|--\s*{re.escape(var)}|{re.escape(var)}\s*-=\s*(.+))$", upd_raw)
            if m_gt and m_dec:
                op, stop_raw = m_gt.group(1), m_gt.group(2)
                stop_py = self._translate_expr(stop_raw)
                if op == ">=":
                    stop_py = f"({stop_py}) - 1"
                step_raw = m_dec.group(1)
                if step_raw and step_raw.strip() != "1":
                    step_py = self._translate_expr(step_raw)
                    return f"for {var} in range({start_py}, {stop_py}, -({step_py})):"
                return f"for {var} in range({start_py}, {stop_py}, -1):"

            return None  # Fallback to `while` in caller

        if header == "try":
            return "try:"

        m_catch = re.match(r"^catch\s*(?:\(\s*([a-zA-Z_]\w*)\s*\))?$", header)
        if m_catch:
            err = m_catch.group(1)
            return f"except Exception as {err}:" if err else "except Exception:"

        if header == "finally":
            return "finally:"

        return None

    def _translate_simple_statement(self, stmt: str) -> str:
        if not stmt:
            return ""
        if stmt in ("break", "continue"):
            return stmt

        # Standalone increment/decrement: `i++`, `++i`, `i--`, `--i`
        m_inc = re.match(r"^(?:([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\+\+|\+\+\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*))$", stmt)
        if m_inc:
            ident = (m_inc.group(1) or m_inc.group(2)).replace("this.", "self.")
            return f"{ident} += 1"
        m_dec = re.match(r"^(?:([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*--|--\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*))$", stmt)
        if m_dec:
            ident = (m_dec.group(1) or m_dec.group(2)).replace("this.", "self.")
            return f"{ident} -= 1"

        # throw new Error(msg) or throw expr
        m_throw_err = re.match(r"^throw\s+new\s+[a-zA-Z_]\w*\((.*)\)$", stmt)
        if m_throw_err:
            arg = self._translate_expr(m_throw_err.group(1)) if m_throw_err.group(1).strip() else ""
            return f"raise Exception({arg})"
        m_throw = re.match(r"^throw\s+(.+)$", stmt)
        if m_throw:
            return f"raise {self._translate_expr(m_throw.group(1))}"

        # return
        if stmt == "return":
            return "return"
        m_ret = re.match(r"^return\s+(.+)$", stmt)
        if m_ret:
            return f"return {self._translate_expr(m_ret.group(1))}"

        # Destructuring assignment: `[a, b] = [b, a]` or `let [a, b] = ...`
        m_destr = re.match(r"^(?:(?:let|const|var)\s+)?\[([^\]]+)\]\s*=\s*(.+)$", stmt)
        if m_destr:
            lhs = m_destr.group(1).strip()
            rhs = m_destr.group(2).strip()
            if rhs.startswith("[") and rhs.endswith("]"):
                rhs_items = ", ".join(self._translate_expr(p) for p in _split_top_level_args(rhs[1:-1], ","))
                return f"{lhs} = {rhs_items}"
            return f"{lhs} = {self._translate_expr(rhs)}"

        # Variable declaration: `let x = expr` / `let x;`
        m_decl_empty = re.match(r"^(?:let|var)\s+([a-zA-Z_]\w*)$", stmt)
        if m_decl_empty:
            return f"{m_decl_empty.group(1)} = None"

        m_decl = re.match(r"^(?:export\s+)?(?:let|const|var)\s+([a-zA-Z_]\w*)\s*=\s*(.+)$", stmt)
        if m_decl:
            vname = m_decl.group(1)
            rhs_raw = m_decl.group(2).strip()
            if rhs_raw.startswith("{") and rhs_raw.endswith("}"):
                self.dict_vars.add(vname)
            return f"{vname} = {self._translate_expr(rhs_raw)}"

        # Assignment / augmented assignment (never match `==`, `!=`, `<=`, `>=`, or calls containing `==`)
        m_assign = re.match(
            r"^([a-zA-Z_]\w*(?:\s*\.\s*[a-zA-Z_]\w*|\s*\[[^\]]+\])*)\s*(\+=|-=|\*=|/=|%=|\*\*=|=(?!=))\s*(.+)$",
            stmt,
        )
        if m_assign:
            lhs_raw = m_assign.group(1).strip()
            op = m_assign.group(2)
            rhs_raw = m_assign.group(3).strip()
            if op == "=" and re.fullmatch(r"[a-zA-Z_]\w*", lhs_raw) and rhs_raw.startswith("{") and rhs_raw.endswith("}"):
                self.dict_vars.add(lhs_raw)
            lhs = self._translate_expr(lhs_raw)
            rhs = self._translate_expr(rhs_raw)
            return f"{lhs} {op} {rhs}"

        return self._translate_expr(stmt)

    def _translate_expr_raw(self, raw_expr: str) -> str:
        """Translate a raw unmasked expression (used inside template literals)."""
        masked, toks = _mask_js_strings_and_comments(raw_expr)
        saved = self.tokens
        self.tokens = toks
        res = self._translate_expr(masked)
        self.tokens = saved
        return res

    def _translate_expr(self, expr: str) -> str:
        s = expr.strip()
        if not s:
            return ""

        # Handle arrow function expression: `(a, b) => body` or `x => body`
        m_arrow = re.match(r"^(?:async\s+)?(?:\(([^()]*)\)|([a-zA-Z_]\w*))\s*=>\s*(.+)$", s)
        if m_arrow and not m_arrow.group(3).strip().startswith("{"):
            params = m_arrow.group(1) if m_arrow.group(1) is not None else m_arrow.group(2)
            body = self._translate_expr(m_arrow.group(3))
            return f"(lambda {params.strip()}: {body})"

        # Handle top-level ternary `cond ? a : b`
        ternary = self._split_top_level_ternary(s)
        if ternary is not None:
            cond_raw, true_raw, false_raw = ternary
            cond_py = self._translate_expr(cond_raw)
            true_py = self._translate_expr(true_raw)
            false_py = self._translate_expr(false_raw)
            return f"({true_py} if {cond_py} else {false_py})"

        # Quote unquoted keys in JS object literals `{ a: 1, b: 2 }`
        s = self._quote_object_keys(s)

        # Handle JS `super(...)` -> `super().__init__(...)`
        s = re.sub(r"\bsuper\s*\(", "super().__init__(", s)

        # Handle `new ClassName(...)` and `new Error(...)` and `new Set([...])`
        s = re.sub(r"\bnew\s+Set\s*\(\s*\[([^\]]*)\]\s*\)", r"set([\1])", s)
        s = re.sub(r"\bnew\s+Set\s*\(\s*\)", "set()", s)
        s = re.sub(r"\bnew\s+Error\s*\(", "Exception(", s)
        s = re.sub(r"\bnew\s+([a-zA-Z_]\w*)\s*\(", r"\1(", s)

        # Math.floor(a / b) -> a // b (balanced replacement)
        s = self._replace_call_pattern(s, "Math.floor", self._convert_math_floor)
        s = self._replace_call_pattern(s, "Math.trunc", lambda arg: f"int({arg})")

        # Common Math / JSON / Number conversions
        s = re.sub(r"\bMath\.abs\(", "abs(", s)
        s = re.sub(r"\bMath\.min\(", "min(", s)
        s = re.sub(r"\bMath\.max\(", "max(", s)
        s = re.sub(r"\bMath\.pow\(", "pow(", s)
        s = re.sub(r"\bMath\.round\(", "round(", s)
        if re.search(r"\bMath\.", s):
            self.needs_math = True
            s = re.sub(r"\bMath\.", "math.", s)

        if re.search(r"\bJSON\.", s):
            self.needs_json = True
            s = re.sub(r"\bJSON\.stringify\(", "json.dumps(", s)
            s = re.sub(r"\bJSON\.parse\(", "json.loads(", s)

        # console.log / console.error / console.warn
        s = re.sub(r"\bconsole\.log\(", "print(", s)
        s = re.sub(r"\bconsole\.info\(", "print(", s)
        s = re.sub(r"\bconsole\.warn\(", "print(", s)
        if re.search(r"\bconsole\.error\(", s):
            self.needs_sys = True
            s = re.sub(r"\bconsole\.error\((.*)\)", r"print(\1, file=sys.stderr)", s)

        # parseInt(x, 10) -> int(x), parseFloat / Number / String / Boolean
        s = re.sub(r"\bparseInt\(([^,)]+),\s*10\)", r"int(\1)", s)
        s = re.sub(r"\bparseInt\(", "int(", s)
        s = re.sub(r"\bparseFloat\(", "float(", s)
        s = re.sub(r"\bNumber\(", "float(", s)
        s = re.sub(r"\bString\(", "str(", s)
        s = re.sub(r"\bBoolean\(", "bool(", s)
        s = re.sub(r"\bArray\.isArray\(([^)]+)\)", r"isinstance(\1, list)", s)
        s = re.sub(r"\bArray\.from\(", "list(", s)

        # Object.keys / values / entries
        s = re.sub(r"\bObject\.keys\(([^)]+)\)", r"list(\1.keys())", s)
        s = re.sub(r"\bObject\.values\(([^)]+)\)", r"list(\1.values())", s)
        s = re.sub(r"\bObject\.entries\(([^)]+)\)", r"list(\1.items())", s)

        # Browser/Node environment APIs that don't exist in Python
        for api in ("fetch(", "document.", "window.", "localStorage.", "require("):
            if api in s:
                self.warn(f"JavaScript construct '{api.rstrip('(.')}' may not have a direct Python standard library equivalent.")

        # Stdin input aliases used in JS environments -> Python input()
        s = re.sub(r"\breadline\s*\(", "input(", s)
        s = re.sub(r"\bprompt\s*\(", "input(", s)

        # Method translations on objects/arrays/strings
        s = re.sub(r"\.push\(", ".append(", s)
        s = re.sub(r"\.toUpperCase\(\)", ".upper()", s)
        s = re.sub(r"\.toLowerCase\(\)", ".lower()", s)
        s = re.sub(r"\.trim\(\)", ".strip()", s)
        s = re.sub(r"\.trimStart\(\)", ".lstrip()", s)
        s = re.sub(r"\.trimEnd\(\)", ".rstrip()", s)
        s = re.sub(r"\.startsWith\(", ".startswith(", s)
        s = re.sub(r"\.endsWith\(", ".endswith(", s)
        s = re.sub(r"\.indexOf\(", ".find(", s)
        s = re.sub(r"\.replaceAll\(", ".replace(", s)
        s = re.sub(r"(\[[^\]]*\]|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\.join\(([^)]+)\)", r"\2.join(map(str, \1))", s)
        s = re.sub(r"(\[[^\]]*\]|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\.includes\(([^)]+)\)", r"(\2 in \1)", s)
        s = re.sub(r"(\[[^\]]*\]|[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*|\[[^\]]+\])*)\.length\b", r"len(\1)", s)

        # Convert property access `obj.prop` -> `obj['prop']` for variables known to hold JS object literals
        if self.dict_vars:
            for dv in self.dict_vars:
                s = re.sub(rf"\b{re.escape(dv)}\.([a-zA-Z_]\w*)\b(?!\s*\()", rf"{dv}['\1']", s)

        # Operators & Keywords
        s = re.sub(r"\bthis\.", "self.", s)
        s = re.sub(r"===", "==", s)
        s = re.sub(r"!==", "!=", s)
        s = re.sub(r"\btrue\b", "True", s)
        s = re.sub(r"\bfalse\b", "False", s)
        s = re.sub(r"\bnull\b", "None", s)
        s = re.sub(r"\bundefined\b", "None", s)
        s = re.sub(r"&&", " and ", s)
        s = re.sub(r"\|\|", " or ", s)
        s = re.sub(r"!(?!=)", "not ", s)
        s = re.sub(r"[ ]{2,}", " ", s).strip()

        return self._unmask_all(s)

    def _convert_math_floor(self, arg: str) -> str:
        # Check top-level `/` inside arg
        parts = _split_top_level_args(arg, "/")
        if len(parts) == 2:
            return f"{parts[0]} // {parts[1]}"
        self.needs_math = True
        return f"math.floor({arg})"

    def _replace_call_pattern(self, s: str, fn_name: str, converter) -> str:
        idx = 0
        while True:
            pos = s.find(f"{fn_name}(", idx)
            if pos == -1:
                break
            open_p = pos + len(fn_name)
            close_p = _find_matching(s, open_p, "(", ")")
            if close_p == -1:
                break
            inner = s[open_p + 1 : close_p]
            replacement = converter(inner)
            s = s[:pos] + replacement + s[close_p + 1 :]
            idx = pos + len(replacement)
        return s

    def _split_top_level_ternary(self, s: str) -> Optional[Tuple[str, str, str]]:
        depth_p = depth_b = depth_c = 0
        q_idx = -1
        for i, ch in enumerate(s):
            if ch == "(":
                depth_p += 1
            elif ch == ")":
                depth_p = max(0, depth_p - 1)
            elif ch == "[":
                depth_b += 1
            elif ch == "]":
                depth_b = max(0, depth_b - 1)
            elif ch == "{":
                depth_c += 1
            elif ch == "}":
                depth_c = max(0, depth_c - 1)
            elif ch == "?" and depth_p == 0 and depth_b == 0 and depth_c == 0:
                q_idx = i
                break
        if q_idx == -1:
            return None

        nested_q = 0
        depth_p = depth_b = depth_c = 0
        for i in range(q_idx + 1, len(s)):
            ch = s[i]
            if ch == "(":
                depth_p += 1
            elif ch == ")":
                depth_p = max(0, depth_p - 1)
            elif ch == "[":
                depth_b += 1
            elif ch == "]":
                depth_b = max(0, depth_b - 1)
            elif ch == "{":
                depth_c += 1
            elif ch == "}":
                depth_c = max(0, depth_c - 1)
            elif depth_p == 0 and depth_b == 0 and depth_c == 0:
                if ch == "?":
                    nested_q += 1
                elif ch == ":":
                    if nested_q == 0:
                        return s[:q_idx].strip(), s[q_idx + 1 : i].strip(), s[i + 1 :].strip()
                    nested_q -= 1
        return None

    def _quote_object_keys(self, s: str) -> str:
        """Convert `{ a: 1, b: 2 }` unquoted JS object literal keys to `{\"a\": 1, \"b\": 2}`."""
        out: List[str] = []
        i = 0
        n = len(s)
        brace_stack: List[str] = []  # 'obj' or 'other'

        while i < n:
            ch = s[i]
            if ch == "{":
                brace_stack.append("obj")
                out.append(ch)
                i += 1
                continue
            if ch == "}":
                if brace_stack:
                    brace_stack.pop()
                out.append(ch)
                i += 1
                continue

            if brace_stack and brace_stack[-1] == "obj":
                # Look for `ident:` right after `{` or `,`
                m = re.match(r"^\s*([a-zA-Z_]\w*)\s*:(?!:)", s[i:])
                if m:
                    # Ensure preceding non-space char in `out` is `{` or `,`
                    prev_non_ws = ""
                    for c in reversed(out):
                        if not c.isspace():
                            prev_non_ws = c
                            break
                    if prev_non_ws in ("{", ","):
                        ws_lead = s[i : i + len(s[i:]) - len(s[i:].lstrip())]
                        out.append(f'{ws_lead}"{m.group(1)}":')
                        i += len(m.group(0))
                        continue
            out.append(ch)
            i += 1

        return "".join(out)


def translate_javascript_to_python_structured(code: str) -> Tuple[str, List[str]]:
    """Translate JavaScript source code to Python using structured lexical parsing."""
    translator = _JsToPyTranslator(code)
    return translator.translate()
