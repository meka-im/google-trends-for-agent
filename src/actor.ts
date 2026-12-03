import { Actor } from 'apify';
import { isStandbyRun } from './http.js';
import { ACTOR_RESPONSE_KEY, runToolRequest } from './actor-request.js';
import { createGotScrapingTransportFactory, createRotatingTransport, resolveActorProxySession } from './actor-proxy.js';
import { errorLabel, type Transport } from './transport.js';
import { createTools, type GtfaTool } from './tools.js';
import { loadBaselinesFromEnv } from './traffic.js';
import { actorFailMessage, runOnce, validateActorRunInput, type ActorRunInput } from './actor-run.js';
import { ACTOR_RUNTIME_KEY } from './actor-runtime.js';
import { VERSION } from './version.js';
import { currentMekaBaselineVersion } from './dsh-baselines.js';

interface ActorInput extends ActorRunInput {
  proxyConfiguration?: Record<string, unknown>;
  anchor?: string;
  geo?: string;
  toolRequest?: unknown;
}

const text = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim() : fallback;

const standby = isStandbyRun();

await Actor.init();

try {
  if (standby) throw new Error('Standby serving is disabled. Use an on-demand Actor run or the official Apify MCP gateway.');
  await Actor.setValue(ACTOR_RUNTIME_KEY, { version: VERSION, baselineCatalogRevision: currentMekaBaselineVersion() });
  const input = (await Actor.getInput<ActorInput>()) ?? {};
  if (input.toolRequest === undefined && validateActorRunInput(input)) {
    // Fail fast without building a proxy or tools for an input we cannot run.
    const result = await runOnce(input, {
      pushData: item => Actor.pushData(item),
      setValue: (key, value, options) => Actor.setValue(key, value, options),
      log: message => console.log(message),
    });
    await Actor.fail(actorFailMessage(result.output));
  }
  const geoInput = text(input.geo, 'US');
  const geo = geoInput.toUpperCase() === 'WORLDWIDE' ? '' : geoInput;
  const toolReq = input.toolRequest && typeof input.toolRequest === 'object' && !Array.isArray(input.toolRequest)
    ? input.toolRequest as { input?: Record<string, unknown>; settings?: Record<string, unknown> }
    : undefined;
  const toolReqGeo = toolReq?.input && typeof toolReq.input.geo === 'string'
    ? toolReq.input.geo
    : toolReq?.settings && typeof toolReq.settings.defaultGeo === 'string'
      ? toolReq.settings.defaultGeo
      : undefined;
  const proxyGeo = toolReqGeo !== undefined ? toolReqGeo : geo;
  const anchor = text(input.anchor, '');
  const baselines = await loadBaselinesFromEnv();
  const scrapingFactory = await createGotScrapingTransportFactory();
  let proxyTransport: Transport | undefined;
  const resolvedProxy = await resolveActorProxySession(input.proxyConfiguration, {
    isAtHome: Actor.isAtHome(),
    createProxyConfiguration: cfg => Actor.createProxyConfiguration(cfg as never),
    onFallback: message => console.warn(message),
    geo: proxyGeo,
  });
  if (resolvedProxy.session) {
    proxyTransport = createRotatingTransport(resolvedProxy.session, {
      createTransport: scrapingFactory.createTransport,
      rotateOnBootstrap: resolvedProxy.rotateOnBootstrap,
      onTierSwitch: ({ from, to, path, reason }) => {
        console.log(`Switched Apify proxy tier ${from} -> ${to} on ${path} after ${reason === 'rate_limited' ? 'HTTP 429' : reason === 'challenge' ? 'a Google challenge' : 'a failed proxy connection'}.`);
      },
      onRotate: (reason, { path, tier }) => {
        if (reason === 'per_request' || reason === 'per_session') return;
        console.log(`Rotated Apify proxy session (${tier}) on ${path} after ${reason === 'rate_limited' ? 'HTTP 429' : reason === 'challenge' ? 'a Google challenge' : 'a failed proxy connection'}.`);
      },
      onError: error => console.error(`Proxy rotation failed; keeping the current egress (${errorLabel(error)}).`),
    });
    const rotateMode = resolvedProxy.rotateOnBootstrap
      ? 'rotates per session and on HTTP 429 or challenge'
      : 'rotates on HTTP 429 or challenge';
    console.log(
      resolvedProxy.mode === 'fallback-auto-proxy'
        ? `Egress: default Apify proxy fallback (${resolvedProxy.session.currentTierLabel}, ${scrapingFactory.engine}, ${rotateMode}).`
        : `Egress: Apify proxy (${resolvedProxy.session.currentTierLabel}, ${scrapingFactory.engine}, ${rotateMode}).`,
    );
  } else if (resolvedProxy.mode === 'disabled') {
    console.log(`Egress: direct (${scrapingFactory.engine}, proxy disabled in Actor input).`);
  } else if (resolvedProxy.mode === 'direct-fallback') {
    console.log(`Egress: direct fallback (${scrapingFactory.engine}, Apify proxy unavailable).`);
  } else {
    console.log(`Egress: direct (${scrapingFactory.engine}, outside the Apify platform).`);
  }

  const snapshotDir = process.env.GTFA_SNAPSHOT_DIR || '/tmp/gtfa/snapshots';
  const chartDir = process.env.GTFA_CHART_DIR || '/tmp/gtfa/charts';
  const relayTransport = proxyTransport ?? scrapingFactory.createTransport('');
  const minIntervalMs = resolvedProxy.rotateOnBootstrap ? 500 : 1500;
  const retryOptions = proxyTransport ? { defaultMaxRetries: 4 as const, rotatedMaxRetries: 12 } : {};
  const tools: GtfaTool[] = createTools({
    transport: relayTransport,
    defaultGeo: geo,
    ...(anchor ? { anchor } : {}),
    ...(baselines ? { baselines } : {}),
    snapshotDir,
    chartDir,
    minIntervalMs,
    ...retryOptions,
  });

  if (input.toolRequest !== undefined) {
    const response = await runToolRequest(input.toolRequest, {
      snapshotDir, chartDir,
      create: settings => createTools({ ...settings, settings: () => settings, transport: relayTransport, minIntervalMs, ...retryOptions }),
    });
    await Actor.setValue(ACTOR_RESPONSE_KEY, response);
    await Actor.exit();
  } else {
    const result = await runOnce(input, {
      tools,
      pushData: item => Actor.pushData(item),
      setValue: (key, value, options) => Actor.setValue(key, value, options),
      log: message => console.log(message),
    });
    if (result.failed) await Actor.fail(actorFailMessage(result.output));
    else await Actor.exit();
  }
} catch (error) {
  console.error(`Actor failed to start (${errorLabel(error)}).`);
  await Actor.exit({ exitCode: 1 });
}
