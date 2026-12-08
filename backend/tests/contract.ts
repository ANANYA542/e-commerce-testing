// G-5: contract checking. Every response the integration tests receive is validated against
// docs/openapi.yaml: the status code must be documented for that operation, and a JSON body
// must match the documented schema. Wired in by helpers.ts (recording) and contractSetup.ts
// (validating after each test).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NextFunction, Request, Response } from 'express';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

type Spec = { paths: Record<string, Record<string, { responses: Record<string, unknown> }>>; components: Record<string, Record<string, unknown>> };
const spec = parse(readFileSync(fileURLToPath(new URL('../../docs/openapi.yaml', import.meta.url)), 'utf8')) as Spec;

const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema(spec as object, 'openapi');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const routes = Object.keys(spec.paths).map((template) => ({
  template,
  regex: new RegExp(`^/api/v1${template.replace(/\{[^}]+\}/g, '[^/]+')}/?$`),
}));
const pointer = (...parts: string[]) => parts.map((p) => encodeURIComponent(p.replaceAll('~', '~0').replaceAll('/', '~1'))).join('/');

/** Every documented operation, as "METHOD /path", for coverage checks. */
export const documentedOperations = Object.entries(spec.paths).flatMap(([path, item]) =>
  Object.keys(item).filter((m) => METHODS.includes(m)).map((m) => `${m.toUpperCase()} ${path}`),
);

export interface Recorded { method: string; path: string; status: number; body: unknown }
const recorded: Recorded[] = [];

/** Express middleware placed in front of the app under test: records each response. */
export function recordResponses(req: Request, res: Response, next: NextFunction) {
  let body: unknown;
  const json = res.json.bind(res);
  res.json = (b: unknown) => {
    body = b === undefined ? undefined : JSON.parse(JSON.stringify(b)); // what the client actually receives
    return json(b);
  };
  res.on('finish', () => recorded.push({ method: req.method, path: req.originalUrl.split('?')[0]!, status: res.statusCode, body }));
  next();
}

const validators = new Map<string, ReturnType<typeof ajv.getSchema>>();
function validatorFor(ref: string) {
  if (!validators.has(ref)) validators.set(ref, ajv.compile({ $ref: ref }));
  return validators.get(ref)!;
}

/** Follow a $ref like '#/components/responses/NotFound' inside the spec. */
function resolve(node: unknown): { node: unknown; path: string[] } | null {
  let path: string[] | null = null;
  let current = node as { $ref?: string } | undefined;
  while (current && typeof current.$ref === 'string') {
    path = current.$ref.replace(/^#\//, '').split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));
    current = path.reduce<unknown>((n, k) => (n as Record<string, unknown>)[k], spec) as { $ref?: string };
  }
  return path ? { node: current, path } : null;
}

export function check(r: Recorded): string | null {
  const route = routes.find((x) => x.regex.test(r.path));
  if (!route) return null; // unknown route: the 404 envelope is covered by its own tests
  const op = spec.paths[route.template]![r.method.toLowerCase()];
  if (!op) return null; // method not defined for this path (e.g. 404 from Express)
  const where = `${r.method} ${route.template} → ${r.status}`;
  const response = op.responses[String(r.status)] ?? op.responses.default;
  if (!response) return `${where}: status ${r.status} is not documented`;
  if (r.body === undefined) return null; // 204 and other bodiless responses

  // Locate the JSON schema for this response, either inline or behind a $ref.
  let base = ['paths', route.template, r.method.toLowerCase(), 'responses', String(r.status)];
  if (!op.responses[String(r.status)]) base = ['paths', route.template, r.method.toLowerCase(), 'responses', 'default'];
  const ref = resolve(response);
  const resolved = (ref?.node ?? response) as { content?: Record<string, { schema?: unknown }> };
  const pathToResponse = ref?.path ?? base;
  if (!resolved.content?.['application/json']?.schema) return `${where}: returned a JSON body but the spec documents none`;
  const validate = validatorFor(`openapi#/${pointer(...pathToResponse, 'content', 'application/json', 'schema')}`)!;
  if (validate(r.body)) return null;
  const errors = (validate.errors ?? []).slice(0, 5).map((e) => `${e.instancePath || '(body)'} ${e.message}`).join('; ');
  return `${where}: body does not match the spec: ${errors}`;
}

/** Validate and clear everything recorded since the last call. */
export function drainContractProblems(): string[] {
  const problems = recorded.map(check).filter((p): p is string => p !== null);
  recorded.length = 0;
  return [...new Set(problems)];
}
