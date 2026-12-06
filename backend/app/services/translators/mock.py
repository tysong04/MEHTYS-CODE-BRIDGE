import time
from typing import Optional, List, Tuple
from app.schemas.translation import Language, ProviderStatusResponse
from app.services.translators.base import (
    BaseTranslationProvider,
    TranslationResult,
    ProviderUnavailableError,
)
from app.services.translators.policy import TRANSLATION_POLICY_VERSION
from app.services.translators.ast_py_to_js import translate_python_to_javascript_ast
from app.services.translators.js_to_py import translate_javascript_to_python_structured


def _python_to_javascript_faithful(code: str) -> Tuple[str, List[str]]:
    """
    AST-driven faithful translation from Python to JavaScript.
    Preserves comments, string literals, identifiers, statement ordering,
    nested blocks, scopes, and logical bugs/mistakes.
    """
    translated, warnings = translate_python_to_javascript_ast(code)
    if translated:
        return translated, warnings

    # If source Python has a syntax error, disclose the syntax diagnostic transparently
    return f"// SyntaxError in source Python code — could not parse AST cleanly:\n// {warnings[0] if warnings else 'Invalid syntax'}\n{code}", warnings


def _javascript_to_python_faithful(code: str) -> Tuple[str, List[str]]:
    """
    Structured faithful translation from JavaScript to Python.
    Preserves comments, string literals, identifiers, statement ordering,
    nested blocks, scopes, and logical bugs/mistakes.
    """
    return translate_javascript_to_python_structured(code)


class MockTranslationProvider(BaseTranslationProvider):
    """
    Deterministic Faithful Translation Provider adhering strictly to
    MTCB Translation Policy v1.0.0 (Faithful translation over code improvement).
    """

    def __init__(self, is_available: bool = True, model_name: str = "mock-faithful-v1"):
        self._is_available = is_available
        self._model_name = model_name

    @property
    def name(self) -> str:
        return "mock"

    def set_available(self, available: bool) -> None:
        self._is_available = available

    async def get_status(self) -> ProviderStatusResponse:
        if not self._is_available:
            return ProviderStatusResponse(
                provider="mock",
                available=False,
                model=self._model_name,
                details="Mock provider is configured to simulate an unavailable state.",
                setup_instructions="Set mock provider availability to True.",
            )
        return ProviderStatusResponse(
            provider="mock",
            available=True,
            model=self._model_name,
            details=f"Mock faithful provider active (Policy v{TRANSLATION_POLICY_VERSION}).",
            setup_instructions=None,
        )

    async def translate(
        self,
        source_lang: Language,
        target_lang: Language,
        code: str,
        instructions: Optional[str] = None,
    ) -> TranslationResult:
        if not self._is_available:
            raise ProviderUnavailableError(
                message="Mock translation provider is offline or disabled.",
                setup_instructions="Enable mock provider availability in settings or tests.",
            )

        start_time = time.perf_counter()

        warnings: List[str] = [
            f"Translated under MTCB Faithful Translation Policy v{TRANSLATION_POLICY_VERSION}.",
            "All comments, identifiers, string literals, and source code mistakes were preserved verbatim.",
        ]
        explanation_items = [
            f"Faithful translation from {source_lang.value} to {target_lang.value}."
        ]

        if source_lang == Language.PYTHON and target_lang == Language.JAVASCRIPT:
            translated, engine_warnings = _python_to_javascript_faithful(code)
            warnings.extend(engine_warnings)
            explanation_items.append(
                "Converted Python AST structures, control blocks, scopes, and expressions to JavaScript."
            )
            explanation_items.append(
                "Preserved comments (# -> //), strings, identifiers, and logic unchanged."
            )
        elif source_lang == Language.JAVASCRIPT and target_lang == Language.PYTHON:
            translated, engine_warnings = _javascript_to_python_faithful(code)
            warnings.extend(engine_warnings)
            explanation_items.append(
                "Converted JavaScript syntax, control blocks, and expressions to Python indentation."
            )
            explanation_items.append(
                "Preserved comments (// -> #), strings, identifiers, and logic unchanged."
            )
        else:
            translated = code
            explanation_items.append(
                f"Pass-through translation for {source_lang.value} -> {target_lang.value}."
            )

        if instructions:
            explanation_items.append(f"Considered constraints: '{instructions}'.")

        elapsed_ms = (time.perf_counter() - start_time) * 1000.0

        return TranslationResult(
            translated_code=translated,
            explanation="\n".join(explanation_items),
            warnings=warnings,
            model=self._model_name,
            provider_name="mock",
            execution_time_ms=round(elapsed_ms, 2),
        )
