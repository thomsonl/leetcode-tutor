// extension/shared/stall-fetch.js - fetch with a stall watchdog, for the
// model backends (local-backend.js, anthropic-backend.js).
//
// A model server can accept a request and then send nothing more (LM Studio
// loading a model, a proxy that keeps the socket open, a dropped stream that
// never closes). Without a limit the tutor's turn never ends, and everything
// queued behind it (later messages, captures, a model switch) waits forever.
// So a request is aborted once no bytes have arrived for `stallMs`: before
// the response starts, and between any two pieces of its body. A reply that
// keeps streaming is never cut, however long it takes.
//
// Pure JavaScript with no Node API (extension/shared.test.js checks that).

// How long a streamed reply may go without sending anything. Thinking
// models stream their thinking too, and a server answers a streamed request
// once the prompt is read, so two minutes of silence means it is stuck.
export const STREAM_STALL_MS = 120_000;
// A reply that is not streamed arrives in one piece at the end, so its
// silence is the whole time the model takes to write it.
export const WHOLE_REPLY_STALL_MS = 300_000;

export class StallError extends Error {
  constructor(stallMs) {
    const seconds = Math.round(stallMs / 1000);
    super(`the model sent nothing for ${seconds} seconds, so the request was stopped`);
    this.name = 'StallError';
    this.stalled = true;
    this.stallMs = stallMs;
  }
}

// Like fetch(url, init), but aborts with a StallError once nothing has
// arrived for `stallMs`. `init.signal` still aborts it as before. The body
// of the response it resolves to is watched as it is read.
export async function fetchWithStallTimeout(url, init = {}, { stallMs = STREAM_STALL_MS, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const outer = init.signal;
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', () => controller.abort(outer.reason), { once: true });
  }
  let timer = null;
  let stalled = false;
  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const arm = () => {
    disarm();
    timer = setTimeout(() => {
      timer = null;
      stalled = true;
      controller.abort(new StallError(stallMs));
    }, stallMs);
  };

  arm();
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    disarm();
    throw stalled ? new StallError(stallMs) : err;
  }
  // A response with no body (or one that may not carry one) has nothing more
  // to wait for.
  if (!response.body || [101, 204, 205, 304].includes(response.status)) {
    disarm();
    return response;
  }
  arm();
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(stream) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          disarm();
          stream.close();
          return;
        }
        arm();
        stream.enqueue(value);
      } catch (err) {
        disarm();
        stream.error(stalled ? new StallError(stallMs) : err);
      }
    },
    cancel(reason) {
      disarm();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
