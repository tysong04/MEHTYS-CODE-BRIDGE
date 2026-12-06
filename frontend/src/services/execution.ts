import { ExecutionResult } from '../types/translation';

const BASE_URL = import.meta.env.VITE_API_BASE_URL || '';
const TIMEOUT_MS = 3000;
const PYODIDE_LOAD_TIMEOUT_MS = 25000;
const MAX_CODE_LENGTH = 32768;
const MAX_INPUT_LENGTH = 8192;
const PYODIDE_INDEX_URL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';

/**
 * Execute JavaScript safely client-side in an isolated Web Worker.
 * - Disables network access (fetch, XMLHttpRequest, WebSocket, EventSource, importScripts)
 * - Has no DOM or storage access
 * - Captures console.log, console.info, console.warn, console.error
 * - Supports stdin via input(), readline(), and prompt()
 * - Enforces a 3-second hard timeout via worker.terminate()
 */
export function executeJavaScript(code: string, stdin: string = ''): Promise<ExecutionResult> {
  if (code.length > MAX_CODE_LENGTH) {
    return Promise.resolve({
      success: false,
      stdout: '',
      stderr: `Code length exceeds security limit (${MAX_CODE_LENGTH} bytes).`,
      exit_code: -1,
      execution_time_ms: 0,
      timed_out: false,
      status: 'SecurityRejection',
      disclaimer: 'Client-side isolated Web Worker sandbox',
    });
  }

  if (stdin.length > MAX_INPUT_LENGTH) {
    return Promise.resolve({
      success: false,
      stdout: '',
      stderr: `Input length exceeds security limit (${MAX_INPUT_LENGTH} bytes).`,
      exit_code: -1,
      execution_time_ms: 0,
      timed_out: false,
      status: 'SecurityRejection',
      disclaimer: 'Client-side isolated Web Worker sandbox',
    });
  }

  return new Promise((resolve) => {
    const startTime = performance.now();

    const workerScript = `
      const BLOCKED_APIS = [
        'fetch',
        'XMLHttpRequest',
        'WebSocket',
        'EventSource',
        'BroadcastChannel',
        'Worker',
        'SharedWorker',
        'importScripts',
      ];
      for (const api of BLOCKED_APIS) {
        try {
          self[api] = undefined;
        } catch {}
      }

      const MAX_OUTPUT = 16384;
      const outputLogs = [];
      const errorLogs = [];

      function formatArg(val) {
        if (val instanceof Error) {
          return val.stack || val.message || String(val);
        }
        if (val === undefined) return 'undefined';
        if (val === null) return 'null';
        if (typeof val === 'object') {
          try {
            return JSON.stringify(val);
          } catch {
            return String(val);
          }
        }
        return String(val);
      }

      function truncate(str) {
        if (str.length > MAX_OUTPUT) {
          return str.slice(0, MAX_OUTPUT) + '\\n... [Output truncated: size limit exceeded]';
        }
        return str;
      }

      console.log = (...args) => {
        outputLogs.push(args.map(formatArg).join(' '));
      };
      console.info = console.log;
      console.warn = (...args) => {
        outputLogs.push('[WARN] ' + args.map(formatArg).join(' '));
      };
      console.error = (...args) => {
        errorLogs.push(args.map(formatArg).join(' '));
      };

      self.onmessage = async (event) => {
        const payload = event.data || {};
        const userCode = String(payload.code || '');
        const stdinText = String(payload.stdin || '');
        const stdinLines = stdinText ? stdinText.split(/\\r?\\n/) : [];
        let stdinIndex = 0;

        function input(promptText) {
          if (promptText !== undefined && promptText !== null && String(promptText) !== '') {
            outputLogs.push(String(promptText));
          }
          if (stdinIndex < stdinLines.length) {
            return stdinLines[stdinIndex++];
          }
          return '';
        }

        self.input = input;
        self.readline = input;
        self.prompt = input;

        try {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const userFn = new AsyncFunction('input', 'readline', 'prompt', userCode);
          await userFn(input, input, input);

          self.postMessage({
            success: true,
            stdout: truncate(outputLogs.join('\\n')),
            stderr: truncate(errorLogs.join('\\n')),
            exit_code: 0,
            status: 'Completed',
          });
        } catch (err) {
          const errText = err instanceof Error
            ? (err.stack || (err.name + ': ' + err.message))
            : String(err);
          const combinedErr = errorLogs.length ? errorLogs.join('\\n') + '\\n' + errText : errText;
          self.postMessage({
            success: false,
            stdout: truncate(outputLogs.join('\\n')),
            stderr: truncate(combinedErr),
            exit_code: 1,
            status: 'RuntimeError',
          });
        }
      };
    `;

    let worker: Worker;
    try {
      const blob = new Blob([workerScript], { type: 'application/javascript' });
      const workerUrl = URL.createObjectURL(blob);
      worker = new Worker(workerUrl);
      URL.revokeObjectURL(workerUrl);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      resolve({
        success: false,
        stdout: '',
        stderr: `Failed to initialize isolated worker: ${msg}`,
        exit_code: -1,
        execution_time_ms: 0,
        timed_out: false,
        status: 'InternalError',
        disclaimer: 'Browser Web Worker sandbox',
      });
      return;
    }

    let isFinished = false;

    const timeoutTimer = setTimeout(() => {
      if (!isFinished) {
        isFinished = true;
        worker.terminate();
        const elapsed = Math.round(performance.now() - startTime);
        resolve({
          success: false,
          stdout: '',
          stderr: `Execution timed out after ${TIMEOUT_MS / 1000} seconds. Infinite loop prevented.`,
          exit_code: -1,
          execution_time_ms: elapsed,
          timed_out: true,
          status: 'Timeout',
          disclaimer: 'Client-side isolated Web Worker (no network, no DOM, 3s hard limit)',
        });
      }
    }, TIMEOUT_MS);

    worker.onmessage = (event) => {
      if (!isFinished) {
        isFinished = true;
        clearTimeout(timeoutTimer);
        worker.terminate();
        const elapsed = Math.round(performance.now() - startTime);
        const data = event.data;
        resolve({
          success: Boolean(data.success),
          stdout: String(data.stdout ?? ''),
          stderr: String(data.stderr ?? ''),
          exit_code: typeof data.exit_code === 'number' ? data.exit_code : (data.success ? 0 : 1),
          execution_time_ms: elapsed,
          timed_out: false,
          status: data.status || (data.success ? 'Completed' : 'RuntimeError'),
          disclaimer: 'Client-side isolated Web Worker (no network, no DOM)',
        });
      }
    };

    worker.onerror = (err) => {
      if (!isFinished) {
        isFinished = true;
        clearTimeout(timeoutTimer);
        worker.terminate();
        const elapsed = Math.round(performance.now() - startTime);
        resolve({
          success: false,
          stdout: '',
          stderr: `Worker error: ${err.message || 'Execution crashed'}`,
          exit_code: -1,
          execution_time_ms: elapsed,
          timed_out: false,
          status: 'RuntimeError',
          disclaimer: 'Client-side isolated Web Worker',
        });
      }
    };

    worker.postMessage({ code, stdin });
  });
}

/**
 * Execute Python inside an isolated client-side WebAssembly (Pyodide) Web Worker.
 * Used when no Python subprocess backend is available (e.g. Cloudflare Workers edge deployment).
 */
export function executePythonInWebWorker(code: string, stdin: string = ''): Promise<ExecutionResult> {
  return new Promise((resolve) => {
    const workerScript = `
      let pyodideInstance = null;

      async function init() {
        try {
          importScripts('${PYODIDE_INDEX_URL}pyodide.js');
          pyodideInstance = await loadPyodide({ indexURL: '${PYODIDE_INDEX_URL}' });
          self.postMessage({ type: 'ready' });
        } catch (err) {
          self.postMessage({
            type: 'init_error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      self.onmessage = async (event) => {
        const msg = event.data || {};
        if (msg.type !== 'run' || !pyodideInstance) return;

        // Lock down network and worker spawning before executing untrusted Python code
        const BLOCKED_APIS = [
          'fetch',
          'XMLHttpRequest',
          'WebSocket',
          'EventSource',
          'BroadcastChannel',
          'Worker',
          'SharedWorker',
          'importScripts',
        ];
        for (const api of BLOCKED_APIS) {
          try {
            self[api] = undefined;
          } catch {}
        }

        const MAX_OUTPUT = 16384;
        function truncate(str) {
          if (str.length > MAX_OUTPUT) {
            return str.slice(0, MAX_OUTPUT) + '\\n... [Output truncated: size limit exceeded]';
          }
          return str;
        }

        try {
          pyodideInstance.globals.set('__mtcb_code__', String(msg.code || ''));
          pyodideInstance.globals.set('__mtcb_stdin__', String(msg.stdin || ''));

          const harness = \`
import sys, io, builtins, traceback, json

_stdin_buf = io.StringIO(__mtcb_stdin__)
_stdout_buf = io.StringIO()
_stderr_buf = io.StringIO()

_orig_stdin = sys.stdin
_orig_stdout = sys.stdout
_orig_stderr = sys.stderr
_orig_input = builtins.input

sys.stdin = _stdin_buf
sys.stdout = _stdout_buf
sys.stderr = _stderr_buf

def _mtcb_input(prompt=""):
    if prompt is not None and str(prompt) != "":
        _stdout_buf.write(str(prompt))
    line = _stdin_buf.readline()
    if line == "":
        raise EOFError("EOF when reading a line")
    return line.rstrip("\\\\r\\\\n")

builtins.input = _mtcb_input

_exit_code = 0
_namespace = {"__name__": "__main__", "__file__": "snippet.py"}

try:
    _compiled = compile(__mtcb_code__, "snippet.py", "exec")
    exec(_compiled, _namespace)
except SystemExit as _e:
    if _e.code is None:
        _exit_code = 0
    elif isinstance(_e.code, int):
        _exit_code = _e.code
    else:
        _stderr_buf.write(str(_e.code) + "\\\\n")
        _exit_code = 1
except BaseException:
    traceback.print_exc(file=_stderr_buf)
    _exit_code = 1
finally:
    sys.stdin = _orig_stdin
    sys.stdout = _orig_stdout
    sys.stderr = _orig_stderr
    builtins.input = _orig_input

json.dumps({
    "success": _exit_code == 0,
    "stdout": _stdout_buf.getvalue(),
    "stderr": _stderr_buf.getvalue(),
    "exit_code": _exit_code,
})
\`;

          const resultJson = await pyodideInstance.runPythonAsync(harness);
          const parsed = JSON.parse(String(resultJson));

          self.postMessage({
            type: 'result',
            success: Boolean(parsed.success),
            stdout: truncate(String(parsed.stdout || '')),
            stderr: truncate(String(parsed.stderr || '')),
            exit_code: typeof parsed.exit_code === 'number' ? parsed.exit_code : 0,
            status: parsed.success ? 'Completed' : 'RuntimeError',
          });
        } catch (err) {
          self.postMessage({
            type: 'result',
            success: false,
            stdout: '',
            stderr: err instanceof Error ? (err.stack || err.message) : String(err),
            exit_code: 1,
            status: 'RuntimeError',
          });
        }
      };

      init();
    `;

    let worker: Worker;
    try {
      const blob = new Blob([workerScript], { type: 'application/javascript' });
      const workerUrl = URL.createObjectURL(blob);
      worker = new Worker(workerUrl);
      URL.revokeObjectURL(workerUrl);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      resolve({
        success: false,
        stdout: '',
        stderr: `Failed to initialize isolated Python Web Worker: ${msg}`,
        exit_code: -1,
        execution_time_ms: 0,
        timed_out: false,
        status: 'InternalError',
        disclaimer: 'Client-side Pyodide WebAssembly Worker',
      });
      return;
    }

    let isFinished = false;
    let execStartTime = performance.now();
    let execTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const loadTimeoutTimer = setTimeout(() => {
      if (!isFinished) {
        isFinished = true;
        worker.terminate();
        resolve({
          success: false,
          stdout: '',
          stderr: 'Failed to load browser Python runtime (Pyodide) within timeout. Check network connectivity or run local FastAPI backend.',
          exit_code: -1,
          execution_time_ms: PYODIDE_LOAD_TIMEOUT_MS,
          timed_out: true,
          status: 'InternalError',
          disclaimer: 'Client-side Pyodide WebAssembly Worker',
        });
      }
    }, PYODIDE_LOAD_TIMEOUT_MS);

    worker.onmessage = (event) => {
      if (isFinished) return;
      const data = event.data || {};

      if (data.type === 'ready') {
        clearTimeout(loadTimeoutTimer);
        execStartTime = performance.now();
        execTimeoutTimer = setTimeout(() => {
          if (!isFinished) {
            isFinished = true;
            worker.terminate();
            const elapsed = Math.round(performance.now() - execStartTime);
            resolve({
              success: false,
              stdout: '',
              stderr: `Execution timed out after ${TIMEOUT_MS / 1000} seconds. Infinite loop prevented.`,
              exit_code: -1,
              execution_time_ms: elapsed,
              timed_out: true,
              status: 'Timeout',
              disclaimer: 'Client-side isolated Pyodide WebAssembly Worker (no network, no DOM, 3s hard limit)',
            });
          }
        }, TIMEOUT_MS);

        worker.postMessage({ type: 'run', code, stdin });
        return;
      }

      if (data.type === 'init_error') {
        isFinished = true;
        clearTimeout(loadTimeoutTimer);
        if (execTimeoutTimer) clearTimeout(execTimeoutTimer);
        worker.terminate();
        resolve({
          success: false,
          stdout: '',
          stderr: `Failed to initialize browser Python runtime: ${data.error || 'Unknown error'}`,
          exit_code: -1,
          execution_time_ms: 0,
          timed_out: false,
          status: 'InternalError',
          disclaimer: 'Client-side Pyodide WebAssembly Worker',
        });
        return;
      }

      if (data.type === 'result') {
        isFinished = true;
        clearTimeout(loadTimeoutTimer);
        if (execTimeoutTimer) clearTimeout(execTimeoutTimer);
        worker.terminate();
        const elapsed = Math.round(performance.now() - execStartTime);
        resolve({
          success: Boolean(data.success),
          stdout: String(data.stdout ?? ''),
          stderr: String(data.stderr ?? ''),
          exit_code: typeof data.exit_code === 'number' ? data.exit_code : (data.success ? 0 : 1),
          execution_time_ms: elapsed,
          timed_out: false,
          status: data.status || (data.success ? 'Completed' : 'RuntimeError'),
          disclaimer: 'Client-side isolated Pyodide WebAssembly Worker (no network, no DOM)',
        });
      }
    };

    worker.onerror = (err) => {
      if (!isFinished) {
        isFinished = true;
        clearTimeout(loadTimeoutTimer);
        if (execTimeoutTimer) clearTimeout(execTimeoutTimer);
        worker.terminate();
        const elapsed = Math.round(performance.now() - execStartTime);
        resolve({
          success: false,
          stdout: '',
          stderr: `Python Web Worker error: ${err.message || 'Execution crashed'}`,
          exit_code: -1,
          execution_time_ms: elapsed,
          timed_out: false,
          status: 'RuntimeError',
          disclaimer: 'Client-side Pyodide WebAssembly Worker',
        });
      }
    };
  });
}

/**
 * Execute Python safely via the backend isolated subprocess, with automatic
 * fallback to an isolated browser Pyodide Web Worker in serverless deployments.
 */
export async function executePython(code: string, stdin: string = ''): Promise<ExecutionResult> {
  if (code.length > MAX_CODE_LENGTH) {
    return {
      success: false,
      stdout: '',
      stderr: `Code length exceeds security limit (${MAX_CODE_LENGTH} bytes).`,
      exit_code: -1,
      execution_time_ms: 0,
      timed_out: false,
      status: 'SecurityRejection',
      disclaimer: 'Isolated Python sandbox',
    };
  }

  if (stdin.length > MAX_INPUT_LENGTH) {
    return {
      success: false,
      stdout: '',
      stderr: `Input length exceeds security limit (${MAX_INPUT_LENGTH} bytes).`,
      exit_code: -1,
      execution_time_ms: 0,
      timed_out: false,
      status: 'SecurityRejection',
      disclaimer: 'Isolated Python sandbox',
    };
  }

  const startTime = performance.now();
  const controller = new AbortController();
  const fetchTimeout = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch(`${BASE_URL}/api/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        language: 'python',
        code,
        stdin,
      }),
      signal: controller.signal,
    });
    clearTimeout(fetchTimeout);

    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.execution_mode !== 'browser_sandbox' && data.status !== 'SandboxFallback') {
        return data as ExecutionResult;
      }
      // Edge worker explicitly delegated to client-side Pyodide WebAssembly sandbox
      return await executePythonInWebWorker(code, stdin);
    }

    // Explicit validation errors (400/422) from backend should be surfaced directly
    if (res.status === 400 || res.status === 422) {
      const errBody = await res.json().catch(() => null);
      const msg = errBody?.detail?.message || errBody?.detail?.[0]?.msg || `Execution validation error (HTTP ${res.status})`;
      return {
        success: false,
        stdout: '',
        stderr: msg,
        exit_code: -1,
        execution_time_ms: Math.round(performance.now() - startTime),
        timed_out: false,
        status: 'SecurityRejection',
        disclaimer: 'Isolated subprocess sandbox',
      };
    }

    // Endpoint missing/unavailable (e.g. 404/405/501/502/503) -> fallback to browser WebAssembly sandbox
    return await executePythonInWebWorker(code, stdin);
  } catch {
    clearTimeout(fetchTimeout);
    // Backend offline/unreachable -> fallback to browser WebAssembly sandbox
    return await executePythonInWebWorker(code, stdin);
  }
}
