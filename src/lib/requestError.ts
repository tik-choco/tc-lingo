function errorDetails(error: unknown) {
  const details = error && typeof error === "object"
    ? error as { code?: string; status?: number; details?: { status?: number }; name?: string; message?: string }
    : undefined;
  return { code: details?.code, status: details?.status, details: details?.details, name: details?.name,
    message: String(details?.message ?? (typeof error === "string" ? error : "")) };
}

export function chatErrorKey(error: unknown) {
  const { code, status, details, message, name } = errorDetails(error);
  // Room providers can forward the HTTP error message without its status field.
  const httpStatus = details?.status ?? status ?? Number(/^LLM API returned an error \((\d{3})\):/.exec(message)?.[1]);
  if (httpStatus === 401 || httpStatus === 403 || code === "FORBIDDEN") return "ai-error-auth";
  if (httpStatus === 429 || code === "USAGE_LIMIT_EXCEEDED") return "ai-error-rate-limit";
  if (code === "ENDPOINT_NOT_CONFIGURED" || code === "MODEL_NOT_SHARED") return "assistant-not-configured";
  if (["UPSTREAM_REQUEST_FAILED", "JOIN_FAILED", "PROVIDER_NOT_FOUND", "PROVIDER_DISCONNECTED", "REQUEST_TIMEOUT"].some(value => value === code)
    || name === "NetworkError" || /^(LLM API request failed:|Failed to fetch\b|NetworkError\b|Load failed\b)/i.test(message)) {
    return "ai-error-network";
  }
  return "assistant-error";
}

export function agentToolsErrorKey(error: unknown) {
  const { code, message, name } = errorDetails(error);
  if (message === "Unpair before pairing another gateway") return "agent-tools-unpair-first";
  if (code === "AUTH_FAILED" || code === "EXPIRED" || message === "invalid pairing code") {
    return "agent-tools-pairing-code-error";
  }
  if (name === "AbortError" || name === "NetworkError") return "agent-tools-reconnect-error";
  return "agent-tools-action-error";
}
