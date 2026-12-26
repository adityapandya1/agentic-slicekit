// P9/S-69 (C-7, REQ-6.8, REQ-6.9, D-117, D-120, D-121): Anthropic's models API, the one network
// call the kit itself makes for the benchmark. `GET https://api.anthropic.com/v1/models`, with the
// key from ANTHROPIC_API_KEY in the x-api-key header, page by page while has_more is true.
//
// SLICEKIT_MODELS_FIXTURE names a file read in place of the call, holding the API's response as
// { "status": <HTTP status>, "body": <the response JSON> }. The key is sent only in the header; it is
// never printed, written to a file or put in an error message.
import fs from 'node:fs';

export const MODELS_URL = 'https://api.anthropic.com/v1/models';
const API_VERSION = '2023-06-01';
const PAGE = 1000;
const MAX_PAGES = 20;

export class ModelsApiError extends Error {}

// The value of ANTHROPIC_API_KEY, matched without case as Windows does, or null.
export function apiKey(env = process.env) {
  const v = Object.entries(env).find(([k]) => k.toUpperCase() === 'ANTHROPIC_API_KEY')?.[1];
  return typeof v === 'string' && v !== '' ? v : null;
}

const fixturePath = (env) => Object.entries(env).find(([k]) => k.toUpperCase() === 'SLICEKIT_MODELS_FIXTURE')?.[1] || null;

// The error the API gave: its status and its error.message, else the status alone.
function failure(status, body) {
  const message = body && typeof body === 'object' && typeof body.error?.message === 'string' ? body.error.message : null;
  return new ModelsApiError(`the models API answered ${status}${message ? `: ${message}` : ''}`);
}

function idsOf(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) throw new ModelsApiError('the models API answered with no data list');
  return body.data.filter((m) => m && typeof m.id === 'string' && m.id !== '').map((m) => m.id);
}

async function page(key, afterId) {
  const url = new URL(MODELS_URL);
  url.searchParams.set('limit', String(PAGE));
  if (afterId) url.searchParams.set('after_id', afterId);
  let res;
  try {
    res = await fetch(url, { headers: { 'x-api-key': key, 'anthropic-version': API_VERSION } });
  } catch (e) {
    throw new ModelsApiError(`the models API could not be reached: ${e.cause?.code ?? e.message}`);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    // no JSON body: the status alone is named
  }
  return { status: res.status, body };
}

// The IDs of the models the API lists, in its order. Throws ModelsApiError on a failed call.
export async function listModels(env = process.env) {
  const fixture = fixturePath(env);
  if (fixture) {
    let response;
    try {
      response = JSON.parse(fs.readFileSync(fixture, 'utf8'));
    } catch (e) {
      throw new ModelsApiError(`SLICEKIT_MODELS_FIXTURE: ${e.message}`);
    }
    if (response?.status !== 200) throw failure(response?.status, response?.body);
    return idsOf(response.body);
  }
  const key = apiKey(env);
  if (key === null) throw new ModelsApiError('ANTHROPIC_API_KEY is not set: set it to list the models, or name a model with --model <id>');
  const ids = [];
  let after = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await page(key, after);
    if (r.status !== 200) throw failure(r.status, r.body);
    ids.push(...idsOf(r.body));
    if (r.body.has_more !== true || !r.body.last_id) break;
    after = r.body.last_id;
  }
  return ids;
}
