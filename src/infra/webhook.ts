import { signGatewayPayload } from './gateway-security.js';
import type { RiskStore, WebhookEndpointRecord } from '../db/store.js';

export type WebhookEventType = 'risk.rejected' | 'case.resolved';

export interface WebhookDispatcherOptions {
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class WebhookDispatcher {
  private readonly fetchImpl: typeof fetch;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly store: RiskStore,
    options: WebhookDispatcherOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 100;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async dispatch(
    eventType: WebhookEventType,
    targetId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const endpoints = await this.store.listWebhookEndpoints();
    const matching = endpoints.filter(
      ep => ep.enabled && (ep.events.includes('*') || ep.events.includes(eventType))
    );
    if (!matching.length) return;

    await Promise.all(matching.map(endpoint => this.deliverToEndpoint(endpoint, eventType, targetId, payload)));
  }

  private async deliverToEndpoint(
    endpoint: WebhookEndpointRecord,
    eventType: WebhookEventType,
    targetId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const body = JSON.stringify({ eventType, targetId, timestamp: new Date().toISOString(), data: payload });
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const ts = String(Math.floor(Date.now() / 1000));
      const signature = signGatewayPayload(endpoint.secret, ts, body);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref();

      try {
        const res = await this.fetchImpl(endpoint.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Risk-Event': eventType,
            'X-Risk-Timestamp': ts,
            'X-Risk-Signature': signature
          },
          body,
          signal: controller.signal
        });
        if (res.ok) {
          await this.store.recordWebhookDelivery({
            endpointId: endpoint.id,
            eventType,
            targetId,
            payload,
            status: 'delivered',
            attempts: attempt,
            lastError: null,
            deliveredAt: new Date().toISOString()
          });
          return;
        }
        lastError = `HTTP ${res.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Network error';
      } finally {
        clearTimeout(timer);
      }

      if (attempt < this.maxAttempts) {
        await sleep(this.baseDelayMs * Math.pow(2, attempt - 1));
      }
    }

    await this.store.recordWebhookDelivery({
      endpointId: endpoint.id,
      eventType,
      targetId,
      payload,
      status: 'failed',
      attempts: this.maxAttempts,
      lastError,
      deliveredAt: null
    });
  }
}
