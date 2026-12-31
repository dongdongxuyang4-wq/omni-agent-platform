/**
 * Shared HTTP & SSE utilities for OmniAgent Platform v6.0 Ω.
 * Zero external dependencies — Node.js built-ins only.
 */

export class HttpError extends Error {
  constructor(status, message, { code = null, type = null, details = undefined } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = Number.isInteger(status) ? status : 500;
    this.code = code;
    this.type = type;
    if (details !== undefined) this.details = details;
  }
}

export function sendJson(res, status, data, headers = {}) {
  if (!res || res.writableEnded || res.destroyed || res.headersSent) return false;
  let body;
  let finalStatus = status;
  try {
    body = JSON.stringify(data ?? null, null, 2);
  } catch {
    finalStatus = 500;
    body = JSON.stringify({ error: 'Internal server error' });
  }
  const finalHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
    ...(finalStatus === 413
      ? { Connection: 'close', 'Content-Length': String(Buffer.byteLength(body, 'utf8')) }
      : {}),
  };
  res.writeHead(finalStatus, finalHeaders);
  const req = res.req;
  if (finalStatus === 413 && req && !req.readableEnded && !req.destroyed) {
    // Briefly drain bounded unread request bytes before half-closing on Windows TCP
    // so HTTP clients (e.g., fetch/undici) read the 413 response instead of ECONNRESET.
    res.write(body);
    let drained = 0;
    let settled = false;
    let timer = null;
    const onData = (chunk) => {
      drained += chunk?.length || 0;
      if (drained > 16 * 1024 * 1024) finish();
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.off?.('data', onData);
      req.off?.('end', finish);
      req.off?.('error', finish);
      req.off?.('close', finish);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore socket close race
        }
      }
    };
    timer = setTimeout(finish, 200);
    timer.unref?.();
    req.on('data', onData);
    req.once('end', finish);
    req.once('error', finish);
    req.once('close', finish);
    req.resume();
    return true;
  }
  res.end(body);
  return true;
}

export function sendOpenAiError(res, status, message, type = 'invalid_request_error', code = null) {
  return sendJson(res, status, {
    error: {
      message: String(message || 'Request error'),
      type: type || 'invalid_request_error',
      param: null,
      code: code ?? null,
    },
  });
}

export function parseBoundedInt(val, fallback, min = 1, max = 1000) {
  if (val === null || val === undefined || typeof val === 'boolean') return fallback;
  if (typeof val === 'string' && !val.trim()) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

export async function readJsonBody(
  req,
  { maxBytes = 2 * 1024 * 1024, allowEmpty = true, allowArray = false, requireJsonContentType = true } = {}
) {
  const clHeader = req.headers?.['content-length'];
  if (clHeader !== undefined) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, 'Payload too large', { code: 'payload_too_large' });
    }
  }

  const chunks = [];
  let totalBytes = 0;

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw new HttpError(413, 'Payload too large', { code: 'payload_too_large' });
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, `Failed to read request body: ${err?.message || err}`, { code: 'body_read_error' });
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'Request body is required', { code: 'empty_body' });
  }

  if (requireJsonContentType !== false) {
    const rawCt = req.headers?.['content-type'];
    if (rawCt !== undefined && String(rawCt).trim() !== '') {
      const mime = String(rawCt).split(';')[0].trim().toLowerCase();
      if (mime !== 'application/json' && !mime.endsWith('+json')) {
        throw new HttpError(415, `Unsupported Content-Type "${mime}": expected application/json`, {
          code: 'unsupported_media_type',
        });
      }
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body', { code: 'invalid_json' });
  }

  if (parsed === null || typeof parsed !== 'object' || (!allowArray && Array.isArray(parsed))) {
    throw new HttpError(
      400,
      allowArray ? 'JSON body must be an object or array' : 'JSON body must be an object',
      { code: 'invalid_body_type' }
    );
  }

  return parsed;
}

export function safeDecodeParam(val) {
  try {
    const decoded = decodeURIComponent(String(val ?? ''));
    if (decoded.includes('\0')) {
      throw new HttpError(400, 'Malformed URL parameter', { code: 'malformed_param' });
    }
    return decoded;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Malformed URL parameter', { code: 'malformed_param' });
  }
}

export function openSseStream(req, res, { registry = null, heartbeatMs = 15_000, onClose = null } = {}) {
  if (!res || res.writableEnded || res.destroyed) {
    if (typeof onClose === 'function') {
      try {
        onClose();
      } catch {
        // Never throw during SSE cleanup
      }
    }
    return {
      send: () => false,
      sendRaw: () => false,
      close: () => {},
      isClosed: () => true,
    };
  }

  let closed = false;
  let heartbeat = null;
  let handle = null;

  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
  }

  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (registry && handle) {
      registry.delete(handle);
    }
    res.off?.('close', close);
    res.off?.('error', close);
    if (typeof onClose === 'function') {
      try {
        onClose();
      } catch {
        // Never throw during SSE cleanup
      }
    }
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Ignore socket close races
      }
    }
  };

  const writeRaw = (chunk) => {
    if (closed) return false;
    if (res.writableEnded || res.destroyed) {
      close();
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      close();
      return false;
    }
  };

  const send = (event, data) => {
    let payload;
    if (typeof data === 'string') {
      payload = data;
    } else {
      try {
        payload = JSON.stringify(data);
      } catch {
        payload = JSON.stringify({ error: 'unserializable_sse_payload' });
      }
    }
    if (payload === undefined) payload = 'null';
    const safeData = String(payload)
      .split(/\r\n|\r|\n/)
      .map((line) => `data: ${line}`)
      .join('\n');
    const safeEvent = event ? String(event).replace(/[\r\n]+/g, '') : '';
    const frame = safeEvent ? `event: ${safeEvent}\n${safeData}\n\n` : `${safeData}\n\n`;
    return writeRaw(frame);
  };

  handle = {
    send,
    sendRaw: writeRaw,
    close,
    isClosed: () => closed || res.writableEnded || res.destroyed,
  };

  if (registry) {
    registry.add(handle);
  }

  if (heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      writeRaw(': ping\n\n');
    }, heartbeatMs);
    heartbeat.unref?.();
  }

  res.on('close', close);
  res.on('error', close);

  return handle;
}
