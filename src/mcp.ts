import { parseArgs } from 'node:util';
import { REGIONAL_CALIBRATION_GUIDANCE } from './baseline-catalog.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTools, schemaRejectionEnvelope, type ToolsOptions } from './tools.js';
import { wrapToolsWithEgress, type EgressOptions } from './egress.js';
import { resolveEgress, type EgressMode } from './options.js';
import { combineRequestSignals, currentRequestSignal } from './request-context.js';
import { VERSION } from './version.js';

export type McpServerOptions = ToolsOptions & Pick<EgressOptions, 'egress' | 'apifyToken' | 'apifyActor' | 'onDemand' | 'env'>;

export interface ParsedMcpCliOptions {
  http: boolean;
  portRaw?: string;
  egress: EgressMode;
  apifyActor?: string;
}

/** Parse gtfa-mcp CLI flags and env overrides so explicit `--egress local` always wins over `GTFA_EGRESS`. */
export function resolveMcpCliOptions(args: string[], env: NodeJS.ProcessEnv = process.env): ParsedMcpCliOptions {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      http: { type: 'boolean' },
      port: { type: 'string' },
      egress: { type: 'string' },
      actor: { type: 'string' },
    },
  });
  if (values.egress !== undefined && !values.egress.trim()) {
    throw new Error('egress must be local, actor-public, or actor-own');
  }
  const rawEgress = values.egress ?? env.GTFA_EGRESS;
  const resolved = resolveEgress(rawEgress);
  if (resolved.notice === 'unknown') {
    throw new Error(`invalid egress "${String(rawEgress).trim()}"; expected local, actor-public, or actor-own`);
  }
  if (values.actor !== undefined && !values.actor.trim()) {
    throw new Error('actor must not be empty');
  }
  const apifyActor = (values.actor ?? env.GTFA_APIFY_ACTOR ?? env.APIFY_ACTOR)?.trim() || undefined;
  return {
    http: Boolean(values.http),
    portRaw: values.port ?? env.PORT ?? undefined,
    egress: resolved.egress,
    ...(apifyActor ? { apifyActor } : {}),
  };
}

function response(result: { ok: boolean } & Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result, ...(result.ok ? {} : { isError: true }) };
}

/** Creates an unconnected server. options.transport injects HTTP, not MCP, transport. */
export function createServer(options: McpServerOptions = {}): McpServer {
  const baseTools = createTools(options);
  const tools = options.transport ? baseTools : wrapToolsWithEgress(baseTools, options);
  const server = new McpServer({ name: 'google-trends-for-agent', version: VERSION }, { instructions: 'Four tools. trends_ask, trends_compare and trends_snapshot share defaults geo=US, time=now 7-d, web search, all categories; trends_now defaults to a 30-country set and hours=24. trends_ask: one term -> interest, popular + rising related queries, regions, diff vs previous snapshot; validate=true adds a verdict with the same automatic MEKA anchor. trends_compare: 1-5 distinct keywords relative interest (e.g. a candidate vs an anchor); pass calibrate=true to attach multi-tier estimated searches/day (batchVolume), which is also how to get daily search estimates for sub-terms/related queries from trends_ask or trends_snapshot. trends_now: Trending Now by country. trends_snapshot: one term + a shared-scale anchor -> calibrated searches/day estimate, multi-tier auto-calibration (calibration, with automatic second-round tier retry when the initial anchor is out of range), traffic series, related queries, verdict and a chart file path (set svg=true when inline SVG text is needed directly instead of chart.path; chart labels use UTC unless tz or GTFA_TZ selects another IANA zone). The anchor is automatic by region and window; an explicit anchor overrides automatic selection. chart7d/traffic7d remain present, reusing the primary when time=now 7-d or skipping the extra now 7-d window when the primary is BLOCKED/RATE_LIMITED. In related queries, rising[].value is Google Trends raw percent-growth (e.g. 250 = +250%; values >= 5000 such as 282150 display as "Breakout" in formattedValue), NOT search volume; tables.*.estDaily is always null because related queries are intra-group relative scores without a shared-scale anchor. Traffic fields are null without matching calibration or when the anchor is too sparse/weak. trends_ask omits full interest.points by default (set points=true) and caps regions and diff.regionMoves to top 10 by default (set full=true for complete lists); trends_snapshot omits inline SVG text (set svg=true) and omits series.points, series.anchorPoints, and calibration.series[*].points/range.points by default (set points=true, keeping series.pointCount/anchorPointCount). Every tool result has ok, schemaVersion, status, error? and meta; arguments rejected by schema validation return the same envelope with ok:false and error.code INVALID_INPUT. Report no_data/blocked honestly; never invent volumes; verdict.traffic is searches/day and is null (无法估) without calibration. trends_ask/trends_snapshot share the calibration formula traffic = score / anchorLevel * dailySearches with a sparse-anchor gate.' + ' ' + REGIONAL_CALIBRATION_GUIDANCE });
  // SDK schema failures call createToolError before our handlers; normalize to the shared envelope.
  (server as unknown as { createToolError: (message: string) => object }).createToolError = (message: string) => {
    const result = schemaRejectionEnvelope(message);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result, isError: true };
  };
  for (const tool of tools) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.inputSchema }, async (args: unknown, extra) => {
      const signal = combineRequestSignals(extra?.signal, currentRequestSignal());
      return response(await tool.execute(args, signal ? { signal } : undefined) as { ok: boolean } & Record<string, unknown>);
    });
  }
  return server;
}
