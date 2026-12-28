/**
 * OpenVibe.Chat → OpenVibe.AI (run API v1, namespace `chat`).
 *
 * Chat's OWN service token (client `chat`; Network grants ai.run.create / ai.run.read on audience
 * openvibe.ai, namespace chat.*) through openvibe-sdk/ai's createAiClient. The chat-AI job calls
 * `structured(workflow, input)` and gets the run's `output`, or null when AI is off, refuses the
 * namespace, or the run did not succeed — the job then falls back to its extractive summary.
 */
'use strict';

const config = require('../config');

let _ai = null;
let _http = null;
let _tokens = null;
let _complete = null;
let _catalog = null;   // tests: a recorded catalogue, so no model page or persona test touches the network
// Why the last run answered nothing, when the caller can show it: `ai.resting` today. Cleared by a run that
// succeeds. A product asks lastProblem() instead of turning "no answer" into an error.
let _lastProblem = null;
const problemOf = (run) => (run && run.error && run.error.code === 'ai.resting' ? 'ai.resting' : null);
function lastProblem() { return _lastProblem; }

/**
 * What AI said when it did not answer a run (an HTTP problem, or a run that ended failed with an error), for the
 * person's receipt (12-09: a signed-in Vibe Auto turn AI refused with 422 left no receipt at all):
 * { status, code, words, request_id, run_id }. It goes to the refused call's own opts.onRefusal and is never kept in
 * this module, so one person's refusal can never reach another person's answer.
 */
const clipped = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
function refusalOf({ status = null, code = null, detail = null, requestId = null, runId = null }) {
    let c = clipped(code, 80);
    if (c && (!/^[a-z0-9_.-]+$/i.test(c) || /^(?:http|sdk)\./.test(c))) c = null;   // the SDK's stand-ins say nothing
    return { status: Number(status) || null, code: c, words: aiWords(c, clipped(detail, 400), Number(status) || null),
        request_id: clipped(requestId, 80), run_id: clipped(runId, 80) };
}
// Refusals before a run have no run id. Only AI's receipt field or its matching header
// identifies the receipt; never substitute a request id or follow an upstream URL.
const validReceiptId = (v) => typeof v === 'string' && v.length === 31 && /^rcpt_[0-9A-HJKMNP-TV-Z]{26}$/.test(v);
function refusalReceiptId(bodyId, headerId) {
    if (bodyId != null && headerId != null && bodyId !== headerId) return null;
    const id = bodyId ?? headerId;
    return validReceiptId(id) ? id : null;
}
function tell(opts, refusal) {
    if (opts && typeof opts.onRefusal === 'function') { try { opts.onRefusal(refusal); } catch { /* a listener never breaks the call */ } }
}
const failedRun = (run) => (run && run.status === 'failed' && run.error && typeof run.error === 'object' ? run.error : null);
// An SDK error AI itself answered: its URL is AI's. Network's token endpoint (Chat's own credential, 401 invalid_client or
// a 503) fails the same call with a status too, but AI never saw the turn, so that is no refusal of AI's to tell.
const answeredByAi = (err) => {
    try { return new URL(String(err.url)).origin === new URL(config.ai.internalUrl).origin; } catch { return false; }
};

/** The HTTP client behind ai() (Chat's token for openvibe.ai), for calls the SDK's AI client has no method for. */
function http() { ai(); return _http; }

function ai() {
    if (_ai) return _ai;
    if (!config.oauth.clientSecret) throw new Error('OV_OAUTH_CLIENT_SECRET is not set');
    const { createClient } = require('openvibe-sdk');
    const { createServiceTokenClient } = require('openvibe-sdk/auth');
    const { createAiClient } = require('openvibe-sdk/ai');
    const tokenClient = createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.ai',
        scope: config.ai.scope,
    });
    _tokens = tokenClient;
    _http = createClient({ tokenProvider: tokenClient, timeoutMs: config.ai.waitMs + 10000 });
    _ai = createAiClient(_http, { baseUrl: config.ai.internalUrl });
    return _ai;
}

/** Is the job allowed to call AI at all (config gate; no key → no calls). */
function enabled() {
    return !!(config.ai.enabled && config.oauth.clientSecret);
}

/**
 * Chat's bearer token for AI (its own service token; no CHAT_AI_ENABLED gate — TTS has its own
 * setting). For calls the SDK's AI client has no method for (the Exchange speech route).
 */
async function bearer() {
    if (!_tokens) ai();
    return _tokens.getToken();
}

/**
 * Run a workflow and return its `output` object, or null: disabled, a refusal, a failed run, or a
 * transport error all answer null — exactly Live's ai-service.structured() contract. `force` runs it even with
 * the insight job switched off (CHAT_AI_ENABLED): a room's AI members have their own switch (CHAT_AI_MEMBERS).
 */
// The workflows Chat runs in the background (the room insight job), which may take longer than a person waits.
const BACKGROUND = new Set(['chat.global', 'chat.profile']);

async function structured(workflow, input, opts = {}) {
    if (!(opts.force ? config.oauth.clientSecret : enabled())) return null;
    _lastProblem = null;
    try {
        const { runs } = ai();
        // A person's own provider key (ai.run-request `credential`): the SDK's runs.create does not carry it, so such a
        // run is posted through the same client (and token).
        const body = opts.credential
            ? await http().json({
                service: 'ai', baseUrl: config.ai.internalUrl, audience: 'openvibe.ai', method: 'POST', path: '/api/v1/runs',
                query: { wait: Math.max(0, Math.floor(config.ai.waitMs)) },
                json: { workflow, input, credential: opts.credential, ...(opts.attribution !== undefined ? { attribution: opts.attribution } : {}) },
                ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : { idempotencyKey: false }),
            })
            : await runs.create(workflow, input, {
                // A summary is background work: ask for a short wait (inside the HTTP client's 30 s), then poll the
                // run to its end (2026-11-13: chat.global took 12-76 s and Chat gave up at 30 s, so the room's line
                // was the extractive fallback while AI's answer arrived after it stopped listening).
                wait: BACKGROUND.has(workflow) ? 20000 : config.ai.waitMs,
                ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
                ...(opts.attribution !== undefined ? { attribution: opts.attribution } : {}),
                // 'private': no offer that trains on or keeps a prompt may answer; none left is a refusal (OpenVibe.AI data_policy).
                ...(opts.dataPolicy ? { options: { data_policy: opts.dataPolicy } } : {}),
            });
        let run = body && (body.run || body);
        if (run && run.id && (run.status === 'queued' || run.status === 'running') && BACKGROUND.has(workflow) && typeof runs.waitFor === 'function') {
            run = await runs.waitFor(run.id, { intervalMs: 2000, timeoutMs: 150000 });
        }
        _lastProblem = problemOf(run);
        if (failedRun(run)) tell(opts, refusalOf({ code: failedRun(run).code, detail: failedRun(run).detail || failedRun(run).message, runId: run.id }));
        // Meter completed failed runs too: providers can bill even when no output is returned.
        if (run && !run.synthetic && opts.onRun) await opts.onRun(run);
        if (!run || run.status !== 'succeeded' || run.synthetic) return null;
        return run.output || null;
    } catch (err) {
        console.warn(`[AI] ${workflow}: ${err && err.message}`);
        // AI answered and refused (an SDK error carries its status and AI's URL): a transport error, a missing key or a
        // token Network would not give is no refusal.
        if (err && Number(err.status) >= 400 && answeredByAi(err)) tell(opts, refusalOf({ status: err.status, code: err.code, detail: err.detail, requestId: err.requestId }));
        return null;
    }
}

/**
 * structured(), with the answer's text as it is written: AI's POST /api/v1/runs?stream=1 sends `delta` events, and
 * onText(textSoFar) hears each one; the run's output comes back the same way (null on any failure). An AI without the
 * stream answers JSON, which is read as structured() reads it. A test's fake client (_setClient) has no stream: it goes
 * through structured().
 */
async function stream(workflow, input, opts = {}, onText = () => {}) {
    if (!(opts.force ? config.oauth.clientSecret : enabled())) return null;
    if (_ai && !_tokens) return structured(workflow, input, opts);
    _lastProblem = null;
    try {
        if (!_tokens) ai();
        const token = await _tokens.getToken();
        const timeout = AbortSignal.timeout(config.ai.waitMs + 10000);
        const res = await (opts.fetchImpl || globalThis.fetch)(`${config.ai.internalUrl}/api/v1/runs?stream=1&wait=${Math.max(0, Math.floor(config.ai.waitMs))}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}) },
            body: JSON.stringify({ workflow, input, ...(opts.credential ? { credential: opts.credential } : {}), ...(opts.attribution !== undefined ? { attribution: opts.attribution } : {}) }),
            signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        });
        if (!res.ok) {
            const problem = await res.json().catch(() => null);
            if (res.status === 503) _lastProblem = problem && problem.code === 'ai.resting' ? 'ai.resting' : null;
            console.warn(`[AI] ${workflow}: AI answered ${res.status}${problem && problem.code ? ` ${String(problem.code).slice(0, 80)}` : ''}`);
            // AI names the request in the problem's request_id and its X-OpenVibe-Request-Id header (openvibe-contracts http),
            // as the SDK reads it for structured(); it sends no x-request-id.
            tell(opts, refusalOf({ status: res.status, code: problem && problem.code, detail: problem && (problem.detail || problem.title),
                requestId: (problem && problem.request_id) || res.headers.get('x-openvibe-request-id') || res.headers.get('x-request-id') }));
            return null;
        }
        // Stopped by the person (opts.signal): the run is cancelled at AI, so it spends nothing more.
        const runId = res.headers.get('x-openvibe-run-id');
        if (opts.signal && runId) opts.signal.addEventListener('abort', () => { try { const { runs } = ai(); if (runs && runs.cancel) runs.cancel(runId).catch(() => {}); } catch { /* AI away */ } }, { once: true });
        let run = null;
        if (!/event-stream/.test(String(res.headers.get('content-type') || ''))) {
            const body = await res.json();
            run = body && (body.run || body);
        } else {
            const decoder = new TextDecoder();
            let buffer = '';
            let text = '';
            for await (const chunk of res.body) {
                buffer += decoder.decode(chunk, { stream: true });
                let cut;
                while ((cut = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, cut);
                    buffer = buffer.slice(cut + 2);
                    const event = (/^event: (\w+)$/m.exec(block) || [])[1];
                    const line = (/^data: (.*)$/m.exec(block) || [])[1];
                    let data = null;
                    try { data = line ? JSON.parse(line) : null; } catch { data = null; }
                    if (event === 'delta' && data && typeof data.text === 'string') { text += data.text; try { onText(text); } catch { /* a listener never breaks the answer */ } }
                    else if (event === 'run' && data) run = data.run || null;
                    else if (event === 'error') console.warn(`[AI] ${workflow}: ${(data && data.message) || 'the stream broke'}`);
                }
            }
        }
        _lastProblem = problemOf(run);
        if (failedRun(run)) tell(opts, refusalOf({ code: failedRun(run).code, detail: failedRun(run).detail || failedRun(run).message, runId: run.id }));
        if (!run || run.status !== 'succeeded' || run.synthetic) return null;
        return run.output || null;
    } catch (err) {
        if (!(opts.signal && opts.signal.aborted)) console.warn(`[AI] ${workflow}: ${err && err.message}`);
        return null;
    }
}

/**
 * What a person reads when AI does not answer (12-13: Vibe showed "AI answered 422" and bare codes such as
 * ai.allowance_spent). AI's own sentence when it sends one, else plain words by code; never a bare status.
 */
const AI_WORDS = {
    'ai.allowance_spent': 'Today\'s free AI is used up. It comes back at midnight UTC, or use your own key.',
    'quota.exceeded': 'OpenVibe\'s AI has reached its limit for today. Try again later.',
    'ai.rate_limited': 'Too many requests right now. Wait a minute and try again.',
    'ai.model_not_found': 'That model is not available right now. Pick another one.',
    'ai.resting': 'No model can answer right now. Try again in a minute.',
    'billing.payer_required': 'This model needs Vibes or your own key.',
    'billing.insufficient_funds': 'Not enough Vibes for this model. Add some or pick a free one.',
};
function aiWords(code, detail, status) {
    if (code && AI_WORDS[code]) return AI_WORDS[code];
    const said = typeof detail === 'string' ? detail.trim() : '';
    if (said && said.length <= 240 && !/^[a-z_]+\.[a-z_.]+$/.test(said)) return said;
    return status ? `The model could not answer (OpenVibe AI: ${status}).` : 'The model could not answer.';
}

/** An explicit catalogue model, billed by AI to the person named in on_behalf_of. */
async function complete({ model, messages, subject, temperature = null }) {
    if (_complete) return _complete({ model, messages, subject, temperature });
    if (!subject || !model) throw new Error('A person and model are required');
    if (!_tokens) ai();
    const token = await _tokens.getToken();
    const res = await fetch(`${config.ai.internalUrl}/api/v1/runs?wait=${Math.max(0, Math.floor(config.ai.waitMs))}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ workflow: 'ai.complete', input: { model, messages, max_tokens: 2048,
            ...(temperature == null ? {} : { temperature }) }, on_behalf_of: { type: 'user', id: subject }, options: { cache: 'none' } }),
        signal: AbortSignal.timeout(config.ai.waitMs + 10000),
    });
    const body = await res.json().catch(() => null);
    const run = body && (body.run || body);
    if (!res.ok || !run || !['succeeded', 'cached'].includes(run.status)) {
        const problem = (run && run.error) || body || {};
        const err = new Error(aiWords(problem.code, problem.detail || problem.message, res.status));
        err.code = problem.code || null;
        // The receipt of an explicit model turn (vibe-compare.js; 12-22: /vibe?models=openvibe/auto kept only these words):
        // what AI said, its code and status, and the run or the request to trace it, as structured() and stream() give.
        // A run still going when the wait ended, or an empty body, is no refusal: AI said nothing to keep.
        if (!res.ok || (run && run.status === 'failed')) {
            err.refusal = refusalOf({ status: res.ok ? null : res.status, code: problem.code, detail: problem.detail || problem.message,
                requestId: (body && body.request_id) || res.headers.get('x-openvibe-request-id') || res.headers.get('x-request-id'),
                runId: res.ok && typeof run.id === 'string' ? run.id : null });
            const id = refusalReceiptId(problem.receipt_id, res.headers.get('x-openvibe-receipt-id'));
            if (id) err.refusal.receipt_id = id;
        }
        throw err;
    }
    const choice = run.output && run.output.choices && run.output.choices[0];
    return { text: String((choice && choice.message && choice.message.content) || ''),
        model: (run.output && run.output.model) || (run.provenance && run.provenance.model) || model,
        provider: run.provenance && run.provenance.provider || null,
        cost_usd: run.usage && run.usage.cost_usd != null ? Number(run.usage.cost_usd) : null,
        ms: run.started_at && run.finished_at ? Math.max(0, Date.parse(run.finished_at) - Date.parse(run.started_at)) : null,
        run_id: run.id || null };
}

/**
 * AI as one person, with their own token (the ov_token cookie): their saved choices (ai.choices.get/set) and the like,
 * through the SDK's AI client rather than a fetch of Chat's own (12-12: Vibe's model picker).
 */
function asPerson(token, { timeoutMs = 6000, origin = null } = {}) {
    const { createClient } = require('openvibe-sdk');
    const { createAiClient } = require('openvibe-sdk/ai');
    // `origin`: the site the person is on, for a write AI allows a site to make for them (their saved model choice,
    // which AI accepts from a site's own origin; 12-16, the owner's shot: "Use this for every Vibe" answered 403).
    return createAiClient(createClient({ token, timeoutMs, ...(origin ? { headers: { Origin: origin } } : {}) }), { baseUrl: config.ai.internalUrl });
}

async function catalog({ kind = null } = {}) {
    if (_catalog) return _catalog({ kind });
    const q = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    const res = await fetch(`${config.ai.internalUrl}/api/v1/exchange/catalog${q}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`AI catalogue answered ${res.status}`);
    return res.json();
}

module.exports = { validReceiptId, structured, stream, complete, catalog, asPerson, enabled, bearer, http, lastProblem, aiWords, refusalOf, _setClient(c) { _ai = c; }, _setCatalog(c) { _catalog = c; }, _setComplete(c) { _complete = c; }, _setHttp(h) { _http = h; }, _setTokens(t) { _tokens = t; },
    _setProblem(p) { _lastProblem = p; }, _reset() { _ai = null; _http = null; _tokens = null; _complete = null; _catalog = null; _lastProblem = null; } };
