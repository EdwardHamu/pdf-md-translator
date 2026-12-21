import { BlockedOutputError, containsBlocked } from "./blocked-output.mjs";

const marker = /content_filter(?![a-z0-9_])/i;

export function isContentFilter(error) {
  const seen = new Set();
  for (let e = error; e && !seen.has(e); e = e.cause) {
    seen.add(e);
    if ([e.code, e.message, e.type, typeof e === "string" ? e : ""].some(s => marker.test(s))) return true;
  }
  return false;
}

// Only inspect failure fields, not document text or content_filter_results metadata.
export function checkFilterResponse(data) {
  const choice = data?.choices?.[0];
  if (isContentFilter(data?.error) || isContentFilter(choice?.error) ||
      isContentFilter(data?.finish_reason) || isContentFilter(choice?.finish_reason) ||
      isContentFilter(data?.code) || (data?.type === "error" && isContentFilter(data))) {
    throw new Error("Backend returned content_filter");
  }
}

export function checkCliFilter(stdout, stderr, exitCode) {
  if (containsBlocked(stdout)) return; // Per-page checks take precedence over switching.
  if (!marker.test(stdout) && !marker.test(stderr)) return;
  if (exitCode !== 0 || !stdout.trim()) throw new Error("CLI returned content_filter");
  let data;
  try { data = JSON.parse(stdout); } catch {
    if (marker.test(stdout) && !/["'](?:pages|translations)["']\s*:/.test(stdout)) {
      throw new Error("CLI returned content_filter");
    }
    return;
  }
  checkFilterResponse(data);
  if (!data?.pages && !data?.translations &&
      [data?.message, data?.errorMessage, data?.stop_reason, data?.stopReason].some(isContentFilter)) {
    throw new Error("CLI returned content_filter");
  }
}

// One router per conversion. A deadline rather than a timer also handles idle
// periods and lets the process exit immediately when there is no work left.
export function createBackendRouter({ primary, fallback, cooldownMinutes = 15, invoke, notify, now = Date.now }) {
  if (fallback && (!["api", "pi", "agy"].includes(fallback.backend) || fallback.backend === primary.backend ||
      !Number.isSafeInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 1440)) {
    throw new Error("Invalid fallback backend or cooldownMinutes");
  }
  let until = 0;
  let generation = 0;
  function current() {
    if (until && now() >= until) {
      until = 0;
      generation++;
      notify?.({ event: "backend-restore", from: fallback.backend, backend: primary.backend });
    }
    return until ? fallback : primary;
  }
  async function ask(request, onAttempt) {
    const selected = current();
    const epoch = generation;
    onAttempt?.(selected);
    try {
      return await invoke(selected, request);
    } catch (error) {
      if (containsBlocked(error?.message)) throw new BlockedOutputError();
      if (!fallback || selected !== primary || !isContentFilter(error)) throw error;
      // Concurrent failures from the same primary window share one deadline.
      if (!until && generation === epoch) {
        until = now() + cooldownMinutes * 60000;
        notify?.({ event: "backend-fallback", from: primary.backend, backend: fallback.backend,
          tag: request.tag, cooldownMinutes, until });
      }
      onAttempt?.(fallback);
      return invoke(fallback, request);
    }
  }
  return { ask, current };
}
